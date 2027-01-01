// What shell commands were doing, named by the server for sessions in the
// cloud: whole commands are read and never kept.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Hono } from "hono";
import { activityFrom, keptActivities, named, workerActivity, type Activity, type Named } from "../src/activity.ts";
import { createApp, type Env } from "../src/app.ts";
import { DEFAULT_ORG } from "../src/auth.ts";
import { storeUpload } from "../src/sessions.ts";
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
    reads: () => true,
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

type Sent = { id: string; command?: string; activity?: unknown; tool?: string; retry_key?: string; prompt_id?: string; status?: string };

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

/** An upload as a collector sends it: one that brings whole commands to the address for them, as the collector does. */
const put = (app: Hono<Env>, sent: ReturnType<typeof upload>, to?: "plain" | "commands") => {
  const commands = to ? to === "commands" : sent.session.tool_calls.some((c) => "command" in c);
  return call(app, "PUT", `/sessions/${sent.session.machine_id}/claude-code/${sent.session.session_id}${commands ? "/commands" : ""}`, sent);
};

async function stored(id: string): Promise<{ text: string; calls: any[] }> {
  const [row] = await db.asOrg(DEFAULT_ORG, (scoped) =>
    scoped.query<{ payload: unknown }>(`SELECT payload::text AS payload FROM sessions WHERE org_id = $1 AND session_id = $2`, [scoped.orgId, id]),
  );
  const text = String(row!.payload);
  return { text, calls: JSON.parse(text).session.tool_calls };
}

test("a rewritten command gets a fresh activity for its retry, even with the same call ID", async () => {
  const model = firstWord();
  const app = createApp(db, { activity: model });
  const first = { id: "a", retry_key: "a".repeat(64), prompt_id: "turn", status: "failed", command: "test SECRET" };
  const again = { ...first, id: "b", status: "ok" };
  const build = { ...again, retry_key: "b".repeat(64), command: "build SECRET" };
  const id = "rewritten";
  assert.equal((await put(app, upload(id, [first, build]))).status, 200);
  assert.equal((await put(app, upload(id, [first, again]))).status, 200);
  assert.deepEqual(model.asked, ["test SECRET", "build SECRET", "test SECRET"]);
  const kept = await stored(id);
  assert.ok(!kept.text.includes("SECRET"));
  assert.deepEqual(kept.calls[1].activity.labels, ["test"]);
  const [row] = await db.asOrg(DEFAULT_ORG, scoped => scoped.query<{ n: string }>(
    "SELECT retry_breakdown #>> '{by_activity,test,unchanged}' AS n FROM sessions WHERE org_id = $1 AND session_id = $2",
    [scoped.orgId, id],
  ));
  assert.equal(row!.n, "1");
  // A plain upload cannot put back the stale answer at storage time either.
  assert.equal((await put(app, upload(id, [first, build]), "plain")).status, 200);
  assert.equal((await stored(id)).calls[1].activity, undefined);
});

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
    reads: () => true,
    async name(commands) {
      assert.equal((await put(answering, upload("raced", calls))).status, 200);
      return commands.map(() => null);
    },
    stop() {},
  };
  assert.equal((await put(createApp(db, { activity: slow }), upload("raced", calls))).status, 200);
  assert.deepEqual((await stored("raced")).calls[0].activity, { labels: ["git"], confidence: 0.9, model: "m1" });
});

test("a later sandbox's upload that will not be stored has its commands taken out unread", async () => {
  const model = firstWord();
  const app = createApp(db, { activity: model });
  const whole = upload("resumed", [{ id: "t1", command: "git status" }]);
  whole.session.counts.prompts = 3;
  assert.equal((await put(app, whole)).status, 200);
  model.asked.length = 0;
  // The next sandbox has seen one prompt only: the server keeps what it has.
  const part = upload("resumed", [{ id: "t9", command: "cargo test # SECRET" }]);
  assert.deepEqual((await put(app, part)).body, { stored: false });
  assert.deepEqual(model.asked, []);
  assert.deepEqual((await stored("resumed")).calls.map((c) => c.tool_use_id), ["t1"]);
});

