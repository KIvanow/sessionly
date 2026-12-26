// What shell commands were doing, named by the server for sessions in the
// cloud: whole commands are read and never kept.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Hono } from "hono";
import { activityFrom, workerActivity, type Activity } from "../src/activity.ts";
import { createApp, type Env } from "../src/app.ts";
import { DEFAULT_ORG } from "../src/auth.ts";
import type { Db } from "../src/db.ts";
import { testDb, tokenFor } from "./helpers.ts";

let db: Db;
let token = "";
const dir = mkdtempSync(join(tmpdir(), "sessionly-activity-"));

before(async () => {
  db = await testDb();
  token = await tokenFor(db, { email: "cloud@example.com", name: "Cloud environment", role: "env" });
});
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A model that calls every command by its first word, and says what it was asked. */
function firstWord(model = "m1"): Activity & { asked: string[] } {
  const asked: string[] = [];
  return {
    model,
    asked,
    async name(commands) {
      asked.push(...commands);
      return commands.map((command) => (command.startsWith("unsure") ? { labels: null, confidence: 0.2, model } : { labels: [command.split(" ")[0]!], confidence: 0.9, model }));
    },
    stop() {},
  };
}

async function call(app: Hono<Env>, method: string, path: string, body?: unknown) {
  const response = await app.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

type Sent = { id: string; command?: string; activity?: unknown; tool?: string };

function upload(id: string, calls: Sent[], cloud = true) {
  return {
    schema_version: 1,
    session: {
      schema_version: 1,
      source: "claude-code",
      machine_id: cloud ? "cloud" : "laptop-1",
      session_id: id,
      content: "metadata",
      runtime: cloud ? { kind: "cloud", id: `cse_${id}` } : null,
      started_at: "2026-11-14T10:00:00Z",
      repo: { root: "/home/user/web", remote: "github.com/acme/web", branch: "main" },
      counts: { prompts: 1, tool_calls: calls.length },
      tool_calls: calls.map(({ id: tool_use_id, tool = "Bash", ...rest }) => ({ tool_use_id, tool, ...rest })),
    },
  };
}

const put = (app: Hono<Env>, sent: ReturnType<typeof upload>) =>
  call(app, "PUT", `/sessions/${sent.session.machine_id}/claude-code/${sent.session.session_id}`, sent);

async function stored(id: string): Promise<{ text: string; calls: any[] }> {
  const [row] = await db.asOrg(DEFAULT_ORG, (scoped) =>
    scoped.query<{ payload: unknown }>(`SELECT payload::text AS payload FROM sessions WHERE org_id = $1 AND session_id = $2`, [scoped.orgId, id]),
  );
  const text = String(row!.payload);
  return { text, calls: JSON.parse(text).session.tool_calls };
}

test("a command sent whole is named and not kept, and is asked about once", async () => {
  const model = firstWord();
  const app = createApp(db, { activity: model });
  assert.equal((await call(app, "GET", "/ping")).body.activity, "m1");

  const calls: Sent[] = [
    { id: "t1", command: "git status --short # SECRET" },
    { id: "t2", command: "unsure what this is" },
    { id: "t3", tool: "Read" },
  ];
  assert.equal((await put(app, upload("named", calls))).status, 200);
  let kept = await stored("named");
  assert.ok(!kept.text.includes("SECRET") && !kept.text.includes('"command"'));
  assert.deepEqual(kept.calls[0].activity, { labels: ["git"], confidence: 0.9, model: "m1" });
  // Not sure enough to say is an answer too: it is not asked again.
  assert.deepEqual(kept.calls[1].activity, { labels: null, confidence: 0.2, model: "m1" });
  assert.equal(kept.calls[2].activity, undefined);

  // The next turn's upload brings every command again: only the new one is asked.
  model.asked.length = 0;
  const second = upload("named", [...calls, { id: "t4", command: "cargo test" }]);
  assert.equal((await put(app, second)).status, 200);
  assert.deepEqual(model.asked, ["cargo test"]);
  kept = await stored("named");
  assert.deepEqual(kept.calls.map((c) => c.activity?.labels ?? null), [["git"], null, null, ["cargo"]]);

  // An upload that brings no commands (its sandbox could not ask) keeps what is known.
  const bare = upload("named", [{ id: "t1" }, { id: "t2" }, { id: "t3", tool: "Read" }, { id: "t4" }]);
  assert.equal((await put(app, bare)).status, 200);
  kept = await stored("named");
  assert.deepEqual(kept.calls[3].activity.labels, ["cargo"]);

  // Another model asks again, and keeps the earlier answer until it has its own.
  const later = firstWord("m2");
  later.name = async (commands) => {
    later.asked.push(...commands);
    return commands.map(() => null);
  };
  assert.equal((await put(createApp(db, { activity: later }), second)).status, 200);
  assert.equal(later.asked.length, 3);
  assert.equal((await stored("named")).calls[0].activity.model, "m1");
});

test("an upload that waited for the model keeps what another stored of the session meanwhile", async () => {
  const answering = createApp(db, { activity: firstWord() });
  const calls: Sent[] = [{ id: "t1", command: "git status" }];
  // This upload's model answers nothing, and while it is asked another upload of the session is stored with an answer.
  const slow: Activity = {
    model: "m1",
    async name(commands) {
      assert.equal((await put(answering, upload("raced", calls))).status, 200);
      return commands.map(() => null);
    },
    stop() {},
  };
  assert.equal((await put(createApp(db, { activity: slow }), upload("raced", calls))).status, 200);
  assert.deepEqual((await stored("raced")).calls[0].activity, { labels: ["git"], confidence: 0.9, model: "m1" });
});

test("a server without a model says so, reads nothing and still keeps no command", async () => {
  const app = createApp(db, {});
  assert.equal((await call(app, "GET", "/ping")).body.activity, undefined);
  // A collector would not send one. One that does all the same is not kept.
  assert.equal((await put(app, upload("unread", [{ id: "t1", command: "git push # SECRET" }]))).status, 200);
  const kept = await stored("unread");
  assert.ok(!kept.text.includes("SECRET") && !kept.text.includes('"command"'));
  assert.equal(kept.calls[0].activity, undefined);
});

test("what a collector's own model said is kept as it was sent", async () => {
  const model = firstWord();
  const app = createApp(db, { activity: model });
  const own = { labels: ["test"], confidence: 0.93, model: "command-activity-1" };
  assert.equal((await put(app, upload("local", [{ id: "t1", activity: own }, { id: "t2" }], false))).status, 200);
  assert.deepEqual(model.asked, []);
  const kept = await stored("local");
  assert.deepEqual(kept.calls[0].activity, own);
  assert.equal(kept.calls[1].activity, undefined);
});

/** A worker, as a script: what the real one says, by the command's first word. */
function fakeWorker(body: string): string {
  const path = join(dir, `worker-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const ANSWERING = `
import { createInterface } from "node:readline";
console.log(JSON.stringify({ model: "m1" }));
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command === "die") process.exit(1);
  console.log(JSON.stringify(command === "broken" ? { error: "no" } : command === "unsure" ? { labels: null, confidence: 0.21234 } : { labels: [command], confidence: 0.98765 }));
}`;

test("the worker is asked one command a line, and a failure leaves commands unnamed", async () => {
  const activity = workerActivity("m1", fakeWorker(ANSWERING), dir, { againMs: 0 });
  const soon = () => Date.now() + 10_000;
  try {
    assert.deepEqual(await activity.name(["git", "broken", "unsure"], soon()), [
      { labels: ["git"], confidence: 0.9877, model: "m1" },
      null,
      { labels: null, confidence: 0.2123, model: "m1" },
    ]);
    // Two uploads at once are answered each with its own.
    const [a, b] = await Promise.all([activity.name(["test", "build"], soon()), activity.name(["lint"], soon())]);
    assert.deepEqual([a.map((x) => x?.labels), b.map((x) => x?.labels)], [[["test"], ["build"]], [["lint"]]]);
    // Out of time: nothing is asked.
    assert.deepEqual(await activity.name(["git"], Date.now() - 1), [null]);
    // A worker that stops is started again for the next upload.
    assert.deepEqual(await activity.name(["edit", "die", "git"], soon()), [{ labels: ["edit"], confidence: 0.9877, model: "m1" }, null, null]);
    assert.deepEqual((await activity.name(["git"], soon())).map((x) => x?.labels), [["git"]]);
  } finally {
    activity.stop();
  }
  // A worker that says nothing is waited for only as long as the upload has, and is started again for the next.
  const hanging = workerActivity(
    "m1",
    fakeWorker(`${ANSWERING.replace('if (command === "die") process.exit(1);', 'if (command === "hang") await new Promise(() => {});')}`),
    dir,
  );
  try {
    const started = Date.now();
    assert.deepEqual((await hanging.name(["git", "hang", "test"], Date.now() + 400)).map((x) => x?.labels ?? null), [["git"], null, null]);
    assert.ok(Date.now() - started < 5_000);
    assert.deepEqual((await hanging.name(["test"], soon())).map((x) => x?.labels), [["test"]]);
  } finally {
    hanging.stop();
  }
  const never = workerActivity("m1", fakeWorker(`await new Promise((done) => setTimeout(done, 30_000));`), dir);
  assert.deepEqual(await never.name(["git"], Date.now() + 300), [null]);
  never.stop();
  const none = workerActivity("m1", join(dir, "no-such-worker"), dir);
  assert.deepEqual(await none.name(["git"], soon()), [null]);
  const silent = workerActivity("m1", fakeWorker(`console.error("no model here"); process.exit(1);`), dir);
  assert.deepEqual(await silent.name(["git"], soon()), [null]);
});

test("a folder is a model only with everything in it", () => {
  const said: string[] = [];
  assert.equal(activityFrom({}, (line) => said.push(line)), null);
  assert.equal(said.length, 0);
  const model = join(dir, "model");
  assert.equal(activityFrom({ SESSIONLY_ACTIVITY_DIR: model }, (line) => said.push(line)), null);
  assert.equal(said.length, 1);
  for (const file of ["model.onnx", "tokenizer.json", "sessionly-activity"]) {
    writeFileSync(join(dir, file), "");
  }
  writeFileSync(join(dir, "policy.json"), JSON.stringify({ model: "command-activity-1" }));
  assert.equal(activityFrom({ SESSIONLY_ACTIVITY_DIR: dir })?.model, "command-activity-1");
  assert.equal(activityFrom({ SESSIONLY_ACTIVITY_DIR: dir, SESSIONLY_ACTIVITY_WORKER: join(dir, "nowhere") }, (line) => said.push(line)), null);
});
