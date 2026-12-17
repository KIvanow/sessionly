import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { LOW_N, MIN_N, type Compare, type CompareGroup, type Upload } from "@sessionly/schema";
import { createApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { newOrg, testDb, tokenFor } from "./helpers.ts";

let db: Db;
let app: ReturnType<typeof createApp>;

const DAY = 86_400_000;

/** One session as a test needs it: what it is not given is of no account. */
interface Made {
  id: string;
  input?: number;
  calls?: NonNullable<Upload["session"]>["tool_calls"];
  tool?: string;
  /** Days ago it ended: 40 unless said. */
  ended?: number;
  /** USD, or null for no cost figure. */
  cost?: number | null;
  source?: string;
  unpriced?: number;
  covered?: number;
  lines?: number;
  /** Added and surviving at 7 days. */
  kept?: [number, number];
  /** Files measured and rewritten, and lines added and surviving, as last measured. */
  rw?: [number, number, number, number];
  model?: string;
  version?: string;
  /** Its repository; null for none. */
  repo?: string | null;
  cloud?: boolean;
  /** Says no end. */
  open?: boolean;
}

function upload(m: Made): Upload {
  const ended = Date.now() - (m.ended ?? 40) * DAY;
  const endedAt = new Date(ended).toISOString();
  return {
    schema_version: 1,
    session: {
      schema_version: 1,
      source: m.tool ?? "claude-code",
      collector_version: "0.14.0",
      starting_context: m.input == null ? undefined : { input_tokens: m.input, cache_read_tokens: 0, basis: "first_request" },
      tool_calls: m.calls,
      machine_id: "m1",
      captured_by: "hooks",
      content: "metadata",
      session_id: m.id,
      started_at: new Date(ended - 30 * 60_000).toISOString(),
      ...(m.open ? {} : { ended_at: endedAt }),
      ...(m.cost === null
        ? {}
        : {
            cost: {
              total_usd: m.cost ?? 1,
              source: m.source ?? "recorded",
              unpriced_requests: m.unpriced ?? 0,
              ...(m.covered === undefined ? {} : { prompts_covered: m.covered }),
            },
          }),
      counts: { lines_added: m.lines ?? 0 },
      models: m.model ? [m.model] : [],
      // In a repository of its own where none is named: a session in none counts no lines kept or rewritten.
      repo: m.repo === null ? null : m.repo ? { root: `~/src/${m.repo}`, remote: `github.com/acme/${m.repo}` } : { root: "~/src/compared", remote: null },
      ...(m.cloud ? { runtime: { kind: "cloud", id: `cse_${m.id}` } } : {}),
      ...(m.version ? { agent_version: m.version } : {}),
    },
    rewrite: m.rw
      ? { measured_at: endedAt, files_measured: m.rw[0], files_rewritten: m.rw[1], lines_added: m.rw[2], lines_surviving: m.rw[3] }
      : null,
    ...(m.kept
      ? {
          checkpoints: [
            {
              checkpoint: "7d",
              added: m.kept[0],
              surviving: m.kept[1],
              measured_at: new Date(ended + 8 * DAY).toISOString(),
              age_seconds: 8 * 86_400,
              ended_at: endedAt,
            },
          ],
        }
      : {}),
  } as Upload;
}

async function put(token: string, m: Made): Promise<void> {
  const body = upload(m);
  const s = body.session!;
  const response = await app.request(`/api/v1/sessions/${s.machine_id}/${s.source}/${s.session_id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, await response.text());
}

async function get(token: string, path: string): Promise<{ status: number; body: any }> {
  const response = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json() };
}

async function compared(token: string, query = ""): Promise<Compare> {
  const answer = await get(token, `/compare${query}`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body as Compare;
}

const group = (c: Compare, key: string): CompareGroup => {
  const found = c.groups.find((g) => g.key === key);
  assert.ok(found, `no group ${key} in ${c.groups.map((g) => g.key).join(", ")}`);
  return found;
};

/** An organisation of its own for a test, with an admin and two members. */
async function org(id: string) {
  await newOrg(db, id);
  return {
    admin: await tokenFor(db, { email: `boss@${id}.example`, role: "admin" }, id),
    ann: await tokenFor(db, { email: `ann@${id}.example`, role: "member" }, id),
    bob: await tokenFor(db, { email: `bob@${id}.example`, role: "member" }, id),
  };
}

const many = (n: number, made: (i: number) => Made): Made[] => Array.from({ length: n }, (_, i) => made(i));

before(async () => {
  db = await testDb();
  app = createApp(db);
});
after(() => db.close());

test("a group for each agent, or agent and model, or agent and version, the most sessions first and never by a figure", async () => {
  const t = await org("shape");
  for (const m of [
    { id: "c1", model: "claude-opus-5", version: "2.1.300" },
    { id: "c2", model: "claude-opus-5", version: "2.1.300" },
    { id: "c3", model: "claude-sonnet-5", version: "2.1.302" },
    { id: "u1", tool: "cursor" },
    { id: "u2", tool: "cursor" },
    { id: "u3", tool: "cursor", version: "1.7.0" },
    // the most spent, and still last: it has the fewest sessions
    { id: "x1", tool: "codex", cost: 500, model: "gpt-5" },
    { id: "x2", tool: "codex", cost: 500, model: "gpt-5" },
  ]) {
    await put(t.ann, m);
  }
  const byTool = await compared(t.admin);
  assert.equal(byTool.by, "tool");
  assert.equal(byTool.age, "7d");
  assert.deepEqual(byTool.thresholds, { min_n: MIN_N, low_n: LOW_N });
  // a tie in sessions goes by key
  assert.deepEqual(byTool.groups.map((g) => [g.key, g.tool, g.model, g.version, g.sessions.sessions]), [
    ["claude-code", "claude-code", null, null, 3],
    ["cursor", "cursor", null, null, 3],
    ["codex", "codex", null, null, 2],
  ]);
  assert.ok(byTool.groups.every((g) => g.pulls === null));
  assert.deepEqual(byTool.cohort.tools_present, ["claude-code", "codex", "cursor"]);
  assert.equal(byTool.cohort.sessions, 8);
  assert.deepEqual(byTool.notes, []);

  const byModel = await compared(t.admin, "?by=tool_model");
  assert.deepEqual(byModel.groups.map((g) => [g.key, g.model, g.sessions.sessions]), [
    ["cursor (unknown)", null, 3],
    ["claude-code claude-opus-5", "claude-opus-5", 2],
    ["codex gpt-5", "gpt-5", 2],
    ["claude-code claude-sonnet-5", "claude-sonnet-5", 1],
  ]);
  const byVersion = await compared(t.admin, "?by=tool_version");
  assert.deepEqual(byVersion.groups.map((g) => [g.key, g.version, g.sessions.sessions]), [
    ["claude-code 2.1.300", "2.1.300", 2],
    ["codex (unknown)", null, 2],
    ["cursor (unknown)", null, 2],
    ["claude-code 2.1.302", "2.1.302", 1],
    ["cursor 1.7.0", "1.7.0", 1],
  ]);
  // one agent's versions alone: nothing of another is beside them
  const one = await compared(t.admin, "?by=tool_version&tool=claude-code&agent_version_is=2.1.302");
  assert.deepEqual(one.groups.map((g) => g.key), ["claude-code 2.1.302"]);
  assert.deepEqual(one.notes, [{ code: "single_agent" }]);
});

test("lines kept at an age are pooled over the lines, and the median is of each session's share", async () => {
  const t = await org("kept");
  // shares 0, 0.1, …, 0.8 of 10 lines, and 0.9 of 100: a large session pulls the pooled share up
  for (const m of many(10, (i) => ({ id: `k${i}`, kept: (i < 9 ? [10, i] : [100, 90]) as [number, number] }))) await put(t.ann, m);
  // measured with no lines: in neither the share nor its n
  await put(t.ann, { id: "k-none", kept: [0, 0] });
  // not measured at 7 days
  await put(t.ann, { id: "k-young" });
  const kept = group(await compared(t.admin), "claude-code").sessions.kept;
  assert.equal(kept.n, 10);
  assert.equal(kept.status, "low");
  assert.ok(Math.abs(kept.value! - 126 / 190) < 1e-9, String(kept.value));
  assert.ok(Math.abs(kept.median! - 0.45) < 1e-9);
  assert.ok(Math.abs(kept.p25! - 0.225) < 1e-9);
  assert.ok(Math.abs(kept.p75! - 0.675) < 1e-9);
  // at another age none was measured
  const at30 = group(await compared(t.admin, "?age=30d"), "claude-code").sessions.kept;
  assert.deepEqual(at30, { n: 0, value: null, median: null, p25: null, p75: null, status: "insufficient" });
});

test("cost per kept line is of the same sessions' cost and kept lines, and leaves out a cost of part of a session", async () => {
  const t = await org("ckl");
  // eligible: $1 each and 10 lines kept, two of them none
  for (const m of many(10, (i) => ({ id: `e${i}`, cost: 1, kept: [10, i < 2 ? 0 : 10] as [number, number] }))) await put(t.ann, m);
  // a cost and no lines measured at the age, and lines and no cost: neither counts nor is excluded
  await put(t.ann, { id: "no-kept", cost: 50 });
  await put(t.ann, { id: "no-cost", cost: null, kept: [10, 10] });
  // a cost of part of the session: Cursor's before its hooks, and requests on a model without a price
  await put(t.ann, { id: "covered", cost: 0.01, source: "estimated", covered: 3, kept: [10, 10] });
  await put(t.ann, { id: "unpriced", cost: 0.01, source: "partial_estimate", unpriced: 2, kept: [10, 10] });
  // spent and kept nothing at all
  for (const m of many(10, (i) => ({ id: `z${i}`, tool: "codex", cost: 2, source: "estimated", kept: [10, 0] as [number, number] }))) await put(t.ann, m);

  const c = await compared(t.admin);
  const ckl = group(c, "claude-code").sessions.cost_per_kept_line;
  assert.equal(ckl.n, 10);
  assert.equal(ckl.value, 10 / 80);
  // the median is of those that kept any, and only 8 did: too few for one
  assert.deepEqual([ckl.median, ckl.p25, ckl.p75, ckl.status], [null, null, null, "low"]);
  assert.equal(ckl.zero_kept, 2);
  assert.equal(ckl.excluded_floor, 2);
  const none = group(c, "codex").sessions.cost_per_kept_line;
  assert.deepEqual([none.n, none.value, none.median, none.zero_kept, none.status], [10, null, null, 10, "low"]);
  assert.deepEqual(c.notes, [{ code: "cost_floor", tool: "claude-code", sessions: 2 }]);

  const side = group(c, "claude-code").sessions;
  assert.equal(side.sessions, 14);
  assert.ok(Math.abs(side.spend_usd - 60.02) < 1e-9);
  assert.equal(side.sessions_without_cost, 1);
  assert.deepEqual(side.cost_basis, { recorded: 11, estimated: 2, none: 1 });
  assert.deepEqual(group(c, "codex").sessions.cost_basis, { recorded: 0, estimated: 10, none: 0 });
  assert.equal(side.cost_per_session.n, 13);
  assert.ok(Math.abs(side.cost_per_session.value! - 60.02 / 13) < 1e-9);
  assert.equal(side.cost_per_session.median, 1);
});

test("the median of cost per kept line is of the sessions that kept a line, and only of enough of them", async () => {
  const t = await org("ckl-median");
  // $1 and 10 lines kept for ten, $3 and nothing kept for five
  for (const m of many(10, (i) => ({ id: `k${i}`, cost: 1, kept: [10, 10] as [number, number] }))) await put(t.ann, m);
  for (const m of many(5, (i) => ({ id: `z${i}`, cost: 3, kept: [10, 0] as [number, number] }))) await put(t.ann, m);
  const ckl = group(await compared(t.admin), "claude-code").sessions.cost_per_kept_line;
  assert.deepEqual([ckl.n, ckl.zero_kept, ckl.status], [15, 5, "low"]);
  assert.equal(ckl.value, 25 / 100);
  assert.deepEqual([ckl.median, ckl.p25, ckl.p75], [0.1, 0.1, 0.1]);
  // one fewer that kept a line, and there is no median, while the figure stays
  await put(t.ann, { id: "k9", cost: 1, kept: [10, 0] });
  const fewer = group(await compared(t.admin), "claude-code").sessions.cost_per_kept_line;
  assert.deepEqual([fewer.n, fewer.zero_kept, fewer.median, fewer.p25, fewer.p75], [15, 6, null, null, null]);
  assert.equal(fewer.value, 25 / 90);
});

test("below the least a figure is given it is null, and above it marked low until it is enough", async () => {
  const t = await org("min-n");
  for (const m of many(MIN_N - 1, (i) => ({ id: `g${i}`, tool: "grok", lines: 5 }))) await put(t.ann, m);
  for (const m of many(MIN_N, (i) => ({ id: `x${i}`, tool: "codex", lines: 5 }))) await put(t.ann, m);
  for (const m of many(LOW_N, (i) => ({ id: `c${i}`, lines: 5 }))) await put(t.ann, m);
  const c = await compared(t.admin);
  const size = (key: string) => group(c, key).sessions.task_size_lines;
  assert.deepEqual(size("grok"), { n: MIN_N - 1, value: null, median: null, p25: null, p75: null, status: "insufficient" });
  assert.deepEqual(size("codex"), { n: MIN_N, value: 5, median: 5, p25: 5, p75: 5, status: "low" });
  assert.deepEqual(size("claude-code"), { n: LOW_N, value: 5, median: 5, p25: 5, p75: 5, status: "ok" });
  // the counts themselves are always there
  assert.equal(group(c, "grok").sessions.sessions, MIN_N - 1);
});

test("the rewrite rate is of sessions that ended a week ago or more", async () => {
  const t = await org("settled");
  for (const m of many(10, (i) => ({ id: `old${i}`, ended: 10, rw: [2, 1, 10, 6] as [number, number, number, number] }))) await put(t.ann, m);
  for (const m of many(5, (i) => ({ id: `new${i}`, ended: 2, rw: [2, 2, 10, 0] as [number, number, number, number] }))) await put(t.ann, m);
  const side = group(await compared(t.admin), "claude-code").sessions;
  assert.deepEqual([side.rewrite_rate.n, side.rewrite_rate.value, side.rewrite_rate.median], [10, 0.5, 0.5]);
  // as last measured, ages differ: every session with lines is in it
  assert.equal(side.kept_now.n, 15);
  assert.equal(side.kept_now.value, 60 / 150);
});

test("a session is settled by when it was last going, not by a clock that cannot be right", async () => {
  const t = await org("settled-clock");
  for (const m of many(10, (i) => ({ id: `old${i}`, ended: 10, rw: [2, 1, 10, 6] as [number, number, number, number] }))) await put(t.ann, m);
  // a clock that lost its time: it says 1970, and came today
  await put(t.ann, { id: "1970", ended: 20_000, rw: [2, 2, 10, 0] });
  // a clock ahead: it says it ends next month, and came today
  await put(t.ann, { id: "ahead", ended: -30, rw: [2, 2, 10, 0] });
  // no end, and a start long ago: it was last going as it started
  await put(t.ann, { id: "open", ended: 40, open: true, rw: [2, 1, 10, 6] });
  const rate = group(await compared(t.admin), "claude-code").sessions.rewrite_rate;
  assert.deepEqual([rate.n, rate.value], [11, 0.5]);
  // the clock ahead, of a session that came a month ago and was not heard of since: no later than then
  await db.query(
    `UPDATE sessions SET first_received_at = now() - interval '30 days', updated_at = now() - interval '30 days' WHERE session_id = 'ahead'`,
  );
  assert.equal(group(await compared(t.admin), "claude-code").sessions.rewrite_rate.n, 12);
});

test("the filters narrow the sessions compared, task size from its least to below its most", async () => {
  const t = await org("filters");
  await put(t.ann, { id: "a10", lines: 10, repo: "web" });
  await put(t.ann, { id: "a20", lines: 20, repo: "api", cloud: true });
  await put(t.bob, { id: "b30", tool: "codex", lines: 30, repo: "web", ended: 100 });
  const sessions = async (query: string) => (await compared(t.admin, query)).cohort.sessions;
  assert.equal(await sessions(""), 3);
  assert.equal(await sessions("?repo_is=github.com/acme/web"), 2);
  assert.equal(await sessions("?repo=api"), 1);
  assert.equal(await sessions("?user_is=bob@filters.example"), 1);
  assert.equal(await sessions("?user_is=bob"), 0);
  assert.equal(await sessions("?runtime=cloud"), 1);
  assert.equal(await sessions("?runtime=local"), 2);
  assert.equal(await sessions(`?since=${new Date(Date.now() - 50 * DAY).toISOString()}`), 2);
  assert.equal(await sessions(`?until=${new Date(Date.now() - 50 * DAY).toISOString()}`), 1);
  assert.equal(await sessions("?lines_min=20"), 2);
  assert.equal(await sessions("?lines_max=20"), 1);
  assert.equal(await sessions("?lines_min=10&lines_max=30"), 2);
  assert.equal(await sessions("?tools=codex"), 1);
  assert.equal(await sessions("?tools=codex,claude-code"), 3);
  // the agents there are stay, whichever are chosen
  assert.deepEqual((await compared(t.admin, "?tools=codex")).cohort.tools_present, ["claude-code", "codex"]);
  // the summary and the list take the size filter too
  assert.equal((await get(t.admin, "/summary?by=tool&lines_min=20")).body.total.sessions, 2);
  assert.equal((await get(t.admin, "/sessions?lines_max=20")).body.total, 1);
});

test("the controls keep the sessions of people and repositories with two or more of the agents", async () => {
  const t = await org("controls");
  await put(t.ann, { id: "a-c", repo: "web" });
  await put(t.ann, { id: "a-x", tool: "codex", repo: "api" });
  await put(t.bob, { id: "b-c", repo: "web" });
  await put(t.bob, { id: "b-u", tool: "cursor", repo: "web" });
  await put(t.bob, { id: "b-c2", repo: "solo" });
  const keys = (c: Compare) => c.groups.map((g) => `${g.key}:${g.sessions.sessions}`);

  const people = await compared(t.admin, "?common_users=true&tools=claude-code,codex");
  // bob has no codex: only ann's are kept
  assert.deepEqual(keys(people), ["claude-code:1", "codex:1"]);
  assert.deepEqual([people.cohort.sessions, people.cohort.sessions_before_controls], [2, 4]);

  const repos = await compared(t.admin, "?common_repos=true");
  // web has three agents' sessions; api and solo one's
  assert.deepEqual(keys(repos), ["claude-code:2", "cursor:1"]);
  assert.deepEqual([repos.cohort.sessions, repos.cohort.sessions_before_controls], [3, 5]);

  // one agent chosen: nobody has two of it
  assert.equal((await compared(t.admin, "?common_users=true&tools=claude-code")).cohort.sessions, 0);
  assert.equal((await compared(t.admin, "?common_users=false")).cohort.sessions, 5);
});

test("the size tertiles are of the sessions that added lines, before the size filter", async () => {
  const t = await org("tertiles");
  for (const lines of [10, 20, 30]) await put(t.ann, { id: `l${lines}`, lines });
  // a question, a look around: no task of a size, and no third of them
  for (const m of many(6, (i) => ({ id: `none${i}`, lines: 0 }))) await put(t.ann, m);
  await put(t.ann, { id: "x", tool: "codex", lines: 1000 });
  const all = await compared(t.admin, "?tools=claude-code");
  const [t1, t2] = all.cohort.lines_added_tertiles!;
  assert.ok(Math.abs(t1 - 50 / 3) < 1e-9 && Math.abs(t2 - 70 / 3) < 1e-9, `${t1} ${t2}`);
  // and how many are in each, cut at whole lines (17 and 24): 10, 20 and 30
  assert.deepEqual(all.cohort.lines_added_sizes, [1, 1, 1]);
  assert.deepEqual((await compared(t.admin, "?tools=claude-code&lines_min=25")).cohort.lines_added_sizes, [1, 1, 1]);
  assert.equal((await compared(t.admin, "?tools=grok")).cohort.lines_added_sizes, null);
  assert.deepEqual((await compared(t.admin, "?tools=claude-code&lines_min=25")).cohort.lines_added_tertiles, all.cohort.lines_added_tertiles);
  assert.equal((await compared(t.admin, "?tools=claude-code&lines_min=25")).cohort.sessions, 1);
  assert.equal((await compared(t.admin, "?tools=grok")).cohort.lines_added_tertiles, null);

  // Many that added exactly as many lines are all on one side of a cut, and a third holds none.
  const same = await org("tertiles-same");
  for (const [i, lines] of [1, 1, 1, 5, 5, 5].entries()) await put(same.ann, { id: `s${i}`, lines });
  const cohort = (await compared(same.admin, "?tools=claude-code")).cohort;
  assert.deepEqual([cohort.lines_added_tertiles, cohort.lines_added_sizes], [[1, 5], [3, 0, 3]]);

  // And after the controls, as choosing the size would apply them: to the sessions of that size alone.
  const both = await org("tertiles-controls");
  // ann used both agents on small tasks and one on large; bob one agent only
  await put(both.ann, { id: "a1", lines: 1 });
  await put(both.ann, { id: "a2", tool: "codex", lines: 1 });
  await put(both.ann, { id: "a3", lines: 50 });
  await put(both.bob, { id: "b1", lines: 50 });
  await put(both.bob, { id: "b2", lines: 20 });
  await put(both.bob, { id: "b3", lines: 20 });
  const free = (await compared(both.admin, "")).cohort;
  // cut at 14 and 30 lines
  assert.deepEqual(free.lines_added_sizes, [2, 2, 2]);
  const held = (await compared(both.admin, "?common_users=true")).cohort;
  assert.deepEqual([held.lines_added_tertiles, held.lines_added_sizes], [free.lines_added_tertiles, [2, 0, 0]]);
  // what the count says is what choosing the size gives
  assert.equal((await compared(both.admin, "?common_users=true&lines_min=1&lines_max=14")).cohort.sessions, 2);
  assert.equal((await compared(both.admin, "?common_users=true&lines_min=30")).cohort.sessions, 0);

  // The same of repositories: one with no repository is in none, and both controls hold together.
  const repos = await org("tertiles-repos");
  // "web" has both agents on small tasks and one on large; "api" both on large, of two people; two are in none, and so count no lines
  await put(repos.ann, { id: "w1", repo: "web", lines: 1 });
  await put(repos.ann, { id: "w2", repo: "web", tool: "codex", lines: 1 });
  await put(repos.ann, { id: "w3", repo: "web", lines: 50 });
  await put(repos.ann, { id: "p1", repo: "api", lines: 50 });
  await put(repos.bob, { id: "p2", repo: "api", tool: "codex", lines: 50 });
  await put(repos.bob, { id: "n1", tool: "codex", repo: null, lines: 1 });
  await put(repos.bob, { id: "n2", repo: null, lines: 1 });
  const shared = (await compared(repos.admin, "?common_repos=true")).cohort;
  // cut at 2 and 50 lines: no medium
  assert.deepEqual(shared.lines_added_sizes, [2, 0, 2]);
  assert.equal((await compared(repos.admin, "?common_repos=true&lines_min=1&lines_max=2")).cohort.sessions, 2);
  assert.equal((await compared(repos.admin, "?common_repos=true&lines_min=50")).cohort.sessions, 2);
  // with people too: bob's in no repository are in none, and nobody used both agents on large tasks
  assert.deepEqual((await compared(repos.admin, "?common_repos=true&common_users=true")).cohort.lines_added_sizes, [2, 0, 0]);
  assert.equal((await compared(repos.admin, "?common_repos=true&common_users=true&lines_min=50")).cohort.sessions, 0);
});

test("a member compares their own sessions, an admin and a viewer the organisation's, and nobody another's", async () => {
  const t = await org("roles");
  const viewer = await tokenFor(db, { email: "guest@roles.example", role: "viewer" }, "roles");
  const ci = await tokenFor(db, { email: "ci@roles.example", role: "ci" }, "roles");
  const env = await tokenFor(db, { email: "env@roles.example", role: "env" }, "roles");
  await put(t.ann, { id: "ann-1" });
  await put(t.bob, { id: "bob-1", tool: "codex" });
  await put(t.bob, { id: "bob-2", tool: "codex" });
  const other = await org("roles-elsewhere");
  await put(other.ann, { id: "theirs", tool: "grok" });

  const admin = await compared(t.admin);
  assert.deepEqual(admin.groups.map((g) => [g.key, g.sessions.sessions]), [["codex", 2], ["claude-code", 1]]);
  assert.deepEqual((await compared(viewer)).groups, admin.groups);
  const ann = await compared(t.ann);
  assert.deepEqual(ann.groups.map((g) => [g.key, g.sessions.sessions, g.sessions.people]), [["claude-code", 1, 1]]);
  assert.deepEqual(ann.cohort.tools_present, ["claude-code"]);
  // a member's filters cannot reach past their own
  assert.equal((await compared(t.ann, "?user_is=bob@roles.example")).cohort.sessions, 0);
  // no organisation can be asked for
  assert.ok(!(await compared(t.admin, "?org=roles-elsewhere")).groups.some((g) => g.tool === "grok"));
  assert.equal((await get(ci, "/compare")).status, 403);
  assert.equal((await get(env, "/compare")).status, 403);
});

test("what cannot be compared is refused, and nothing asked for is put in the query", async () => {
  const t = await org("refused");
  await put(t.ann, { id: "s1", kept: [10, 5] });
  for (const query of [
    "by=user",
    "by=agent_version",
    "age=2d",
    "age=7d'}",
    "age=7d,added}'",
    "lines_min=-1",
    "lines_min=1.5",
    "lines_max=1e3",
    "lines_min=5&lines_max=4",
    "common_users=1",
    "common_repos=yes",
    "tools=Claude Code",
    "tools=claude-code,'x'",
    "runtime=moon",
  ]) {
    const answer = await get(t.admin, `/compare?${query}`);
    assert.equal(answer.status, 400, `${query}: ${JSON.stringify(answer.body)}`);
  }
  assert.match((await get(t.admin, "/compare?by=user")).body.error, /by must be tool, tool_model or tool_version/);
  assert.match((await get(t.admin, "/compare?age=7d'}")).body.error, /age must be 1d, 7d or 30d/);
  // a range that ends where it starts holds nothing, and is no mistake
  assert.equal((await compared(t.admin, "?lines_min=5&lines_max=5")).cohort.sessions, 0);
  assert.equal((await get(t.admin, "/summary?by=tool&lines_min=5&lines_max=4")).status, 400);
  // the data is as it was
  assert.equal(group(await compared(t.admin), "claude-code").sessions.sessions, 1);
});

test("first request quartiles use known sessions only and have no pooled value", async () => {
  const t = await org("context");
  for (let i = 1; i <= 10; i++) await put(t.ann, { id: String(i), input: i * 100 });
  await put(t.ann, { id: "missing" });
  for (let i = 1; i <= 10; i++) await put(t.ann, { id: `cursor-${i}`, tool: "cursor", input: 1234 });
  const result = await compared(t.admin);
  assert.deepEqual(group(result, "claude-code").sessions.starting_context,
    { n: 10, value: null, p25: 325, median: 550, p75: 775, status: "low" });
  assert.deepEqual(group(result, "cursor").sessions.starting_context,
    { n: 0, value: null, p25: null, median: null, p75: null, status: "insufficient" });
});

test("MCP counts calls once and limits sessions and people by role", async () => {
  const t = await org("mcp");
  const tool = "mcp__my_server__get__one";
  await put(t.ann, { id: "one", calls: [
    { tool, status: "failed", duration_ms: 20, agent_id: "child" },
    { tool, status: "denied" }, { tool, status: "interrupted" },
    { tool: "mcp__my_server__move", status: "ok", duration_ms: 10 },
    { tool: "MCP:move" }, { tool: "GetDynamicTools" },
  ] });
  await put(t.bob, { id: "two", tool: "codex", calls: [{ tool, status: "rejected" }] });
  const list = await get(t.admin, "/mcp");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.pending_sessions, 0);
  assert.equal(list.body.servers.length, 1);
  const [s] = list.body.servers;
  assert.deepEqual(s, { server: "my_server", calls: 5, sessions: 2, people: 2, failed: 1, not_run: 3, tools: 2,
    duration_ms: 30, last_used: s.last_used, by_agent: [
      { source: "claude-code", calls: 4, sessions: 1 }, { source: "codex", calls: 1, sessions: 1 },
    ] });
  const [own] = (await get(t.ann, "/mcp")).body.servers;
  assert.equal(own.people, null);
  assert.equal(own.calls, 4);
  assert.equal((await get(t.admin, "/mcp?tool=codex")).body.servers[0].duration_ms, null);
  const detail = await get(t.ann, "/mcp/my_server");
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.deepEqual(detail.body.map((r: any) => [r.tool, r.calls]), [["get__one", 3], ["move", 1]]);
  // Not read after an upgrade yet: in no row, and said to be pending to those who may see it.
  await db.query(`UPDATE sessions SET mcp = NULL WHERE org_id = 'mcp' AND session_id = 'two'`);
  const unread = (await get(t.admin, "/mcp")).body;
  assert.deepEqual([unread.pending_sessions, unread.servers[0].sessions], [1, 1]);
  assert.equal((await get(t.ann, "/mcp")).body.pending_sessions, 0);
  assert.deepEqual((await compared(t.admin)).notes, [{ code: "context_pending", sessions: 1 }]);
  await put(t.ann, { id: "one" });
  assert.deepEqual((await get(t.ann, "/mcp")).body, { servers: [], pending_sessions: 0 });
});

test("dot-only servers support tool details through a scoped query", async () => {
  const t = await org("mcp-dots");
  for (const server of [".", ".."]) {
    await put(t.ann, { id: `s${server.length}`, calls: [{ tool: `mcp__${server}__move` }] });
    const path = `/mcp?server=${server}`;
    const detail = await get(t.ann, path);
    assert.equal(detail.status, 200);
    assert.equal(detail.body[0].tool, "move");
    assert.equal(detail.body[0].calls, 1);
    assert.deepEqual((await get(t.bob, path)).body, []);
    assert.deepEqual((await get(t.ann, path + "&tool=codex")).body, []);
  }
});