test("a repository its person stopped has its commands taken out unread, and so has someone else's session", async () => {
  const model = firstWord();
  const app = createApp(db, { activity: model });
  // The person the platform names stopped the repository, from a machine of theirs.
  const dee = await tokenFor(db, { email: "dee@example.com", role: "member" });
  const stop = await app.request("/api/v1/repos/excluded", {
    method: "PUT",
    headers: { authorization: `Bearer ${dee}`, "content-type": "application/json" },
    body: JSON.stringify({ repo: "github.com/acme/secret" }),
  });
  assert.equal(stop.status, 200);
  const stopped = upload("stopped", [{ id: "t1", command: "git push # SECRET" }]);
  (stopped.session as any).user = { name: null, email: "dee@example.com" };
  stopped.session.repo.remote = "github.com/acme/secret";
  for (const _ of [1, 2]) {
    assert.deepEqual((await put(app, stopped)).body, { stored: false, excluded: true });
  }
  assert.deepEqual(model.asked, []);

  // A session another person's machine uploaded: refused, and not read first.
  const theirs = upload("theirs", [{ id: "t1", command: "git status" }]);
  (theirs.session as any).user = { name: null, email: "eve@example.com" };
  assert.equal((await put(app, theirs)).status, 200);
  model.asked.length = 0;
  const again = upload("theirs", [{ id: "t1", command: "git status" }, { id: "t2", command: "cargo test" }]);
  (again.session as any).user = { name: null, email: "dee@example.com" };
  again.session.repo.remote = "github.com/acme/web";
  assert.equal((await put(app, again)).status, 409);
  assert.deepEqual(model.asked, []);

  // The person the platform names was removed from the organisation.
  await db.asOrg(DEFAULT_ORG, (tx) =>
    tx.query(`INSERT INTO users (id, org_id, email, role, removed_at) VALUES ('u_fay', $1, 'fay@example.com', 'member', now())`, [tx.orgId]),
  );
  const gone = upload("gone", [{ id: "t1", command: "git push # SECRET" }]);
  (gone.session as any).user = { name: null, email: "fay@example.com" };
  const refused = await put(app, gone);
  assert.ok(refused.status >= 400 && refused.status < 500, JSON.stringify(refused));
  assert.deepEqual(model.asked, []);
});

test("the same command run twice in an upload is asked about once, and both have the answer", async () => {
  const model = firstWord();
  const app = createApp(db, { activity: model });
  const twice = upload("twice", [{ id: "t1", command: "npm test" }, { id: "t2", command: "npm test" }, { id: "t3", command: "git status" }]);
  assert.equal((await put(app, twice)).status, 200);
  assert.deepEqual(model.asked, ["npm test", "git status"]);
  assert.deepEqual((await stored("twice")).calls.map((c) => c.activity?.labels ?? null), [["npm"], ["npm"], ["git"]]);
});

test("a command too slow for a new model keeps what an earlier model said of it", async () => {
  const earlier = firstWord("m0");
  assert.equal((await put(createApp(db, { activity: earlier }), upload("slow", [{ id: "t1", command: "hang on" }]))).status, 200);
  const slow = workerActivity("m1", fakeWorker(HANGING.replace('if (command === "hang")', 'if (command.startsWith("hang"))')), dir, { commandMs: 300 });
  try {
    assert.equal((await put(createApp(db, { activity: slow }), upload("slow", [{ id: "t1", command: "hang on" }, { id: "t2", command: "hang up" }]))).status, 200);
    const calls = (await stored("slow")).calls;
    assert.deepEqual(calls[0].activity, { labels: ["hang"], confidence: 0.9, model: "m0" });
    // One with nothing said of it before is kept as asked, without an answer.
    assert.deepEqual(calls[1].activity, { labels: null, confidence: 0, model: "m1" });
    // The one without an answer is asked once more, and is slow again; then neither is asked: the third upload does not wait for them.
    // (A command answered between them: three slow ones in a row would be the worker failing.)
    const again = [{ id: "t1", command: "hang on" }, { id: "t3", command: "git" }, { id: "t2", command: "hang up" }];
    const asking = Date.now();
    assert.equal((await put(createApp(db, { activity: slow }), upload("slow", again))).status, 200);
    // It was asked: the upload waited out its time.
    assert.ok(Date.now() - asking >= 250, `${Date.now() - asking} ms`);
    assert.deepEqual((await stored("slow")).calls[2].activity, { labels: null, confidence: 0, model: "m1" });
    const started = Date.now();
    assert.equal((await put(createApp(db, { activity: slow }), upload("slow", again))).status, 200);
    assert.ok(Date.now() - started < 300, `${Date.now() - started} ms`);
    assert.deepEqual((await stored("slow")).calls[0].activity.model, "m0");
    assert.ok(slow.reads());
  } finally {
    slow.stop();
  }
});

