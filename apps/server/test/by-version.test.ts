import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Upload } from "@sessionly/schema";
import { createApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { newOrg, testDb, tokenFor } from "./helpers.ts";

let db: Db;
let app: ReturnType<typeof createApp>;
const tokens = { admin: "", ann: "", bob: "", viewer: "", other: "" };

function upload(source: string, id: string, version: string | null | undefined, usd: number): Upload {
  return {
    schema_version: 1,
    session: {
      schema_version: 1,
      source,
      collector_version: "0.10.2",
      machine_id: "m1",
      captured_by: "hooks",
      content: "metadata",
      session_id: id,
      started_at: "2026-11-10T10:00:00Z",
      ended_at: "2026-11-10T10:30:00Z",
      cost: { total_usd: usd, source: "recorded" },
      ...(version === undefined ? {} : { agent_version: version }),
    },
  } as Upload;
}

async function put(token: string, body: Upload): Promise<void> {
  const s = body.session!;
  const response = await app.request(`/api/v1/sessions/${s.machine_id}/${s.source}/${s.session_id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
}

async function get(token: string, path: string) {
  const response = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: (await response.json()) as any };
}

/** Each group's key with how many sessions and what they cost, by key. */
const groups = async (token: string, more = "") =>
  Object.fromEntries(
    ((await get(token, `/summary?by=agent_version${more}`)).body.groups as any[]).map((g) => [g.key, [g.sessions, g.cost_usd]]),
  );
const ids = async (token: string, filters: string) =>
  ((await get(token, `/sessions?${filters}`)).body.sessions as any[]).map((s) => s.session_id).sort();

before(async () => {
  db = await testDb();
  app = createApp(db);
  tokens.admin = await tokenFor(db, { email: "boss@example.com", role: "admin" });
  tokens.ann = await tokenFor(db, { email: "ann@example.com", role: "member" });
  tokens.bob = await tokenFor(db, { email: "bob@example.com", role: "member" });
  tokens.viewer = await tokenFor(db, { email: "guest@example.com", role: "viewer" });
  await newOrg(db, "elsewhere");
  tokens.other = await tokenFor(db, { email: "eve@example.com", role: "admin" }, "elsewhere");

  await put(tokens.ann, upload("claude-code", "c-old", "2.1.298", 1));
  await put(tokens.ann, upload("claude-code", "c-new", "2.1.302", 2));
  await put(tokens.bob, upload("claude-code", "c-bob", "2.1.302", 4));
  // the same version of another agent is another group
  await put(tokens.bob, upload("codex", "x-same", "2.1.302", 8));
  await put(tokens.bob, upload("codex", "x-own", "0.169.0", 16));
  // none named, and none known: one group for the agent
  await put(tokens.ann, upload("grok", "g-none", undefined, 32));
  await put(tokens.bob, upload("grok", "g-null", null, 64));
  await put(tokens.ann, upload("grok", "g-kept", "1.0.77", 128));
  await put(tokens.ann, upload("grok", "g-built", "1.0.77+build.5", 0));
  await put(tokens.other, upload("claude-code", "c-theirs", "9.9.9", 256));
});
after(() => db.close());

test("a summary by agent version has a group for each agent's version, and one for those that name none", async () => {
  assert.deepEqual(await groups(tokens.admin), {
    "claude-code 2.1.298": [1, 1],
    "claude-code 2.1.302": [2, 6],
    "codex 2.1.302": [1, 8],
    "codex 0.169.0": [1, 16],
    "grok (unknown)": [2, 96],
    "grok 1.0.77": [1, 128],
    "grok 1.0.77+build.5": [1, 0],
  });
  const summary = (await get(tokens.admin, "/summary?by=agent_version")).body;
  assert.deepEqual([summary.total.sessions, summary.total.cost_usd], [9, 255]);
  // largest cost first, as the other groupings are
  assert.deepEqual(summary.groups.map((g: any) => g.key).slice(0, 2), ["grok 1.0.77", "grok (unknown)"]);
  // a viewer sees the organisation's, a member their own, and nobody another organisation's
  assert.deepEqual(await groups(tokens.viewer), await groups(tokens.admin));
  assert.deepEqual(await groups(tokens.ann), {
    "claude-code 2.1.298": [1, 1],
    "claude-code 2.1.302": [1, 2],
    "grok (unknown)": [1, 32],
    "grok 1.0.77": [1, 128],
    "grok 1.0.77+build.5": [1, 0],
  });
  assert.deepEqual(await groups(tokens.other), { "claude-code 9.9.9": [1, 256] });
});

test("a session not read from its payload yet is with those that name no version", async () => {
  await db.query(`UPDATE sessions SET agent_version = NULL WHERE session_id = 'c-old'`);
  try {
    const now = await groups(tokens.admin);
    assert.deepEqual([now["claude-code (unknown)"], now["claude-code 2.1.298"]], [[1, 1], undefined]);
    assert.deepEqual(await ids(tokens.admin, "tool=claude-code&agent_version_is=(unknown)"), ["c-old"]);
    assert.deepEqual(await ids(tokens.admin, "agent_version_is=2.1.298"), []);
  } finally {
    await db.query(`UPDATE sessions SET agent_version = '2.1.298' WHERE session_id = 'c-old'`);
  }
});

test("sessions are kept by the version of their agent exactly", async () => {
  // of every agent with that version, or of one
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=2.1.302"), ["c-bob", "c-new", "x-same"]);
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=2.1.302&tool=claude-code"), ["c-bob", "c-new"]);
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=2.1.302&tool=grok"), []);
  // exactly: not part of it, and nothing in it is a pattern
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=2.1.30"), []);
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=2.1.30%25"), []);
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=2.1.30_"), []);
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=(unknown)"), ["g-none", "g-null"]);
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=(unknown)&tool=codex"), []);
  // an empty one is no filter
  assert.equal((await ids(tokens.admin, "agent_version_is=")).length, 9);
  // a `+` is sent as any address has it: left as it is, it is a blank
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=1.0.77%2Bbuild.5"), ["g-built"]);
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=1.0.77+build.5"), []);
  // with the others, and for whoever asks
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=2.1.302&user_is=ann@example.com"), ["c-new"]);
  assert.deepEqual(await ids(tokens.ann, "agent_version_is=2.1.302"), ["c-new"]);
  assert.deepEqual(await ids(tokens.other, "agent_version_is=2.1.302"), []);
  // a summary takes it too: a group of the summary by version, asked for alone
  assert.deepEqual(await groups(tokens.admin, "&tool=claude-code&agent_version_is=2.1.302"), { "claude-code 2.1.302": [2, 6] });
  const byUser = (await get(tokens.admin, "/summary?by=user&tool=grok&agent_version_is=(unknown)")).body;
  assert.deepEqual(byUser.groups.map((g: any) => [g.key, g.sessions]), [["bob@example.com", 1], ["ann@example.com", 1]]);
});

test("what a summary can be grouped by is said where it is asked for something else", async () => {
  const refused = await get(tokens.admin, "/summary?by=version");
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused.body), /by must be user, repo, model, tool, day, runtime or agent_version/);
});
