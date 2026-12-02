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
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=(unknown)&tool=grok"), ["g-none", "g-null"]);
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=(unknown)&tool=codex"), []);
  // an empty one is no filter
  assert.deepEqual(await ids(tokens.admin, "agent_version_is=&tool=codex"), ["x-own", "x-same"]);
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

test("a version is asked for as a session has it, and found as it is kept", async () => {
  // longer than is kept, and with blanks around it: kept cut, and found by all of it as by what is kept
  const long = `7.${"1".repeat(80)}`;
  await put(tokens.ann, upload("opencode", "o-long", ` ${long}\n`, 0));
  const kept = long.slice(0, 64);
  assert.deepEqual(Object.keys(await groups(tokens.admin, "&tool=opencode")), [`opencode ${kept}`]);
  for (const asked of [long, kept, ` ${long}\n`, `\t${kept} `]) {
    assert.deepEqual(await ids(tokens.admin, `agent_version_is=${encodeURIComponent(asked)}`), ["o-long"], asked);
  }
  assert.deepEqual(await ids(tokens.admin, `agent_version_is=${kept.slice(0, 63)}`), []);
  // with blanks around it, the group of those that name none is still that one
  assert.deepEqual(await ids(tokens.admin, "tool=grok&agent_version_is=%20(unknown)%20"), ["g-none", "g-null"]);
  // and nothing but blanks is no filter, as an empty one is
  assert.deepEqual(await ids(tokens.admin, "tool=codex&agent_version_is=%20%09"), ["x-own", "x-same"]);
  // a long run of blanks inside one takes no longer than it is long
  assert.deepEqual(await ids(tokens.admin, `agent_version_is=x${"+".repeat(12_000)}x`), []);
});

test("files, and what other agents' sessions did later, are of the version asked for", async () => {
  const ended = "2026-11-10T10:30:00Z";
  const later = (source: string, fixes: number) => ({
    checkpoint: "7d",
    lines_tracked: 40,
    fix_commits: fixes,
    likely_fix_commits: fixes,
    lines_fixed: fixes,
    rework_commits: 0,
    lines_reworked: 0,
    revert_commits: 0,
    lines_reverted: 0,
    relanded: false,
    computed_at: "2026-11-18T10:30:00Z",
    age_seconds: 8 * 86_400,
    ended_at: ended,
    late: false,
    scope: "head_and_default",
    by_agent: [{ source, fix_commits: fixes, likely_fix_commits: fixes, lines_fixed: fixes, rework_commits: 0, lines_reworked: 0, revert_commits: 0, lines_reverted: 0 }],
  });
  const worked = (id: string, version: string | undefined, path: string, outcome: unknown): Upload => {
    const body = upload("opencode", id, version, 0);
    Object.assign(body.session!, { repo: { root: "~/src/web", remote: "github.com/acme/web" }, files: [{ path, writes: 1, lines_added: 3 }] });
    return { ...body, outcomes: [outcome] } as Upload;
  };
  await put(tokens.ann, worked("o-one", "1.0.0", "src/one.ts", later("cursor", 1)));
  await put(tokens.bob, worked("o-two", "2.0.0", "src/two.ts", later("codex", 2)));
  await put(tokens.bob, worked("o-none", undefined, "src/none.ts", later("grok", 4)));

  const files = async (token: string, filters: string) =>
    ((await get(token, `/files?tool=opencode&${filters}`)).body.files as any[]).map((f) => f.path).sort();
  assert.deepEqual(await files(tokens.admin, "agent_version_is=1.0.0"), ["src/one.ts"]);
  assert.deepEqual(await files(tokens.admin, "agent_version_is=2.0.0"), ["src/two.ts"]);
  assert.deepEqual(await files(tokens.admin, "agent_version_is=(unknown)"), ["src/none.ts"]);
  assert.deepEqual(await files(tokens.admin, "agent_version_is=3.0.0"), []);
  assert.deepEqual(await files(tokens.ann, "agent_version_is=2.0.0"), []);
  assert.deepEqual(await files(tokens.admin, "since=2026-11-01"), ["src/none.ts", "src/one.ts", "src/two.ts"]);

  // each version's group has what was done to its own sessions, and the total all of it
  const summary = (await get(tokens.admin, "/summary?by=agent_version&tool=opencode&since=2026-11-01")).body;
  const fixedBy = (totals: any) => totals.outcomes_7d.by_agent.map((b: any) => [b.source, b.fix_commits]);
  const group = (key: string) => summary.groups.find((g: any) => g.key === key);
  assert.deepEqual(fixedBy(group("opencode 1.0.0")), [["cursor", 1]]);
  assert.deepEqual(fixedBy(group("opencode 2.0.0")), [["codex", 2]]);
  assert.deepEqual(fixedBy(group("opencode (unknown)")), [["grok", 4]]);
  assert.deepEqual(fixedBy(summary.total), [["codex", 2], ["cursor", 1], ["grok", 4]]);
  const one = (await get(tokens.admin, "/summary?by=tool&agent_version_is=2.0.0")).body;
  assert.deepEqual([fixedBy(one.total), fixedBy(one.groups[0])], [[["codex", 2]], [["codex", 2]]]);
});