test("whatever stores an upload stores no whole command", async () => {
  const sent = upload("direct", [{ id: "t1", command: "git push # SECRET" }]);
  await db.asOrg(DEFAULT_ORG, (scoped) =>
    storeUpload(scoped, sent as never, { orgId: DEFAULT_ORG, email: "cloud@example.com", name: null, role: "env", tokenId: null, userId: null, owner: false } as never),
  );
  const kept = await stored("direct");
  assert.ok(!kept.text.includes("SECRET") && !kept.text.includes('"command"'));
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
  // A whole command from a person's machine, which no collector sends, is neither read nor kept.
  assert.equal((await put(app, upload("local-2", [{ id: "t1", command: "git push # SECRET" }], false))).status, 200);
  assert.deepEqual(model.asked, []);
  assert.ok(!(await stored("local-2")).text.includes("SECRET"));
  // What does not look like an answer is not kept: labels that are not activities' names (a command echoed), a model's name that is not one.
  const echoed = { labels: ["git push origin main"], confidence: 0.9, model: "command-activity-1" };
  const named = { labels: ["git"], confidence: 0.9, model: "rm -rf / # a command" };
  const over = { labels: ["git"], confidence: 7, model: "command-activity-1" };
  assert.equal((await put(app, upload("local-3", [{ id: "t1", activity: echoed }, { id: "t2", activity: named }, { id: "t3", activity: over }, { id: "t4", activity: { labels: null, confidence: 0.2, model: "m" } }], false))).status, 200);
  const odd = await stored("local-3");
  assert.deepEqual(odd.calls.map((c) => c.activity), [undefined, undefined, undefined, { labels: null, confidence: 0.2, model: "m" }]);
  assert.ok(!odd.text.includes("git push") && !odd.text.includes("rm -rf"));
});

test("an answer is kept as labels, confidence and model, and nothing else in its place", async () => {
  const app = createApp(db, { activity: firstWord() });
  for (const cloud of [true, false]) {
    const id = `shape-${cloud}`;
    const calls: Sent[] = [
      { id: "t1", activity: { labels: ["git"] } },
      { id: "t2", activity: { labels: ["git"], confidence: 0.5, model: "m", extra: "SECRET2" } },
      { id: "t3", activity: { whatever: "SECRET3" } },
    ];
    assert.equal((await put(app, upload(id, calls, cloud))).status, 200);
    const kept = await stored(id);
    assert.deepEqual(
      kept.calls.map((c) => c.activity),
      [undefined, { labels: ["git"], confidence: 0.5, model: "m" }, undefined],
    );
    assert.ok(!kept.text.includes("SECRET"));
  }
});

test("an answer stored while an upload waited for the model is not replaced by what that upload read before", async () => {
  // Read before: not read in time by this model, or said by an earlier one.
  const cases: [string, string, Named][] = [
    ["unread", "m1", { labels: null, confidence: 0, model: "m1" }],
    ["older", "m0", { labels: ["old"], confidence: 0.5, model: "m0" }],
  ];
  for (const [label, model, before] of cases) {
    const id = `meanwhile-${label}`;
    const calls: Sent[] = [{ id: "t1", command: "git status" }];
    const seeding: Activity = { model, reads: () => true, name: async (cs) => cs.map(() => before), stop() {} };
    await put(createApp(db, { activity: seeding }), upload(id, calls));
    assert.deepEqual((await stored(id)).calls[0].activity, before);
    // While this one waits, another upload of the session is answered and stored; this one then gets no answer.
    const answering = createApp(db, { activity: firstWord("m1") });
    const waiting: Activity = {
      model: "m1",
      reads: () => true,
      async name(cs) {
        assert.equal((await put(answering, upload(id, calls))).status, 200);
        return cs.map(() => null);
      },
      stop() {},
    };
    assert.equal((await put(createApp(db, { activity: waiting }), upload(id, calls))).status, 200);
    assert.deepEqual((await stored(id)).calls[0].activity, { labels: ["git"], confidence: 0.9, model: "m1" }, label);
  }
});

test("a command not asked again in one organisation is still asked in another", async () => {
  const asked: string[] = [];
  const declining: Activity = {
    model: "m1",
    reads: () => true,
    async name(cs) {
      asked.push(...cs);
      return cs.map(() => ({ labels: null, confidence: 0, model: "m1" }));
    },
    stop() {},
  };
  const sent = upload("two-orgs", [{ id: "t1", command: "a very long heredoc" }]) as any;
  const kept = keptActivities([{ tool_use_id: "t1", activity: { labels: null, confidence: 0, model: "m1" } }]);
  await named(sent, kept, declining, undefined, "org-a");
  await named(sent, kept, declining, undefined, "org-a");
  await named(sent, kept, declining, undefined, "org-b");
  assert.equal(asked.length, 2);
});

test("whole commands are read only from the address for them: an older server has none, and refuses what is sent there", async () => {
  const model = firstWord();
  const app = createApp(db, { activity: model });
  // Sent to the plain address, as to a server from before naming them: taken out unread.
  assert.equal((await put(app, upload("plain", [{ id: "t1", command: "git status # SECRET" }]), "plain")).status, 200);
  assert.deepEqual(model.asked, []);
  const plain = await stored("plain");
  assert.equal(plain.calls[0].activity, undefined);
  assert.ok(!plain.text.includes("SECRET"));
  // To the address for them (an env token may upload there): named, and not kept.
  assert.equal((await put(app, upload("plain", [{ id: "t1", command: "git status # SECRET" }]), "commands")).status, 200);
  assert.deepEqual(model.asked, ["git status # SECRET"]);
  assert.deepEqual((await stored("plain")).calls[0].activity, { labels: ["git"], confidence: 0.9, model: "m1" });
  // An env token may not take a session back at that address.
  const back = await call(app, "DELETE", "/sessions/cloud/claude-code/plain/commands");
  assert.equal(back.status, 403);
});

/** A worker, as a script: what the real one says, by the command's first word. */
function fakeWorker(body: string): string {
  const path = join(dir, `worker-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const HANGING_AT = 'if (command === "hang") await new Promise(() => {});';
const ANSWERING = `
import { createInterface } from "node:readline";
console.log(JSON.stringify({ model: "m1" }));
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command === "die") process.exit(1);
  console.log(JSON.stringify(command === "broken" ? { error: "no" } : command === "unsure" ? { labels: null, confidence: 0.21234 } : { labels: [command], confidence: 0.98765 }));
}`;

const HANGING = ANSWERING.replace('if (command === "die") process.exit(1);', HANGING_AT);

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
    fakeWorker(HANGING),
    dir,
  );
  try {
    const started = Date.now();
    assert.deepEqual((await hanging.name(["git", "hang", "test"], Date.now() + 2_000)).map((x) => x?.labels ?? null), [["git"], null, null]);
    assert.ok(Date.now() - started < 8_000);
    assert.deepEqual((await hanging.name(["test"], soon())).map((x) => x?.labels), [["test"]]);
  } finally {
    hanging.stop();
  }
  // A command that takes longer than any one command may has no answer; the rest are still asked.
  const slow = workerActivity("m1", fakeWorker(HANGING), dir, { commandMs: 300 });
  try {
    assert.deepEqual(await slow.name(["git", "hang", "test"], soon()), [
      { labels: ["git"], confidence: 0.9877, model: "m1" },
      { labels: null, confidence: 0, model: "m1" },
      { labels: ["test"], confidence: 0.9877, model: "m1" },
    ]);
    assert.ok(slow.reads());
  } finally {
    slow.stop();
  }
});

test("a command too slow once is still asked in other sessions, and a worker's labels must be the model's activities", async () => {
  const marker = join(dir, "slow-once");
  // Slow the first time it is started only, and calls each command by its first word.
  const once = fakeWorker(`import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const first = !existsSync(${JSON.stringify(marker)});
writeFileSync(${JSON.stringify(marker)}, "x");
console.log(JSON.stringify({ model: "m1" }));
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (first) await new Promise((done) => setTimeout(done, 2000));
  const word = command.split(" ")[0];
  console.log(JSON.stringify({ labels: word === "say" ? [command] : [word], confidence: 0.5 }));
}`);
  const model = workerActivity("m1", once, dir, { commandMs: 300, names: ["git", "test"] });
  try {
    const app = createApp(db, { activity: model });
    assert.equal((await put(app, upload("slow-a", [{ id: "t1", command: "git status" }]))).status, 200);
    assert.deepEqual((await stored("slow-a")).calls[0].activity, { labels: null, confidence: 0, model: "m1" });
    assert.equal((await put(app, upload("slow-b", [{ id: "t1", command: "git status" }, { id: "t2", command: "say SECRET" }, { id: "t3", command: "ls -la" }]))).status, 200);
    const calls = (await stored("slow-b")).calls;
    assert.deepEqual(calls[0].activity, { labels: ["git"], confidence: 0.5, model: "m1" });
    // What the worker said back of a command, and a name the model does not have, are no answer.
    assert.equal(calls[1].activity, undefined);
    assert.equal(calls[2].activity, undefined);
    assert.ok(!(await stored("slow-b")).text.includes("SECRET"));
    // The session that had it slow is asked again with its next upload: the worker was slow then, and not the command.
    assert.equal((await put(app, upload("slow-a", [{ id: "t1", command: "git status" }]))).status, 200);
    assert.deepEqual((await stored("slow-a")).calls[0].activity, { labels: ["git"], confidence: 0.5, model: "m1" });
  } finally {
    model.stop();
  }
});

test("a command the model would not read is asked once more, and not with every upload", async () => {
  const asked: string[] = [];
  // Too long to read: no labels, and a confidence of 0, at once.
  const declining: Activity = {
    model: "m1",
    reads: () => true,
    async name(commands) {
      asked.push(...commands);
      return commands.map(() => ({ labels: null, confidence: 0, model: "m1" }));
    },
    stop() {},
  };
  const app = createApp(db, { activity: declining });
  for (let i = 0; i < 3; i++) {
    assert.equal((await put(app, upload("declined", [{ id: "t1", command: "a very long heredoc" }]))).status, 200);
    assert.deepEqual((await stored("declined")).calls[0].activity, { labels: null, confidence: 0, model: "m1" });
  }
  assert.equal(asked.length, 2);
});

test("a command too slow twice is not asked a third time, and a worker that will not stop is killed", async () => {
  const asked = join(dir, "asked-slow");
  const pids = join(dir, "pids-slow");
  writeFileSync(asked, "");
  writeFileSync(pids, "");
  // Heeds no request to stop, as a worker that hangs may not.
  const stubborn = fakeWorker(`import { appendFileSync } from "node:fs";
process.on("SIGTERM", () => {});
appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
${ANSWERING.replace('if (command === "die") process.exit(1);', `appendFileSync(${JSON.stringify(asked)}, "x"); if (command === "hang") await new Promise(() => setInterval(() => {}, 1000));`)}`);
  const model = workerActivity("m1", stubborn, dir, { commandMs: 300 });
  try {
    const app = createApp(db, { activity: model });
    for (let i = 0; i < 3; i++) {
      assert.equal((await put(app, upload("slow-twice", [{ id: "t1", command: "hang" }]))).status, 200);
      assert.deepEqual((await stored("slow-twice")).calls[0].activity, { labels: null, confidence: 0, model: "m1" });
    }
    assert.equal(readFileSync(asked, "utf8"), "xx");
    await new Promise((done) => setTimeout(done, 300));
    for (const pid of readFileSync(pids, "utf8").trim().split("\n").map(Number)) {
      assert.throws(() => process.kill(pid, 0), `the worker ${pid} given up on was left running`);
    }
  } finally {
    model.stop();
    // Whatever this left (a worker that heeds no request to stop) would hold the run open: a failure here is a failure, not a hang.
    for (const pid of readFileSync(pids, "utf8").trim().split("\n").filter(Boolean).map(Number)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
});

test("a worker too slow for every command is taken for failed, and said", async () => {
  const logged: unknown[][] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => logged.push(args);
  const slow = workerActivity("m1", fakeWorker(HANGING.replace('if (command === "hang")', 'if (command.startsWith("hang"))')), dir, { commandMs: 200 });
  try {
    const answers = await slow.name(["hang 1", "hang 2", "hang 3", "git"], Date.now() + 10_000);
    assert.deepEqual(answers.map((a) => a && a.confidence), [0, 0, 0, null]);
    assert.ok(!slow.reads());
    assert.ok(logged.some((line) => String(line[1]).includes("3 commands in a row")), JSON.stringify(logged));
  } finally {
    console.error = error;
    slow.stop();
  }
});

test("stopping stops a worker that is still loading, lets the upload waiting for it go, and starts none after", async () => {
  const pid = join(dir, "loading-pid");
  const starts = join(dir, "loading-starts");
  const loading = workerActivity(
    "m1",
    fakeWorker(`import { appendFileSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pid)}, String(process.pid));\nappendFileSync(${JSON.stringify(starts)}, "x");\nawait new Promise((done) => setTimeout(done, 3000));\n${ANSWERING}`),
    dir,
  );
  const started = Date.now();
  const waiting = loading.name(["git"], Date.now() + 10_000);
  await new Promise((done) => setTimeout(done, 300));
  loading.stop();
  assert.deepEqual(await waiting, [null]);
  assert.ok(Date.now() - started < 2_500, "the upload waited for the model all the same");
  await new Promise((done) => setTimeout(done, 300));
  assert.throws(() => process.kill(Number(readFileSync(pid, "utf8")), 0), "the loading worker was left running");
  assert.deepEqual(await loading.name(["git"], Date.now() + 10_000), [null]);
  assert.equal(readFileSync(starts, "utf8"), "x");
});

test("a worker is given only PATH of the server's environment, and what it writes once asked is not logged", async () => {
  const logged: unknown[][] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => logged.push(args);
  // A model folder, as the server is configured with one.
  const folder = join(dir, "env-model");
  mkdirSync(folder);
  const library = process.platform === "darwin" ? "libonnxruntime.dylib" : process.platform === "win32" ? "onnxruntime.dll" : "libonnxruntime.so";
  for (const file of ["model.onnx", "tokenizer.json", library]) writeFileSync(join(folder, file), "");
  writeFileSync(join(folder, "policy.json"), JSON.stringify({ model: "m1" }));
  const worker = fakeWorker(
    ANSWERING.replace(
      "console.log(JSON.stringify(command ===",
      'if (command === "env") { const allowed = ["PATH", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "SystemRoot", "SESSIONLY_ONNXRUNTIME"]; console.log(JSON.stringify({ labels: [Object.keys(process.env).every((k) => allowed.includes(k)) ? "none" : "more"], confidence: 0.9 })); continue; }\n  if (command.startsWith("curl")) { process.stderr.write(`panicked at ${command}`); process.exit(3); }\n  if (command.startsWith("echo")) { console.log(command); continue; }\n  console.log(JSON.stringify(command ===',
    ),
  );
  const telling = activityFrom({ ...process.env, SESSIONLY_TEST_SECRET: "the database's address", SESSIONLY_ACTIVITY_DIR: folder, SESSIONLY_ACTIVITY_WORKER: worker })!;
  try {
    assert.deepEqual((await telling.name(["env"], Date.now() + 10_000))[0]?.labels, ["none"]);
    // Tried again at once, each failure: what the server waits after one is not what is tested here.
    const again = workerActivity("m1", worker, folder, { againMs: 0 });
    assert.deepEqual(await again.name(["curl -H 'Authorization: Bearer SECRET'"], Date.now() + 10_000), [null]);
    // A line that is not an answer may be the command itself.
    assert.deepEqual(await again.name(["echo SECRET-TOKEN"], Date.now() + 10_000), [null]);
    again.stop();
    assert.ok(!JSON.stringify(logged).includes("SECRET"), JSON.stringify(logged));
    assert.ok(logged.some((line) => String(line[1]).includes("exit code 3")), JSON.stringify(logged));
    assert.ok(logged.some((line) => String(line[1]).includes("not JSON")), JSON.stringify(logged));
  } finally {
    console.error = error;
    telling.stop();
  }
});

test("a model that is slow to load is left loading by an upload that cannot wait, and a worker that is another model is not asked", async () => {
  const soon = () => Date.now() + 10_000;
  const starts = join(dir, "starts");
  const loading = workerActivity(
    "m1",
    fakeWorker(`import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(starts)}, "x");\nawait new Promise((done) => setTimeout(done, 1500));\n${ANSWERING}`),
    dir,
  );
  try {
    assert.deepEqual(await loading.name(["git"], Date.now() + 200), [null]);
    assert.deepEqual(await loading.name(["test"], Date.now() + 200), [null]);
    assert.deepEqual((await loading.name(["lint"], soon())).map((x) => x?.labels), [["lint"]]);
    // Started once: neither upload that gave up took it down.
    assert.equal(readFileSync(starts, "utf8"), "x");
    assert.ok(loading.reads());
  } finally {
    loading.stop();
  }
  // One that became ready after everyone gave up is still stopped for having nothing to do.
  const pid = join(dir, "pid");
  const idling = workerActivity("m1", fakeWorker(`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pid)}, String(process.pid));\nawait new Promise((done) => setTimeout(done, 600));\n${ANSWERING}`), dir, {
    idleMs: 300,
  });
  assert.deepEqual(await idling.name(["git"], Date.now() + 100), [null]);
  await new Promise((done) => setTimeout(done, 2_500));
  const started = Number(readFileSync(pid, "utf8"));
  assert.ok(started > 0);
  assert.throws(() => process.kill(started, 0), "the worker was left running");
  // A start that ends in the middle of an upload's commands does not set the idle timer going: the worker is not stopped under them.
  const busy = workerActivity("m1", fakeWorker(`await new Promise((done) => setTimeout(done, 400));\n${ANSWERING.replace("console.log(JSON.stringify(command ===", "await new Promise((done) => setTimeout(done, 250));\n  console.log(JSON.stringify(command ===")}`), dir, {
    idleMs: 300,
  });
  assert.deepEqual((await busy.name(["git", "test", "lint", "edit"], soon())).map((x) => x?.labels), [["git"], ["test"], ["lint"], ["edit"]]);
  assert.ok(busy.reads());
  busy.stop();
  // One whose start fails after its upload gave up is given up on all the same, and said.
  const logged: unknown[][] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => logged.push(args);
  try {
    const late = workerActivity("m1", fakeWorker(`await new Promise((done) => setTimeout(done, 30_000));`), dir, { loadMs: 600 });
    assert.deepEqual(await late.name(["git"], Date.now() + 100), [null]);
    assert.ok(late.reads());
    await new Promise((done) => setTimeout(done, 1_200));
    assert.ok(!late.reads());
    assert.ok(logged.some((line) => String(line[1]).includes("was not loaded")), JSON.stringify(logged));
  } finally {
    console.error = error;
  }
  // One that never becomes ready is given up on, and commands are not asked for meanwhile.
  const never = workerActivity("m1", fakeWorker(`await new Promise((done) => setTimeout(done, 30_000));`), dir, { loadMs: 300 });
  assert.deepEqual(await never.name(["git"], soon()), [null]);
  assert.ok(!never.reads());
  never.stop();
  // The folder's files were replaced since the server read the model's name.
  const other = workerActivity("m1", fakeWorker(ANSWERING.replace('{ model: "m1" }', '{ model: "m2" }')), dir);
  assert.deepEqual(await other.name(["git"], soon()), [null]);
  assert.ok(!other.reads());
});

test("a worker that cannot be started says why, and the server stops asking for commands", async () => {
  const soon = () => Date.now() + 10_000;
  const logged: unknown[][] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => logged.push(args);
  try {
    const none = workerActivity("m1", join(dir, "no-such-worker"), dir);
    assert.ok(none.reads());
    assert.deepEqual(await none.name(["git"], soon()), [null]);
    assert.ok(!none.reads());
    const silent = workerActivity("m1", fakeWorker(`console.error("no model here"); process.exit(1);`), dir);
    assert.deepEqual(await silent.name(["git"], soon()), [null]);
    // What the worker wrote as it went is what is logged.
    assert.ok(logged.some((line) => String(line[1]).includes("no model here")), JSON.stringify(logged));
    // A server whose worker has failed says nothing of activities when pinged.
    const app = createApp(db, { activity: silent });
    assert.equal((await call(app, "GET", "/ping")).body.activity, undefined);
  } finally {
    console.error = error;
  }
});

test("a folder is a model only with everything in it, readable", () => {
  const said: string[] = [];
  const say = (line: string) => said.push(line);
  assert.equal(activityFrom({}, say), null);
  assert.equal(said.length, 0);
  const model = join(dir, "model");
  mkdirSync(model);
  const library = process.platform === "darwin" ? "libonnxruntime.dylib" : process.platform === "win32" ? "onnxruntime.dll" : "libonnxruntime.so";
  const files = ["policy.json", "model.onnx", "tokenizer.json", library, "sessionly-activity"];
  const fill = () => {
    for (const file of files) writeFileSync(join(model, file), file === "policy.json" ? JSON.stringify({ model: "command-activity-1" }) : "", { mode: 0o755 });
  };
  fill();
  assert.equal(activityFrom({ SESSIONLY_ACTIVITY_DIR: model }, say)?.model, "command-activity-1");
  assert.equal(said.length, 0);
  // Without any one of them it is none, and the server says which.
  for (const file of files) {
    rmSync(join(model, file));
    assert.equal(activityFrom({ SESSIONLY_ACTIVITY_DIR: model }, say), null, file);
    assert.ok(said.at(-1)!.includes(file), said.at(-1));
    fill();
  }
  writeFileSync(join(model, "policy.json"), "{}");
  assert.equal(activityFrom({ SESSIONLY_ACTIVITY_DIR: model }, say), null);
  fill();
  // A file the server may not read is as good as missing (whoever runs the tests as root reads everything).
  if (process.getuid?.() !== 0) {
    chmodSync(join(model, "model.onnx"), 0o000);
    assert.equal(activityFrom({ SESSIONLY_ACTIVITY_DIR: model }, say), null);
    chmodSync(join(model, "model.onnx"), 0o644);
  }
  // The worker and the library may be somewhere else.
  rmSync(join(model, "sessionly-activity"));
  rmSync(join(model, library));
  assert.equal(activityFrom({ SESSIONLY_ACTIVITY_DIR: model, SESSIONLY_ACTIVITY_WORKER: join(model, "nowhere") }, say), null);
  writeFileSync(join(dir, "elsewhere"), "", { mode: 0o755 });
  assert.equal(
    activityFrom({ SESSIONLY_ACTIVITY_DIR: model, SESSIONLY_ACTIVITY_WORKER: join(dir, "elsewhere"), SESSIONLY_ONNXRUNTIME: join(dir, "elsewhere") }, say)?.model,
    "command-activity-1",
  );
});
