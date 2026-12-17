import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Hono } from "hono";
import { createApp, type Env } from "../src/app.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countHashedLines, migrationAt, openDb, type Db } from "../src/db.ts";
import { DEFAULT_ORG } from "../src/auth.ts";
import { newOrg, testDb, testDbUrl, tokenFor } from "./helpers.ts";
import { attribute, breakdown, charge, chargeAgain, CHARGED_AS, CURRENT_ACTION, MAX_ROUND_AUTHORS, MAX_ROUND_NAMES, MAX_ROUNDS, type Claim, historyChange, holdPullSessions, MATCH_AT_ONCE, olderAction, type PullAt, splitReviews, unsplitPulls, UNCHARGED, UNKNOWN_REPORTER, UNWEIGHED, weigh, weighKept, weighKeptSome, writers, type SessionAt } from "../src/pulls.ts";
import { unionLines } from "../src/contributed.ts";

// Hashes are 16 hex digits; these stand for lines.
const h = (n: number) => n.toString(16).padStart(16, "0");
const file = (path: string, ...lines: number[]) => ({ path, hashes: lines.map(h) });
const claim = (tool: string, model: string | null, path: string, started: number, ...lines: number[]): Claim => ({
  tool,
  model,
  path,
  hashes: lines.map(h),
  started,
});

test("the Action version the server names is the one the Action ships", () => {
  const action = JSON.parse(readFileSync(new URL("../../../action/package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(CURRENT_ACTION, action.version);
});

test("the server takes as many rounds, and names in one, as the Action sends", async () => {
  const action: { MAX_ROUNDS: number; MAX_ROUND_AUTHORS: number; MAX_ROUND_NAMES: number } = await import(new URL("../../../action/src/report.mjs", import.meta.url).href);
  assert.deepEqual([MAX_ROUNDS, MAX_ROUND_AUTHORS, MAX_ROUND_NAMES], [action.MAX_ROUNDS, action.MAX_ROUND_AUTHORS, action.MAX_ROUND_NAMES]);
});

test("an Action is old when it named no version, or an earlier one, number by number", () => {
  assert.equal(olderAction(null, "0.2.0"), true);
  assert.equal(olderAction("0.1.0", "0.2.0"), true);
  assert.equal(olderAction("0.9.0", "0.10.0"), true);
  assert.equal(olderAction("0.2.0", "0.2.1"), true);
  assert.equal(olderAction("0.2.0", "0.2.0"), false);
  assert.equal(olderAction("0.10.0", "0.9.0"), false);
  assert.equal(olderAction("0.2.1", "0.2.0"), false);
  assert.equal(olderAction("1.0.0", "0.9.9"), false);
  // Same numbers: a pre-release is older than the release. A higher version's is not.
  assert.equal(olderAction("0.2.0-rc.1", "0.2.0"), true);
  assert.equal(olderAction("0.2.0", "0.2.0-rc.1"), false);
  assert.equal(olderAction("0.2.0-rc.1", "0.2.0-rc.2"), false);
  assert.equal(olderAction("0.3.0-rc.1", "0.2.0"), false);
  assert.equal(olderAction("0.1.0-rc.1", "0.2.0"), true);
  // Not a version this comparison can read: treated as one that did not say.
  assert.equal(olderAction("0.2", "0.2.0"), true);
  assert.equal(olderAction("v0.2.0", "0.2.0"), true);
  assert.equal(olderAction("0.2.0", ""), false);
  // Nine digits is a version. Ten is not, so it counts as one that did not say.
  assert.equal(olderAction("999999999.0.0", "0.2.0"), false);
  assert.equal(olderAction("1000000000.0.0", "0.2.0"), true);
});

test("lines are put down to the agent that added them to that file", () => {
  const claims = [
    claim("claude-code", "opus", "src/a.ts", 1, 1, 2, 3),
    // a session in a worktree reports a longer path
    claim("cursor", null, "~/work/repo-wt/src/a.ts", 2, 4),
    // also a worktree kept inside the repository
    claim("claude-code", "opus", ".claude/worktrees/agent-1f/src/a.ts", 1, 51),
    claim("claude-code", "opus", ".claude/worktrees/agent-1f/deep/src/a.ts", 1, 52),
    // the same line in another file is somebody else's, also in a folder
    // of the repository whose path merely ends the same
    claim("grok", "grok-4", "src/b.ts", 3, 9),
    claim("grok", "grok-4", "other/src/c.ts", 3, 7),
  ];
  const pr = [file("src/a.ts", 1, 2, 4, 9, 50, 51, 52), file("src/c.ts", 7), file("lib/b.ts", 9)];
  const a = attribute(pr, pr, claims);
  assert.deepEqual(a.first, { lines: 9, agent_lines: 4 });
  assert.deepEqual(a.now, {
    lines: 9,
    agent_lines: 4,
    by: [
      { tool: "claude-code", model: "opus", lines: 3 },
      { tool: "cursor", model: null, lines: 1 },
    ],
  });
  assert.deepEqual(a.by, [
    { tool: "claude-code", model: "opus", lines: 3, surviving: 3 },
    { tool: "cursor", model: null, lines: 1, surviving: 1 },
  ]);
});

test("a line counts once per time it was added, for the latest session that added it", () => {
  const claims = [
    claim("claude-code", "opus", "a.ts", 1, 1, 1),
    claim("grok", "grok-4", "a.ts", 5, 1),
  ];
  // three copies in the pull request, and a fourth nobody claims
  const a = attribute([file("a.ts", 1, 1, 1, 1)], [file("a.ts", 1, 1, 1, 1)], claims);
  assert.equal(a.now.agent_lines, 3);
  assert.deepEqual(a.now.by, [
    { tool: "claude-code", model: "opus", lines: 2 },
    { tool: "grok", model: "grok-4", lines: 1 },
  ]);
  // with one copy, the session that started last has it
  assert.deepEqual(attribute([file("a.ts", 1)], [file("a.ts", 1)], claims).now.by, [
    { tool: "grok", model: "grok-4", lines: 1 },
  ]);
});

test("a common line goes only to a session that wrote other lines of the pull request", () => {
  const from = (id: string, c: Claim): Claim => ({ ...c, session: { machine_id: "m1", source: c.tool, session_id: id } });
  // line 1 is in three sessions' work on the file: a common one
  const old = [
    from("s1", claim("claude-code", "opus-4-8", "a.css", 1, 1)),
    from("s2", claim("grok", "grok-4", "a.css", 2, 1, 5)),
    from("s3", claim("cursor", null, "a.css", 3, 1)),
  ];
  const pr = [file("a.css", 1, 2, 3)];
  // the session that wrote it has not been uploaded: none of the older ones is taken to have
  assert.deepEqual(attribute(pr, pr, old).now, { lines: 3, agent_lines: 0, by: [] });
  // one that wrote the pull request's other lines has it, though another started later
  const now = [from("s0", claim("claude-code", "opus-5-5", "a.css", 0, 1, 2, 3)), ...old];
  assert.deepEqual(attribute(pr, pr, now).now.by, [{ tool: "claude-code", model: "opus-5-5", lines: 3 }]);
  // and of those that did, the latest
  const two = [from("s4", claim("codex", null, "a.css", 4, 1, 3)), ...now];
  assert.deepEqual(attribute(pr, pr, two).now.by, [
    { tool: "codex", model: null, lines: 2 },
    { tool: "claude-code", model: "opus-5-5", lines: 1 },
  ]);
  // one that added another of its lines has it though that line went to a later session
  const ab = [file("b.css", 20, 1)];
  const lost = [
    from("A", claim("codex", null, "b.css", 9, 20)),
    from("B", claim("grok", "grok-4", "b.css", 5, 20, 1)),
    from("C", claim("cursor", null, "b.css", 3, 1)),
    from("D", claim("claude-code", "opus-4-8", "b.css", 2, 1)),
  ];
  assert.deepEqual(attribute(ab, ab, lost).now.by, [
    { tool: "codex", model: null, lines: 1 },
    { tool: "grok", model: "grok-4", lines: 1 },
  ]);
  // in two sessions' work it is not common yet
  assert.deepEqual(attribute(pr, pr, old.slice(1)).now.by, [{ tool: "cursor", model: null, lines: 1 }]);
  // one session's claims on the same file count as one
  const same = [from("s1", claim("claude-code", "opus", "a.css", 1, 1)), from("s1", claim("claude-code", "haiku", "a.css", 1, 1)), old[1]!];
  assert.equal(attribute(pr, pr, same).now.agent_lines, 1);
  // a file of nothing but common lines is the work of a session that added every one of them
  const imports = [file("main.rs", 7, 8)];
  const each = [
    from("s1", claim("claude-code", "opus-4-8", "main.rs", 1, 7)),
    from("s2", claim("grok", "grok-4", "main.rs", 2, 7)),
    from("s3", claim("cursor", null, "main.rs", 3, 8)),
    from("s4", claim("codex", null, "main.rs", 4, 8)),
    from("s0", claim("claude-code", "opus-5-5", "main.rs", 0, 7, 8)),
  ];
  assert.deepEqual(attribute(imports, imports, each).now.by, [{ tool: "claude-code", model: "opus-5-5", lines: 2 }]);
  // a line the file has three times takes a session that added it three times, not three that added it once
  const thrice = [file("mod.rs", 9, 9, 9)];
  const once = ["s1", "s2", "s3"].map((id, i) => from(id, claim("grok", "grok-4", "mod.rs", i + 1, 9)));
  assert.equal(attribute(thrice, thrice, once).now.agent_lines, 0);
  assert.equal(attribute(thrice, thrice, [...once, from("s0", claim("claude-code", "opus-5-5", "mod.rs", 0, 9, 9, 9))]).now.agent_lines, 3);
});

test("review survival: the agents' first lines that are still there", () => {
  const claims = [claim("claude-code", "opus", "a.ts", 1, 1, 2, 3, 4), claim("cursor", "sonnet", "b.ts", 1, 8, 9)];
  const first = [file("a.ts", 1, 2, 3, 4, 70), file("b.ts", 8, 9)];
  // review: two of opus's lines rewritten by hand, b.ts dropped, an agent line added later
  const claimsLater = [...claims, claim("claude-code", "opus", "a.ts", 9, 30)];
  const now = [file("a.ts", 1, 2, 70, 71, 72, 30)];
  const a = attribute(first, now, claimsLater);
  assert.deepEqual(a.first, { lines: 7, agent_lines: 6 });
  assert.deepEqual(a.by, [
    { tool: "claude-code", model: "opus", lines: 4, surviving: 2 },
    { tool: "cursor", model: "sonnet", lines: 2, surviving: 0 },
  ]);
  assert.deepEqual(a.now, { lines: 6, agent_lines: 3, by: [{ tool: "claude-code", model: "opus", lines: 3 }] });
  // nothing claimed, nothing attributed
  assert.deepEqual(attribute(first, now, []).by, []);
});

test("a pull request's lines, file by file and session by session", () => {
  const from = (id: string, c: Claim): Claim => ({ ...c, session: { machine_id: "m1", source: c.tool, session_id: id } });
  const claims = [
    from("s1", claim("claude-code", "opus", "src/a.ts", 1, 1, 2, 3)),
    from("s1", claim("claude-code", "haiku", "src/b.ts", 1, 10)),
    // a later session wrote line 3 again: it is that session's
    from("s2", claim("cursor", null, "src/a.ts", 2, 3, 4)),
    // a claim that names no session still counts for the file
    claim("grok", "grok-4", "src/b.ts", 3, 11),
  ];
  const now = [file("src/b.ts", 10, 11), file("src/a.ts", 1, 2, 3, 4, 99), file("README.md", 60)];
  assert.deepEqual(breakdown(now, writers(now, claims)), {
    files: [
      { path: "src/a.ts", lines: 5, agent_lines: 4 },
      { path: "src/b.ts", lines: 2, agent_lines: 2 },
      { path: "README.md", lines: 1, agent_lines: 0 },
    ],
    sessions: [
      { machine_id: "m1", source: "claude-code", session_id: "s1", lines: 3, matched: { "src/b.ts": [h(10)], "src/a.ts": [h(1), h(2)] } },
      { machine_id: "m1", source: "cursor", session_id: "s2", lines: 2, matched: { "src/a.ts": [h(3), h(4)] } },
    ],
  });
  // the sessions add up to what `attribute` counts for agents with a session
  assert.equal(attribute(now, now, claims).now.agent_lines, 6);
  assert.equal(attribute(now, now, claims, writers(now, claims)).now.agent_lines, 6);
  assert.deepEqual(breakdown([], writers([], claims)), { files: [], sessions: [] });
  // a file can be called what every object has already
  const odd = [file("constructor", 1), file("__proto__", 2)];
  const theirs = [{ ...claims[0]!, path: "constructor", hashes: [h(1)] }, { ...claims[0]!, path: "__proto__", hashes: [h(2)] }];
  const [one] = breakdown(odd, writers(odd, theirs)).sessions;
  assert.deepEqual(Object.entries(one!.matched).sort(), [["__proto__", [h(2)]], ["constructor", [h(1)]]]);
  assert.deepEqual(weigh([{ live: true, lines: 2, matched: JSON.parse(JSON.stringify(one!.matched)) }]), [2]);
});

let db: Db;
let app: Hono<Env>;
const tokens = { admin: "", ann: "", ci: "" };

before(async () => {
  db = await testDb();
  app = createApp(db, { background: (work) => void later.push(work) });
  tokens.admin = await tokenFor(db, { email: "boss@example.com", role: "admin" });
  tokens.ann = await tokenFor(db, { email: "ann@example.com", role: "member" });
  tokens.ci = await tokenFor(db, { email: "ci@example.com", role: "ci" });
});
after(() => db.close());

const later: Promise<void>[] = [];

async function call(token: string, method: string, path: string, body?: unknown) {
  const response = await app.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // What an upload leaves to be done once it is answered (its pull requests charged again) is waited for.
  await Promise.all(later.splice(0));
  return { status: response.status, body: (await response.json()) as any };
}

function session(id: string, source: string, model: string, started: string, lines: unknown[]) {
  return {
    schema_version: 1,
    session: {
      schema_version: 1,
      source,
      machine_id: "m1",
      session_id: id,
      content: "metadata",
      started_at: started,
      repo: { root: "~/src/web", remote: "github.com/acme/web" },
      models: model ? [model] : [],
    },
    rewrite: null,
    lines,
  };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    repo: "github.com/acme/web",
    number: 7,
    title: "Add the parser",
    url: "https://github.com/acme/web/pull/7",
    author: "ann",
    state: "open",
    created_at: "2026-11-10T12:00:00Z",
    event: "opened",
    commits: 1,
    reviews: 0,
    changes_requested: 0,
    review_comments: 0,
    bot_review_comments: 0,
    review_rounds: 0,
    files: [file("src/parser.ts", 1, 2, 3, 4, 90), file("README.md", 60)],
    ...overrides,
  };
}

test("the Action reports a pull request through review; admins read how the agents' lines fared", async () => {
  const put = (s: ReturnType<typeof session>) =>
    call(tokens.ann, "PUT", `/sessions/m1/${s.session.source}/${s.session.session_id}`, s);
  assert.equal((await put(session("s1", "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", [
    { path: "src/parser.ts", model: "claude-opus-5-5", hashes: [h(1), h(2), h(3)] },
    { path: "src/parser.ts", model: "claude-haiku-5-5", hashes: [h(4)] },
  ]))).status, 200);
  // Cursor names no model for these lines: the session's main model stands in (it has none)
  assert.equal((await put(session("s2", "cursor", "", "2026-11-10T10:00:00Z", [
    { path: "~/src/web-wt/README.md", model: null, hashes: [h(60)] },
  ]))).status, 200);
  // far too old to have gone into this pull request
  await put(session("s0", "grok", "grok-4", "2026-01-01T00:00:00Z", [{ path: "src/parser.ts", model: null, hashes: [h(90)] }]));

  const opened = await call(tokens.ci, "PUT", "/prs", report());
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.body.attribution.first, { lines: 6, agent_lines: 5 });
  assert.equal(opened.body.attribution.from_open, true);

  // review: CodeRabbit comments, a person asks for changes, two of opus's lines are redone
  const merged = await call(tokens.ci, "PUT", "/prs", report({
    state: "merged",
    merged_at: "2026-11-11T12:00:00Z",
    event: "closed",
    commits: 3,
    reviews: 2,
    changes_requested: 1,
    review_comments: 2,
    bot_review_comments: 5,
    review_rounds: 2,
    files: [file("src/parser.ts", 1, 4, 90, 91, 92), file("README.md", 60)],
  }));
  assert.deepEqual(merged.body.attribution.by, [
    { tool: "claude-code", model: "claude-opus-5-5", lines: 3, surviving: 1 },
    { tool: "claude-code", model: "claude-haiku-5-5", lines: 1, surviving: 1 },
    { tool: "cursor", model: null, lines: 1, surviving: 1 },
  ]);
  await call(tokens.ci, "PUT", "/prs", report({ number: 8, author: "bob", files: [file("docs/x.md", 77)] }));

  const list = await call(tokens.admin, "GET", "/prs");
  assert.equal(list.body.total, 2);
  const seven = list.body.pulls.find((p: any) => p.number === 7);
  assert.deepEqual(
    [seven.state, seven.first_event, seven.review_rounds, seven.bot_review_comments, seven.title],
    ["merged", "opened", 2, 5, "Add the parser"],
  );
  assert.deepEqual(seven.attribution.now, {
    lines: 6,
    agent_lines: 3,
    by: [
      { tool: "claude-code", model: "claude-haiku-5-5", lines: 1 },
      { tool: "claude-code", model: "claude-opus-5-5", lines: 1 },
      { tool: "cursor", model: null, lines: 1 },
    ],
  });
  assert.deepEqual((await call(tokens.admin, "GET", "/prs?state=open")).body.pulls.map((p: any) => p.number), [8]);
  assert.equal((await call(tokens.admin, "GET", "/prs?repo=acme/api")).body.total, 0);
  assert.equal((await call(tokens.admin, "GET", "/prs?since=2026-11-11")).body.total, 1);
  assert.equal((await call(tokens.admin, "GET", "/prs?state=maybe")).status, 400);

  const summary = (await call(tokens.admin, "GET", "/prs/summary?state=merged")).body;
  assert.deepEqual(summary.total, {
    pulls: 1,
    pulls_with_agent_lines: 1,
    lines: 6,
    agent_lines: 3,
    pulls_from_open: 1,
    opened_agent_lines: 5,
    agent_lines_surviving: 3,
    agent_lines_surviving_once: 0,
    cloud_pulls: 0,
    cloud_pulls_without_session: 0,
    // its sessions were uploaded without a cost figure
    cost_usd: null,
    cost_estimated: false,
    pulls_with_cost_missing: 1,
    pulls_closed_with_cost: 0,
    per_surviving_line_usd: null,
    per_surviving_line_is_floor: false,
    per_surviving_line_estimated: false,
  });
  assert.deepEqual(summary.by_model.find((m: any) => m.model === "claude-opus-5-5"), {
    tool: "claude-code",
    model: "claude-opus-5-5",
    pulls: 1,
    lines: 1,
    opened_lines: 3,
    surviving: 1,
    review_rounds: 2,
    changes_requested: 1,
    review_comments: 2,
    bot_review_comments: 5,
    // its sessions came from a collector that did not count review runs
    local_reviews: 0,
    local_reviews_pulls: 0,
  });
  assert.equal(summary.by_model.length, 3);
  assert.equal((await call(tokens.admin, "GET", "/prs/summary")).body.total.pulls, 2);

  // a pull request first reported when it was already under review: its lines
  // count, but nothing can be said about what review changed
  await call(tokens.ci, "PUT", "/prs", report({ number: 20, event: "review", state: "merged", files: [file("src/parser.ts", 1, 2)] }));
  assert.equal((await call(tokens.admin, "GET", "/prs?state=merged")).body.pulls.find((p: any) => p.number === 20).attribution.from_open, false);
  const late = (await call(tokens.admin, "GET", "/prs/summary?state=merged")).body;
  assert.deepEqual(
    [late.total.pulls, late.total.agent_lines, late.total.pulls_from_open, late.total.opened_agent_lines],
    [2, 5, 1, 5],
  );
  const opus = late.by_model.find((m: any) => m.model === "claude-opus-5-5");
  assert.deepEqual([opus.pulls, opus.lines, opus.opened_lines, opus.surviving], [2, 3, 3, 1]);
});

test("a session uploaded after the pull request was opened still counts", async () => {
  await call(tokens.ci, "PUT", "/prs", report({ number: 9, files: [file("late.ts", 500, 501)] }));
  await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-late", session(
    "s-late", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z",
    [{ path: "late.ts", model: null, hashes: [h(500)] }],
  ));
  const again = await call(tokens.ci, "PUT", "/prs", report({ number: 9, event: "synchronize", files: [file("late.ts", 500, 501)] }));
  // the model falls back to the session's main one
  assert.deepEqual(again.body.attribution.by, [{ tool: "claude-code", model: "claude-opus-5-5", lines: 1, surviving: 1 }]);
});

test("sessions from a fork, or from a clone with the repository's old name, count", async () => {
  const elsewhere = (id: string, remote: string, line: number) => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "x.ts", model: null, hashes: [h(line)] }]);
    s.session.repo.remote = remote;
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  await elsewhere("s-fork", "github.com/ann/web", 700);
  await elsewhere("s-old", "github.com/oldco/website", 701);
  await elsewhere("s-other", "github.com/acme/api", 702);
  const files = [file("x.ts", 700, 701, 702)];
  const lines = async (overrides: Record<string, unknown>) =>
    (await call(tokens.ci, "PUT", "/prs", report({ number: 11, files, ...overrides }))).body.attribution.now.agent_lines;
  assert.equal(await lines({}), 0);
  assert.equal(await lines({ head_repo: "github.com/ann/web" }), 1);
  assert.equal(await lines({ head_repo: "github.com/ann/web", aliases: ["github.com/oldco/website"] }), 2);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ aliases: "github.com/oldco/website" }))).status, 422);
});

test("only sessions of the people who committed to a pull request count toward it", async () => {
  const by = (id: string, email: string | null, line: number) => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "shared.ts", model: null, hashes: [h(line)] }]);
    (s.session as Record<string, unknown>).user = email ? { email } : null;
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  await by("s-cy", "Cy@Example.com", 800);
  await by("s-dee", "dee@example.com", 801);
  // no git email on that machine: the token's owner (ann) stands in
  await by("s-anon", null, 802);
  const files = [file("shared.ts", 800, 801, 802)];
  const lines = async (commit_emails?: unknown) =>
    (await call(tokens.ci, "PUT", "/prs", report({ number: 12, files, commit_emails }))).body.attribution.now.agent_lines;
  assert.equal(await lines(), 3);
  assert.equal(await lines([]), 3);
  assert.equal(await lines(["cy@example.com"]), 1);
  assert.equal(await lines(["CY@example.com ", "ann@example.com"]), 2);
  assert.equal(await lines(["someone@else.example"]), 0);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ commit_emails: "cy@example.com" }))).status, 422);
});

test("a pull request's page: its files, the sessions that wrote it, and links to its reviews and comments", async () => {
  const sessionOf = (id: string, source: string, line: number) =>
    call(tokens.ann, "PUT", `/sessions/m1/${source}/${id}`, {
      ...session(id, source, "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "page.ts", model: null, hashes: [h(line), h(line + 1)] }]),
    });
  await sessionOf("p-one", "claude-code", 900);
  await sessionOf("p-two", "codex", 910);
  const files = [file("page.ts", 900, 901, 910, 999), file("notes.md", 950)];
  const feedback = [
    { kind: "conversation", url: "https://github.com/acme/web/pull/30#issuecomment-1", author: "vercel[bot]", bot: true, at: "2026-11-10T12:01:00Z" },
    {
      kind: "inline", url: "https://github.com/acme/web/pull/30#discussion_r2", author: "bob", bot: false, at: "2026-11-10T12:05:00+02:00",
      path: "page.ts", line: 3, reply: false,
      // none of this is kept
      body: "what the comment says", diff_hunk: "+ the code it is about",
    },
    { kind: "review", url: "javascript:alert(1)", author: "bob", bot: false, at: "2026-11-10T12:06:00Z", state: "changes_requested", body: "what the review says" },
  ];
  const sent = await call(tokens.ci, "PUT", "/prs", report({ number: 30, head_ref: "page", base_ref: "main", draft: true, files, feedback }));
  assert.equal(sent.status, 200);

  const at = (number: number, repo = "github.com/acme/web") => call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(repo)}&number=${number}`);
  const page = (await at(30)).body;
  assert.deepEqual([page.number, page.title, page.draft, page.head_ref, page.base_ref, page.closed_at], [30, "Add the parser", true, "page", "main", null]);
  assert.deepEqual(page.attribution.now.agent_lines, 3);
  assert.deepEqual(page.files, [
    { path: "page.ts", lines: 4, agent_lines: 3 },
    { path: "notes.md", lines: 1, agent_lines: 0 },
  ]);
  assert.deepEqual(page.sessions.map((s: any) => [s.source, s.session_id, s.lines, s.session.owner_email, s.session.primary_model, s.session.started_at]), [
    ["claude-code", "p-one", 2, "ann@example.com", "claude-opus-5-5", "2026-11-10T11:00:00.000Z"],
    ["codex", "p-two", 1, "ann@example.com", "claude-opus-5-5", "2026-11-10T11:00:00.000Z"],
  ]);
  // Who, when, where and a link: a link that is not a web address is dropped, and so is any text.
  assert.deepEqual(page.feedback, [
    { kind: "conversation", url: "https://github.com/acme/web/pull/30#issuecomment-1", author: "vercel[bot]", bot: true, at: "2026-11-10T12:01:00.000Z" },
    { kind: "inline", url: "https://github.com/acme/web/pull/30#discussion_r2", author: "bob", bot: false, at: "2026-11-10T10:05:00.000Z", path: "page.ts", line: 3, reply: false },
    { kind: "review", url: null, author: "bob", bot: false, at: "2026-11-10T12:06:00.000Z", state: "changes_requested" },
  ]);
  const [stored] = await db.query<{ all: string }>(`SELECT row_to_json(p)::text AS all FROM pull_requests p WHERE number = 30`);
  assert.doesNotMatch(stored!.all, /what the|the code it is about|javascript/);

  // An Action from before reviews and comments were sent says nothing of them: what is known stays.
  await call(tokens.ci, "PUT", "/prs", report({ number: 30, event: "synchronize", files }));
  assert.deepEqual([(await at(30)).body.feedback.length, (await at(30)).body.feedback_total], [3, 3]);
  // On a pull request with more than are sent, how many there are is kept too,
  // and through a report from an older Action like the rest.
  await call(tokens.ci, "PUT", "/prs", report({ number: 30, event: "synchronize", files, feedback, feedback_total: 2500 }));
  await call(tokens.ci, "PUT", "/prs", report({ number: 30, event: "synchronize", files }));
  assert.deepEqual([(await at(30)).body.feedback.length, (await at(30)).body.feedback_total], [3, 2500]);
  // Never fewer than were sent.
  await call(tokens.ci, "PUT", "/prs", report({ number: 30, event: "synchronize", files, feedback, feedback_total: 1 }));
  assert.equal((await at(30)).body.feedback_total, 3);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ number: 30, feedback, feedback_total: "many" }))).status, 422);
  // One that sends none says there are none.
  await call(tokens.ci, "PUT", "/prs", report({ number: 30, event: "synchronize", files, feedback: [] }));
  assert.deepEqual([(await at(30)).body.feedback, (await at(30)).body.feedback_total], [[], 0]);

  // A session that was deleted since is still counted, and leads nowhere.
  await db.query(`DELETE FROM sessions WHERE session_id = 'p-two'`);
  assert.deepEqual((await at(30)).body.sessions.map((s: any) => [s.session_id, s.lines, s.session?.owner_email ?? null]), [
    ["p-one", 2, "ann@example.com"],
    ["p-two", 1, null],
  ]);

  // A pull request stored before any of this was kept has none of it, rather than nothing.
  await db.query(`UPDATE pull_requests SET detail = NULL, feedback = NULL WHERE number = 30`);
  const old = (await at(30)).body;
  assert.deepEqual([old.files, old.sessions, old.feedback, old.attribution.now.agent_lines], [null, null, null, 3]);

  assert.equal((await at(31)).status, 404);
  assert.equal((await at(30, "github.com/acme/other")).status, 404);
  assert.equal((await call(tokens.admin, "GET", "/prs/detail?number=30")).status, 400);
  assert.equal((await call(tokens.admin, "GET", "/prs/detail?repo=github.com/acme/web&number=x")).status, 400);
  // Admins only, like the list.
  assert.equal((await at(30)).status, 200);
  for (const token of [tokens.ann, tokens.ci]) {
    assert.equal((await call(token, "GET", "/prs/detail?repo=github.com/acme/web&number=30")).status, 403);
  }
  // Reviews and comments that make no sense are refused.
  for (const bad of [
    "none",
    [{ kind: "note", author: "bob", at: "2026-11-10T12:00:00Z" }],
    [{ kind: "review", author: "", at: "2026-11-10T12:00:00Z" }],
    [{ kind: "review", author: "bob", at: "soon" }],
    Array.from({ length: 2001 }, () => ({ kind: "review", author: "bob", at: "2026-11-10T12:00:00Z" })),
  ]) {
    assert.equal((await call(tokens.ci, "PUT", "/prs", report({ number: 30, feedback: bad }))).status, 422);
  }
});

test("who may do what with pull requests", async () => {
  // a ci token reports pull requests and nothing else
  assert.equal((await call(tokens.ci, "GET", "/ping")).status, 200);
  for (const path of ["/prs", "/prs/summary", "/sessions", "/summary", "/tokens", "/me"]) {
    assert.equal((await call(tokens.ci, "GET", path)).status, 403, path);
  }
  assert.equal((await call(tokens.ci, "PUT", "/sessions/m1/claude-code/x", {})).status, 403);
  // members neither report nor read them
  assert.equal((await call(tokens.ann, "PUT", "/prs", report())).status, 403);
  assert.equal((await call(tokens.ann, "GET", "/prs")).status, 403);
  assert.equal((await call(tokens.ann, "GET", "/prs/summary")).status, 403);
  // admins can mint a ci token
  const made = await call(tokens.admin, "POST", "/tokens", { email: "bot@example.com", role: "ci" });
  assert.equal(made.status, 201);
  assert.equal((await call(made.body.token, "PUT", "/prs", report({ number: 10 }))).status, 200);
  assert.equal((await call(tokens.admin, "POST", "/tokens", { email: "x@example.com", role: "owner" })).status, 400);
});

test("a report that makes no sense is refused with a reason", async () => {
  const bad = async (overrides: Record<string, unknown>) => {
    const response = await call(tokens.ci, "PUT", "/prs", report(overrides));
    assert.equal(response.status, 422, JSON.stringify(overrides));
    return response.body.error as string;
  };
  assert.match(await bad({ repo: "" }), /repo/);
  assert.match(await bad({ number: 0 }), /number/);
  assert.match(await bad({ state: "draft" }), /state/);
  assert.match(await bad({ created_at: "soon" }), /created_at/);
  assert.match(await bad({ commits: -1 }), /commits/);
  assert.match(await bad({ files: [{ path: "a.ts", hashes: ["let x = 1;"] }] }), /hashes/);
  assert.match(await bad({ files: "none" }), /files/);
});

test("a report's Action version is kept, and one that does not fit is ignored", async () => {
  const repo = "github.com/acme/pinned";
  const at = (number: number) => call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(repo)}&number=${number}`);
  const versionOf = async (number: number) => (await at(number)).body.reporter_version as string | null;
  const pinned = (overrides: Record<string, unknown> = {}) => report({ repo, ...overrides });

  const sent = await call(tokens.ci, "PUT", "/prs", pinned({ number: 40, reporter: { name: "sessionly-action", version: CURRENT_ACTION } }));
  assert.equal(sent.status, 200);
  const page = (await at(40)).body;
  assert.deepEqual([page.reporter_version, page.reporter_current], [CURRENT_ACTION, CURRENT_ACTION]);
  assert.equal(page.reporter_older, false);
  const listed = (await call(tokens.admin, "GET", "/prs?repo=acme/pinned")).body.pulls.find((p: { number: number }) => p.number === 40);
  assert.equal(listed.reporter_version, CURRENT_ACTION);
  assert.equal(listed.reporter_older, false);
  assert.equal("reporter_current" in listed, false);

  // A report that names none stays without a version, and counts as an older Action.
  assert.equal((await call(tokens.ci, "PUT", "/prs", pinned({ number: 41 }))).status, 200);
  assert.equal(await versionOf(41), null);
  const unnamed = (await at(41)).body;
  assert.equal(unnamed.reporter_older, true);
  assert.equal(unnamed.reporter_current, CURRENT_ACTION);

  // A pre-release is kept. One of the current version is older than the
  // release, and an earlier one is too.
  const pre = await call(tokens.ci, "PUT", "/prs", pinned({
    number: 42,
    reporter: { name: "sessionly-action", version: `${CURRENT_ACTION}-rc.1` },
  }));
  assert.equal(pre.status, 200);
  assert.equal(await versionOf(42), `${CURRENT_ACTION}-rc.1`);
  assert.equal((await at(42)).body.reporter_older, true);
  assert.equal((await call(tokens.ci, "PUT", "/prs", pinned({
    number: 42, event: "synchronize", reporter: { name: "sessionly-action", version: "0.1.0-rc.1" },
  }))).status, 200);
  assert.equal(await versionOf(42), "0.1.0-rc.1");
  assert.equal((await at(42)).body.reporter_older, true);
  // A version the server cannot read is left out. The name is kept, so the
  // report is not an older Action: the server does not know.
  for (const version of ["v0.2.0", "0.2", "2024.11", `0.2.0-${"a".repeat(51)}`, "1.2.1000000000"]) {
    const response = await call(tokens.ci, "PUT", "/prs", pinned({
      number: 42, event: "synchronize", reporter: { name: "sessionly-action", version },
    }));
    assert.equal(response.status, 200, version);
    assert.equal(await versionOf(42), null, version);
    assert.equal((await at(42)).body.reporter_older, false, version);
  }
  // A reporter that is present but does not fit is another client, stored
  // under a fixed name. It is not an older Action. No reporter at all still is.
  const name = "n".repeat(50);
  for (const reporter of [
    { name: "x".repeat(51), version: "0.2.0" },
    { name: "", version: "0.2.0" },
    { version: "0.2.0" },
    "acme",
    "sessionly-action 0.2.0",
  ]) {
    const response = await call(tokens.ci, "PUT", "/prs", pinned({ number: 42, event: "synchronize", reporter }));
    assert.equal(response.status, 200, JSON.stringify(reporter));
    assert.equal(await versionOf(42), null, JSON.stringify(reporter));
    assert.equal((await at(42)).body.reporter_older, false, JSON.stringify(reporter));
  }
  const [keptName] = await db.query<{ reporter_name: string | null }>(
    `SELECT reporter_name FROM pull_requests WHERE repo = $1 AND number = 42`,
    [repo],
  );
  assert.equal(keptName?.reporter_name, UNKNOWN_REPORTER);
  const absent = await call(tokens.ci, "PUT", "/prs", pinned({ number: 42, event: "synchronize", reporter: null }));
  assert.equal(absent.status, 200);
  assert.equal(await versionOf(42), null);
  assert.equal((await at(42)).body.reporter_older, true);
  const [noName] = await db.query<{ reporter_name: string | null }>(
    `SELECT reporter_name FROM pull_requests WHERE repo = $1 AND number = 42`,
    [repo],
  );
  assert.equal(noName?.reporter_name, null);

  // A repository whose only report is that kind of client is not named.
  // One that names no reporter still is.
  const garbled = "github.com/acme/garbled";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ repo: garbled, number: 1, reporter: "acme" }))).status, 200);
  const garbledPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(garbled)}&number=1`)).body;
  assert.equal(garbledPage.reporter_version, null);
  assert.equal(garbledPage.reporter_older, false);
  assert.equal(garbledPage.repo_reporter_older, false);
  assert.deepEqual((await call(tokens.admin, "GET", "/prs/summary?repo=acme/garbled")).body.older_actions, []);
  const missing = "github.com/acme/no-reporter";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ repo: missing, number: 1 }))).status, 200);
  const missingPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(missing)}&number=1`)).body;
  assert.equal(missingPage.reporter_older, true);
  assert.equal(missingPage.repo_reporter_older, true);
  assert.deepEqual((await call(tokens.admin, "GET", "/prs/summary?repo=acme/no-reporter")).body.older_actions, [missing]);
  // A name of 50 characters is accepted, extra fields and all. It is not the
  // Action, so its version is not kept and the report is not an older Action.
  const kept = await call(tokens.ci, "PUT", "/prs", pinned({
    number: 43,
    reporter: { name, version: "0.10.0", note: "not stored" },
  }));
  assert.equal(kept.status, 200);
  const foreign = (await at(43)).body;
  assert.equal(foreign.reporter_version, null);
  assert.equal(foreign.reporter_older, false);
  // Pull request 40 was reported by the current Action within the last 30
  // days, so a later one that named no one does not name the repository.
  assert.equal(foreign.repo_reporter_older, false);
  assert.equal(foreign.repo_reporter_version, null);
  // A later report that names none replaces it: the page then says the Action is old.
  assert.equal((await call(tokens.ci, "PUT", "/prs", pinned({ number: 43, event: "synchronize" }))).status, 200);
  assert.equal(await versionOf(43), null);
  assert.equal((await at(43)).body.reporter_older, true);

  // The current report is still inside 30 days, so the repository is not named.
  const summary = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/pinned")).body;
  assert.deepEqual(summary.older_actions, []);
  // The most recent report is from the current Action.
  const currentRepo = "github.com/acme/current";
  const current = await call(tokens.ci, "PUT", "/prs", report({
    repo: currentRepo,
    number: 1,
    reporter: { name: "sessionly-action", version: CURRENT_ACTION },
  }));
  assert.equal(current.status, 200);
  const caughtUp = await call(tokens.ci, "PUT", "/prs", report({ repo: currentRepo, number: 2 }));
  assert.equal(caughtUp.status, 200);
  const currentAgain = await call(tokens.ci, "PUT", "/prs", report({
    repo: currentRepo,
    number: 3,
    reporter: { name: "sessionly-action", version: CURRENT_ACTION },
  }));
  assert.equal(currentAgain.status, 200);
  const currentSummary = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/current")).body;
  assert.equal(currentSummary.total.pulls, 3);
  assert.deepEqual(currentSummary.older_actions, []);

  // Upgraded since: the merged pull request is old, and the open one, reported
  // after it, is current. The merged list does not ask for a workflow edit.
  const upgraded = "github.com/acme/upgraded";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: upgraded, number: 1, state: "merged", merged_at: "2026-11-01T00:00:00Z",
  }))).status, 200);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: upgraded, number: 2, state: "open", reporter: { name: "sessionly-action", version: CURRENT_ACTION },
  }))).status, 200);
  const mergedOnly = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/upgraded&state=merged")).body;
  assert.equal(mergedOnly.total.pulls, 1);
  assert.deepEqual(mergedOnly.older_actions, []);
  const mergedPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(upgraded)}&number=1`)).body;
  assert.equal(mergedPage.reporter_version, null);
  assert.equal(mergedPage.reporter_older, true);
  assert.equal(mergedPage.repo_reporter_older, false);
  // The notice would quote the version the most recent report named.
  assert.equal(mergedPage.repo_reporter_version, CURRENT_ACTION);
  assert.equal(mergedPage.reporter_current, CURRENT_ACTION);
  const openPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(upgraded)}&number=2`)).body;
  assert.equal(openPage.reporter_version, CURRENT_ACTION);
  assert.equal(openPage.reporter_older, false);
  assert.equal(openPage.repo_reporter_older, false);
  assert.equal(openPage.repo_reporter_version, CURRENT_ACTION);
  // A later report that named no one does not bring the notice back: the
  // current report is still inside 30 days. The version quoted is that later
  // report's, which named none.
  const oldPage = (await at(41)).body;
  assert.equal(oldPage.reporter_older, true);
  assert.equal(oldPage.repo_reporter_older, false);
  assert.equal(oldPage.repo_reporter_version, null);

  // A current report, then a re-run with no reporter on an older pull request.
  // The re-run is the most recent report, and it does not bring the notice back.
  const reread = "github.com/acme/reread";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: reread, number: 2, state: "open", reporter: { name: "sessionly-action", version: CURRENT_ACTION },
  }))).status, 200);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: reread, number: 1, state: "open", reporter: { name: "sessionly-action", version: CURRENT_ACTION },
  }))).status, 200);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: reread, number: 1, event: "synchronize", state: "open",
  }))).status, 200);
  const rereadOpen = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/reread&state=open")).body;
  assert.equal(rereadOpen.total.pulls, 2);
  assert.deepEqual(rereadOpen.older_actions, []);
  const rereadPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(reread)}&number=1`)).body;
  assert.equal(rereadPage.reporter_version, null);
  assert.equal(rereadPage.reporter_older, true);
  assert.equal(rereadPage.repo_reporter_older, false);
  assert.equal(rereadPage.repo_reporter_version, null);

  // Every recent report is old, so the repository is named. The page quotes
  // the most recent of them, which named no version.
  const still = "github.com/acme/still-old";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: still, number: 1, reporter: { name: "sessionly-action", version: "0.1.0" },
  }))).status, 200);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ repo: still, number: 2 }))).status, 200);
  const stillSummary = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/still-old")).body;
  assert.deepEqual(stillSummary.older_actions, [still]);
  const stillPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(still)}&number=2`)).body;
  assert.equal(stillPage.reporter_older, true);
  assert.equal(stillPage.repo_reporter_older, true);
  assert.equal(stillPage.repo_reporter_version, null);

  // A current report 31 days ago, and an old one since. The current one no
  // longer keeps the notice off.
  const faded = "github.com/acme/faded";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: faded, number: 1, state: "open", reporter: { name: "sessionly-action", version: CURRENT_ACTION },
  }))).status, 200);
  await db.query(
    `UPDATE pull_requests SET updated_at = clock_timestamp() - interval '31 days' WHERE repo = $1 AND number = 1`,
    [faded],
  );
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ repo: faded, number: 2 }))).status, 200);
  const fadedSummary = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/faded")).body;
  assert.deepEqual(fadedSummary.older_actions, [faded]);
  const fadedCurrent = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(faded)}&number=1`)).body;
  assert.equal(fadedCurrent.reporter_version, CURRENT_ACTION);
  assert.equal(fadedCurrent.reporter_older, false);
  assert.equal(fadedCurrent.repo_reporter_older, true);
  assert.equal(fadedCurrent.repo_reporter_version, null);
  const fadedOld = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(faded)}&number=2`)).body;
  assert.equal(fadedOld.reporter_version, null);
  assert.equal(fadedOld.reporter_older, true);
  assert.equal(fadedOld.repo_reporter_older, true);
  assert.equal(fadedOld.repo_reporter_version, null);

  // A higher-numbered merged pull request reported old, then a lower-numbered
  // open one reported with the current Action. The upgrade clears the notice.
  const lower = "github.com/acme/lower-open";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: lower, number: 8, state: "merged", merged_at: "2026-11-01T00:00:00Z",
  }))).status, 200);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: lower, number: 3, state: "open", reporter: { name: "sessionly-action", version: CURRENT_ACTION },
  }))).status, 200);
  const lowerMerged = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/lower-open&state=merged")).body;
  assert.equal(lowerMerged.total.pulls, 1);
  assert.deepEqual(lowerMerged.older_actions, []);
  const lowerOld = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(lower)}&number=8`)).body;
  assert.equal(lowerOld.reporter_older, true);
  assert.equal(lowerOld.repo_reporter_older, false);
  assert.equal(lowerOld.repo_reporter_version, CURRENT_ACTION);
  const lowerNew = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(lower)}&number=3`)).body;
  assert.equal(lowerNew.reporter_older, false);
  assert.equal(lowerNew.repo_reporter_older, false);
  assert.equal(lowerNew.repo_reporter_version, CURRENT_ACTION);

  // Another client's report is skipped. The most recent report from the Action is old.
  const other = "github.com/acme/other-client";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: other,
    number: 1,
    state: "merged",
    merged_at: "2026-11-01T00:00:00Z",
    reporter: { name: "sessionly-action", version: "0.1.0" },
  }))).status, 200);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: other,
    number: 2,
    reporter: { name: "sessionly-action", version: "0.1.9" },
  }))).status, 200);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: other,
    number: 3,
    reporter: { name: "custom-reporter", version: "0.0.1" },
  }))).status, 200);
  const otherMerged = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/other-client&state=merged")).body;
  assert.equal(otherMerged.total.pulls, 1);
  assert.deepEqual(otherMerged.older_actions, [other]);
  const otherOld = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(other)}&number=1`)).body;
  assert.equal(otherOld.reporter_version, "0.1.0");
  assert.equal(otherOld.reporter_older, true);
  assert.equal(otherOld.repo_reporter_older, true);
  assert.equal(otherOld.repo_reporter_version, "0.1.9");
  const otherNew = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(other)}&number=3`)).body;
  assert.equal(otherNew.reporter_version, null);
  assert.equal(otherNew.reporter_older, false);
  assert.equal(otherNew.repo_reporter_older, true);
  assert.equal(otherNew.repo_reporter_version, "0.1.9");

  // Another client's version, even one that is not three numbers, is not an older Action.
  const client = "github.com/acme/acme-ci";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: client, number: 1, reporter: { name: "acme-ci", version: "2024.11" },
  }))).status, 200);
  const clientPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(client)}&number=1`)).body;
  assert.equal(clientPage.reporter_version, null);
  assert.equal(clientPage.reporter_older, false);
  assert.equal(clientPage.repo_reporter_older, false);
  assert.equal(clientPage.repo_reporter_version, null);
  const clientSummary = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/acme-ci")).body;
  assert.deepEqual(clientSummary.older_actions, []);

  // A newer pre-release is not a reason to downgrade.
  const ahead = "github.com/acme/ahead";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({
    repo: ahead, number: 1, reporter: { name: "sessionly-action", version: "99.0.0-rc.1" },
  }))).status, 200);
  const aheadPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(ahead)}&number=1`)).body;
  assert.equal(aheadPage.reporter_version, "99.0.0-rc.1");
  assert.equal(aheadPage.reporter_older, false);
  assert.equal(aheadPage.repo_reporter_older, false);
  assert.equal(aheadPage.repo_reporter_version, "99.0.0-rc.1");
  assert.deepEqual((await call(tokens.admin, "GET", "/prs/summary?repo=acme/ahead")).body.older_actions, []);

  // A row stored before reports said who sent them is marked with an empty
  // name. It is not an older Action, and it does not name the repository.
  const prior = "github.com/acme/before-names";
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ repo: prior, number: 1 }))).status, 200);
  await db.query(`UPDATE pull_requests SET reporter_name = '' WHERE repo = $1 AND number = 1`, [prior]);
  const priorPage = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(prior)}&number=1`)).body;
  assert.equal(priorPage.reporter_version, null);
  assert.equal(priorPage.reporter_older, false);
  assert.equal(priorPage.repo_reporter_older, false);
  assert.equal(priorPage.repo_reporter_version, null);
  assert.deepEqual((await call(tokens.admin, "GET", "/prs/summary?repo=acme/before-names")).body.older_actions, []);
});

test("an upload matches again the pull requests it adds lines to, and no others", async () => {
  const repo = "github.com/acme/arrives";
  const sent = (number: number, files: unknown[], more: Record<string, unknown> = {}) =>
    call(tokens.ci, "PUT", "/prs", report({ repo, number, commit_emails: ["ann@example.com"], files, ...more }));
  // opened while the session went on: nothing of it is uploaded yet
  assert.equal((await sent(1, [file("a.ts", 900, 901)])).body.attribution.now.agent_lines, 0);
  // one with none of its lines, one of another repository, one closed long ago
  await sent(2, [file("b.ts", 900)]);
  await call(tokens.ci, "PUT", "/prs", report({ repo: `${repo}-2`, number: 1, commit_emails: ["ann@example.com"], files: [file("a.ts", 900)] }));
  await sent(3, [file("a.ts", 900)], { state: "merged", event: "closed", merged_at: "2026-10-01T12:00:00Z" });
  await db.query(`UPDATE pull_requests SET updated_at = now() - interval '30 days' WHERE repo = $1 AND number = 3`, [repo]);
  const matchedAt = async () =>
    (await db.query(`SELECT repo, number, matched_at FROM pull_requests WHERE repo LIKE $1 ORDER BY repo, number`, [`${repo}%`])).map(
      (row) => `${row.repo}#${row.number} ${new Date(row.matched_at as string).getTime()}`,
    );
  const before = await matchedAt();

  const s = session("s-arrives", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes: [h(900), h(901)] }]);
  s.session.repo.remote = repo;
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-arrives", s)).status, 200);
  const one = (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}&number=1`)).body;
  assert.deepEqual(one.attribution.now.by, [{ tool: "claude-code", model: "claude-opus-5-5", lines: 2 }]);
  assert.equal(one.history[0].event, "match");
  // the others are as they were
  const after = await matchedAt();
  assert.deepEqual(after.filter((row) => !before.includes(row)).map((row) => row.split(" ")[0]), [`${repo}#1`]);

  // past more pull requests reported later that have none of its lines
  const later = repo + "-later";
  await call(tokens.ci, "PUT", "/prs", report({ repo: later, number: 1, commit_emails: ["ann@example.com"], files: [file("a.ts", 910)] }));
  await db.query(
    `INSERT INTO pull_requests (org_id, repo, number, author, state, created_at, first_event, last_event, first_files, last_files, attribution, committers, updated_at)
     SELECT org_id, repo, 100 + n, author, state, created_at, first_event, last_event, '[]', '[]', attribution, committers, now() + make_interval(secs => n)
     FROM pull_requests, generate_series(1, 60) AS n WHERE repo = $1 AND number = 1`,
    [later],
  );
  const behind = session("s-later", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes: [h(910)] }]);
  behind.session.repo.remote = later;
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-later", behind)).status, 200);
  assert.equal((await call(tokens.admin, "GET", `/prs/detail?repo=${later}&number=1`)).body.attribution.now.agent_lines, 1);

  // not someone else's with the same line, nor one closed before the session started
  const others = repo + "-others";
  const theirs = (number: number, more: Record<string, unknown>) =>
    call(tokens.ci, "PUT", "/prs", report({ repo: others, number, files: [file("a.ts", 930)], ...more }));
  await theirs(1, { commit_emails: ["eve@example.com"] });
  await theirs(2, { commit_emails: ["ann@example.com"], state: "merged", event: "closed", merged_at: "2026-11-10T10:00:00Z" });
  await theirs(3, { commit_emails: ["ann@example.com"] });
  // and one kept with another key is left for its report, not undone
  await theirs(4, { commit_emails: ["ann@example.com"] });
  await db.query(`UPDATE pull_requests SET committers = '["00000000.x"]' WHERE repo = $1 AND number = 4`, [others]);
  const otherMatched = async () =>
    (await db.query(`SELECT number, matched_at, committers::text AS committers FROM pull_requests WHERE repo = $1 ORDER BY number`, [others])).map(
      (row) => [Number(row.number), new Date(row.matched_at as string).getTime(), row.committers],
    );
  const unmatched = await otherMatched();
  const hers = (turn: number) => {
    const one = session("s-hers", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes: [h(930)] }]);
    one.session.repo.remote = others;
    (one.session as Record<string, unknown>).user = { email: "ann@example.com" };
    (one.session as Record<string, any>).counts = { prompts: turn };
    return call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-hers", one);
  };
  assert.equal((await hers(1)).status, 200);
  const matchedNow = await otherMatched();
  assert.deepEqual(matchedNow.filter((row, i) => row[1] !== unmatched[i]![1]).map((row) => row[0]), [3]);
  assert.equal(matchedNow[3]![2], '["00000000.x"]');
  // a session still going is uploaded at each turn: one row says what matching again came to
  await db.query(`UPDATE sessions SET payload = jsonb_set(payload, '{lines}', '[]') WHERE session_id = 's-hers'`);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo: others, number: 3 })).body.attribution.now.agent_lines, 0);
  assert.equal((await hers(2)).status, 200);
  const history = async () =>
    (await call(tokens.admin, "GET", `/prs/detail?repo=${others}&number=3`)).body.history.map((row: any) => [row.event, row.agent_lines]);
  assert.deepEqual(await history(), [["match", 1], ["opened", 0]]);
  // the same lines again match nothing again
  const before3 = (await otherMatched())[2]![1];
  assert.equal((await hers(3)).status, 200);
  assert.equal((await otherMatched())[2]![1], before3);
  // a report between, though it moved nothing, is not merged past
  await call(tokens.ci, "PUT", "/prs", report({ repo: others, number: 3, event: "synchronize", commit_emails: ["ann@example.com"], files: [file("a.ts", 930)] }));
  await db.query(`UPDATE sessions SET payload = jsonb_set(payload, '{lines}', '[]') WHERE session_id = 's-hers'`);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo: others, number: 3 })).status, 200);
  assert.deepEqual(await history(), [["match", 0], ["match", 1], ["opened", 0]]);
  // uploaded again without the line: the pull request that had it from before is matched again
  assert.equal((await hers(4)).status, 200);
  const without = session("s-hers", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "b.ts", model: null, hashes: [h(931)] }]);
  without.session.repo.remote = others;
  (without.session as Record<string, unknown>).user = { email: "ann@example.com" };
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-hers", without)).status, 200);
  assert.deepEqual((await history()).slice(0, 2), [["match", 0], ["match", 1]]);

  // of more than can be matched at once, the ones with most of its lines
  const many = repo + "-many";
  for (let number = 1; number <= 6; number += 1) {
    const lines = number === 1 ? [940, 941, 942, 943] : [940];
    await call(tokens.ci, "PUT", "/prs", report({ repo: many, number, commit_emails: ["ann@example.com"], files: [file("a.ts", ...lines)] }));
  }
  const wrote = session("s-wrote", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes: [940, 941, 942, 943].map(h) }]);
  wrote.session.repo.remote = many;
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-wrote", wrote)).status, 200);
  assert.equal((await call(tokens.admin, "GET", `/prs/detail?repo=${many}&number=1`)).body.attribution.now.agent_lines, 4);
  const left = await db.query(`SELECT number FROM pull_requests WHERE repo = $1 AND matched_at = updated_at ORDER BY number`, [many]);
  assert.deepEqual(left.map((row) => Number(row.number)), [2]);

  // a line a pull request has many times counts as often as the session added it
  const often = repo + "-often";
  for (let number = 1; number <= 5; number += 1) {
    await call(tokens.ci, "PUT", "/prs", report({ repo: often, number, commit_emails: ["ann@example.com"], files: [file("a.ts", 960, 960, 960, 960, 960)] }));
  }
  await call(tokens.ci, "PUT", "/prs", report({ repo: often, number: 6, commit_emails: ["ann@example.com"], files: [file("a.ts", 961, 962)] }));
  const once = session("s-often", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes: [960, 961, 962].map(h) }]);
  once.session.repo.remote = often;
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-often", once)).status, 200);
  assert.equal((await call(tokens.admin, "GET", `/prs/detail?repo=${often}&number=6`)).body.attribution.now.agent_lines, 2);

  // five that have one of its lines from before do not keep out a new one with more of them
  const stack = repo + "-stack";
  const stacked = (hashes: number[]) => {
    const one = session("s-stack", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes: hashes.map(h) }]);
    one.session.repo.remote = stack;
    return call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-stack", one);
  };
  await stacked([950]);
  for (let number = 1; number <= 5; number += 1) {
    await call(tokens.ci, "PUT", "/prs", report({ repo: stack, number, commit_emails: ["ann@example.com"], files: [file("a.ts", 950)] }));
  }
  await call(tokens.ci, "PUT", "/prs", report({ repo: stack, number: 6, commit_emails: ["ann@example.com"], files: [file("a.ts", 951, 952, 953)] }));
  await stacked([950, 951, 952, 953]);
  assert.equal((await call(tokens.admin, "GET", `/prs/detail?repo=${stack}&number=6`)).body.attribution.now.agent_lines, 3);

  // matched again back to what the report before it said: no row says it moved
  const back = repo + "-back";
  const backed = (path: string, hashes: number[], email = "ann@example.com") => {
    const one = session("s-back", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path, model: null, hashes: hashes.map(h) }]);
    one.session.repo.remote = back;
    (one.session as Record<string, unknown>).user = { email };
    return call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-back", one);
  };
  await call(tokens.ci, "PUT", "/prs", report({ repo: back, number: 1, commit_emails: ["ann@example.com"], files: [file("a.ts", 960)] }));
  const backHistory = async () =>
    (await call(tokens.admin, "GET", `/prs/detail?repo=${back}&number=1`)).body.history.map((row: any) => [row.event, row.agent_lines]);
  await backed("a.ts", [960]);
  assert.deepEqual(await backHistory(), [["match", 1], ["opened", 0]]);
  await backed("b.ts", [961]);
  assert.deepEqual(await backHistory(), [["opened", 0]]);

  // the same lines, now with the address it was committed with: matched again
  await backed("a.ts", [960], "eve@example.com");
  assert.deepEqual(await backHistory(), [["opened", 0]]);
  await backed("a.ts", [960]);
  assert.deepEqual(await backHistory(), [["match", 1], ["opened", 0]]);
  // the same lines, by another model: matched again, and the lines are that model's
  const sonnet = session("s-back", "claude-code", "claude-sonnet-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes: [h(960)] }]);
  sonnet.session.repo.remote = back;
  (sonnet.session as Record<string, unknown>).user = { email: "ann@example.com" };
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-back", sonnet)).status, 200);
  assert.deepEqual((await call(tokens.admin, "GET", `/prs/detail?repo=${back}&number=1`)).body.attribution.now.by, [
    { tool: "claude-code", model: "claude-sonnet-5-5", lines: 1 },
  ]);

  // looking for them fails: the session is stored all the same
  const broken = repo + "-broken";
  await call(tokens.ci, "PUT", "/prs", report({ repo: broken, number: 1, commit_emails: ["ann@example.com"], files: [file("a.ts", 920)] }));
  await db.query(`UPDATE pull_requests SET last_files = '"not files"' WHERE repo = $1`, [broken]);
  const kept = session("s-broken", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes: [h(920)] }]);
  kept.session.repo.remote = broken;
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-broken", kept)).status, 200);
  } finally {
    console.error = quiet;
  }
  assert.equal((await db.query(`SELECT 1 FROM sessions WHERE session_id = 's-broken'`)).length, 1);
});

test("a pull request's lines are matched again when its sessions arrive after its last report", async () => {
  const repo = "github.com/acme/again";
  const upload = (id: string, email: string | null, hashes: string[]) => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "a.ts", model: null, hashes }]);
    s.session.repo.remote = repo;
    if (email) (s.session as Record<string, unknown>).user = { email };
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  const about = { repo, commit_emails: ["ann@example.com"], files: [file("a.ts", 800, 801, 802)] };
  const merged = await call(tokens.ci, "PUT", "/prs", report({
    ...about, number: 1, state: "merged", event: "closed", reviews: 2,
    feedback: [{ kind: "review", author: "bob", at: "2026-11-10T13:00:00Z", state: "approved" }],
  }));
  assert.equal(merged.body.attribution.now.agent_lines, 0);
  // matched a while ago, so that matching again is later whatever the clock's step
  await db.query(`UPDATE pull_requests SET matched_at = matched_at - interval '1 minute' WHERE repo = $1 AND number = 1`, [repo]);
  const detail = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}&number=${number}`)).body;
  const before = await detail(1);
  assert.deepEqual([before.matchable, before.matched_at != null, before.sessions], [true, true, []]);

  // the sessions come after the pull request was closed: no report follows, and it is matched again as they arrive
  await upload("s-after", null, [h(800), h(801)]);
  // someone else's, with the same line: not a committer of this pull request
  await upload("s-else", "eve@example.com", [h(802)]);
  assert.equal((await detail(1)).attribution.now.agent_lines, 2);
  await db.query(`UPDATE pull_requests SET matched_at = matched_at - interval '1 minute' WHERE repo = $1 AND number = 1`, [repo]);

  const again = await call(tokens.admin, "POST", "/prs/match", { repo, number: 1 });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.attribution.now, {
    lines: 3,
    agent_lines: 2,
    by: [{ tool: "claude-code", model: "claude-opus-5-5", lines: 2 }],
  });
  const after = await detail(1);
  assert.equal(after.attribution.now.agent_lines, 2);
  assert.deepEqual(after.sessions.map((s: any) => [s.session_id, s.lines]), [["s-after", 2]]);
  assert.equal(after.matched_at, again.body.matched_at);
  assert.ok(Date.parse(after.matched_at) > Date.parse(before.matched_at));
  // nothing else about it changed: it is as the Action last reported it
  assert.deepEqual(
    [after.updated_at, after.state, after.reviews, after.first_event, after.feedback],
    [before.updated_at, "merged", 2, "closed", before.feedback],
  );

  // one last reported before what it is matched by was kept waits for its next report
  await call(tokens.ci, "PUT", "/prs", report({ ...about, number: 2 }));
  await db.query(`UPDATE pull_requests SET committers = NULL, aliases = NULL WHERE repo = $1 AND number = 2`, [repo]);
  const old = await call(tokens.admin, "POST", "/prs/match", { repo, number: 2 });
  assert.deepEqual([old.status, old.body.code], [409, "needs_report"]);
  assert.equal((await detail(2)).matchable, false);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ ...about, number: 2 }))).status, 200);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 2 })).status, 200);

  // whose sessions count is kept as hashes, never as the addresses the commits carry
  const [kept] = await db.query<{ committers: unknown }>(`SELECT committers::text AS committers FROM pull_requests WHERE repo = $1 AND number = 1`, [repo]);
  assert.match(String(kept!.committers), /^\["[0-9a-f]{64}"\]$/);
  // committers none of whom has a session here: nobody's lines, not everybody's
  const strangers = report({ ...about, number: 3, commit_emails: ["zed@elsewhere.example"] });
  assert.equal((await call(tokens.ci, "PUT", "/prs", strangers)).body.attribution.now.agent_lines, 0);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 3 })).body.attribution.now.agent_lines, 0);
  // nor those of a session whose git address is empty: that one is its uploader's
  const empty = session("s-empty", "claude-code", "claude-opus-5-5", "2026-11-10T11:30:00Z", [{ path: "a.ts", model: null, hashes: [h(802)] }]);
  empty.session.repo.remote = repo;
  (empty.session as Record<string, unknown>).user = { email: "" };
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-empty", empty)).status, 200);
  await db.query(`UPDATE sessions SET user_email = '' WHERE session_id = 's-empty'`);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 3 })).body.attribution.now.agent_lines, 0);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 1 })).body.attribution.now.agent_lines, 3);
  await call(tokens.ann, "DELETE", "/sessions/m1/claude-code/s-empty");
  // a report that named no committers has every session in the repository looked at, then as before
  const anyone = report({ ...about, number: 4, commit_emails: [] });
  assert.equal((await call(tokens.ci, "PUT", "/prs", anyone)).body.attribution.now.agent_lines, 3);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 4 })).body.attribution.now.agent_lines, 3);
  // a cloud agent's commits are still known for what they are
  const cloud = report({ ...about, number: 5, commit_emails: ["noreply@anthropic.com"], head_ref: "claude/fix" });
  assert.deepEqual((await call(tokens.ci, "PUT", "/prs", cloud)).body.attribution.cloud, { agents: ["claude-code"], sessions: 0 });
  await db.query(`UPDATE pull_requests SET head_ref = 'fix' WHERE repo = $1 AND number = 5`, [repo]);
  assert.deepEqual((await call(tokens.admin, "POST", "/prs/match", { repo, number: 5 })).body.attribution.cloud, { agents: ["claude-code"], sessions: 0 });

  // who may, and what is asked for
  assert.equal((await call(tokens.ci, "POST", "/prs/match", { repo, number: 1 })).status, 403);
  assert.equal((await call(tokens.ann, "POST", "/prs/match", { repo, number: 1 })).status, 403);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 99 })).status, 404);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { number: 1 })).status, 400);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: "1" })).status, 400);
  // a number that is there and is none does not make it a request for all of the repository's
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: null })).status, 400);

  // with a key, what is kept cannot be made from an address without it, and says which key it was
  const keyed = createApp(db, { hashKey: "k".repeat(32) });
  const ask = async (to: typeof app, method: string, path: string, body: unknown, token = tokens.admin) => {
    const response = await to.request(`/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  assert.equal((await ask(keyed, "PUT", "/prs", report({ ...about, number: 6 }), tokens.ci)).status, 200);
  const [withKey] = await db.query<{ committers: unknown }>(`SELECT committers::text AS committers FROM pull_requests WHERE repo = $1 AND number = 6`, [repo]);
  assert.match(String(withKey!.committers), /^\["[0-9a-f]{8}\.[0-9a-f]{64}"\]$/);
  assert.notEqual(String(withKey!.committers).slice(11), String(kept!.committers).slice(2));
  assert.equal((await ask(keyed, "POST", "/prs/match", { repo, number: 6 })).body.attribution.now.agent_lines, 2);
  // kept with another key (here: none), it waits for a report
  assert.equal((await ask(keyed, "POST", "/prs/match", { repo, number: 1 })).status, 409);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 6 })).status, 409);
  // and matching the list's says so of each from then on: only the one kept with this key
  // is matched, and the one that named no committers, of which nothing is kept
  const mixed = await ask(keyed, "POST", "/prs/match", { repo });
  assert.deepEqual([mixed.body.matched, mixed.body.failed, mixed.body.remaining, mixed.body.needs_report], [2, 0, 0, 4]);
  assert.equal((await detail(1)).matchable, false);
  assert.equal((await detail(6)).matchable, true);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 2147483648 })).status, 400);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 2147483647 })).status, 404);
});

test("the pull requests the list's filters choose are matched again, some at a time", async () => {
  const repo = "github.com/acme/many";
  const count = MATCH_AT_ONCE + 3;
  for (let number = 1; number <= count; number += 1) {
    await call(tokens.ci, "PUT", "/prs", report({ repo, number, commit_emails: ["ann@example.com"], files: [file("b.ts", 900)] }));
  }
  await db.query(`UPDATE pull_requests SET committers = NULL WHERE repo = $1 AND number = 1`, [repo]);
  const s = session("s-many", "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [{ path: "b.ts", model: null, hashes: [h(900)] }]);
  s.session.repo.remote = repo;
  await call(tokens.ann, "PUT", "/sessions/m1/claude-code/s-many", s);

  const first = await call(tokens.admin, "POST", "/prs/match", { repo: "acme/many" });
  assert.equal(first.status, 200);
  assert.deepEqual(
    [first.body.matched, first.body.remaining, first.body.needs_report],
    [MATCH_AT_ONCE, 2, 1],
  );
  const second = await call(tokens.admin, "POST", "/prs/match", { repo: "acme/many", started: first.body.started });
  assert.deepEqual(
    [second.body.matched, second.body.remaining, second.body.needs_report, second.body.started],
    [2, 0, 1, first.body.started],
  );
  // all of them have the session's line now, but for the one that waits for a report
  const summary = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/many")).body.total;
  assert.deepEqual([summary.pulls, summary.agent_lines], [count, count - 1]);
  // none of them is merged
  const third = await call(tokens.admin, "POST", "/prs/match", { repo: "acme/many", state: "merged" });
  assert.deepEqual([third.body.matched, third.body.remaining], [0, 0]);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { state: "maybe" })).status, 400);
  // a body that cannot be read is not taken as one that asks for all of them
  assert.equal((await call(tokens.admin, "POST", "/prs/match")).status, 400);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", [])).status, 400);
  // nor is a filter that is not text taken as one that was left out
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo: 5 })).status, 400);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo: "acme/many", started: 5 })).status, 400);
  // a time still to come is taken as now, so the requests end: a new run, the rest left for its next
  const ahead = await call(tokens.admin, "POST", "/prs/match", { repo: "acme/many", started: "2999-01-01T00:00:00Z" });
  assert.deepEqual([ahead.status, ahead.body.matched, ahead.body.remaining], [200, MATCH_AT_ONCE, 2]);
  assert.ok(Date.parse(ahead.body.started) < Date.now() + 60_000);
});

const snap = (
  commits: number,
  lines: number,
  agent: number,
  sessions: { id: string; lines: number }[] = [],
  version: string | null = null,
) => ({
  commits,
  lines,
  agent_lines: agent,
  sessions: sessions.map((s) => ({ machine_id: "m1", source: "claude-code", session_id: s.id, lines: s.lines })),
  reporter_version: version,
});

test("the reason for a change is chosen in a fixed order", () => {
  const before = snap(1, 6, 4, [{ id: "s1", lines: 4 }], "0.1.0");
  assert.equal(historyChange(snap(1, 6, 4), null).reason, null);
  assert.equal(historyChange(snap(2, 8, 4, [{ id: "s1", lines: 4 }], "0.2.0"), before).reason, "1 new commit");
  assert.equal(historyChange(snap(4, 9, 5, [{ id: "s1", lines: 4 }, { id: "s2", lines: 1 }]), before).reason, "3 new commits");
  // no new commits: a session that arrived, with how far the agent lines moved
  assert.equal(
    historyChange(snap(1, 6, 21, [{ id: "s1", lines: 4 }, { id: "s2", lines: 17 }]), before).reason,
    "1 session uploaded since: +17 agent lines",
  );
  assert.equal(
    historyChange(snap(1, 6, 6, [{ id: "s1", lines: 4 }, { id: "s2", lines: 1 }, { id: "s3", lines: 1 }]), before).reason,
    "2 sessions uploaded since: +2 agent lines",
  );
  assert.equal(historyChange(snap(1, 6, 0, []), before).reason, "1 session no longer matched: -4 agent lines");
  assert.equal(
    historyChange(snap(1, 6, 0, [], "0.9.0"), { ...before, sessions: [
      { machine_id: "m1", source: "claude-code", session_id: "s1", lines: 2 },
      { machine_id: "m1", source: "claude-code", session_id: "s2", lines: 2 },
    ] }).reason,
    "2 sessions no longer matched: -4 agent lines",
  );
  // fewer commits, ahead of a session that arrived, as new commits are
  assert.equal(historyChange(snap(0, 6, 4, [{ id: "s1", lines: 4 }], "0.1.0"), before).reason, "1 commit removed");
  assert.equal(
    historyChange(snap(1, 8, 5, [{ id: "s1", lines: 4 }, { id: "s2", lines: 1 }], "0.1.0"), snap(3, 6, 4, [{ id: "s1", lines: 4 }], "0.1.0")).reason,
    "2 commits removed",
  );
  // same sessions, same commits, a newer Action, and the lines moved: the versions are named
  assert.equal(historyChange(snap(1, 7, 4, [{ id: "s1", lines: 4 }], "0.2.0"), before).reason, "Action 0.2.0, was 0.1.0");
  // a newer Action also wins when a session's line count changed with it
  assert.equal(historyChange(snap(1, 7, 5, [{ id: "s1", lines: 5 }], "0.2.0"), before).reason, "Action 0.2.0, was 0.1.0");
  // the one before named no version that can be read
  assert.equal(historyChange(snap(1, 7, 4, [{ id: "s1", lines: 4 }], "0.2.0"), { ...before, reporter_version: null }).reason, "Action 0.2.0");
  assert.equal(historyChange(snap(1, 7, 4, [{ id: "s1", lines: 4 }], "0.1.0"), before).reason, "matched again, nothing new");
  // an existing session whose line count changed is neither added nor gone
  const shifted = historyChange(snap(1, 6, 5, [{ id: "s1", lines: 5 }], "0.1.0"), before);
  assert.equal(shifted.reason, "1 session's lines changed: +1 agent lines");
  assert.deepEqual(shifted.sessions_changed, [
    { machine_id: "m1", source: "claude-code", session_id: "s1", lines: 5, lines_before: 4 },
  ]);
  const prior = snap(1, 6, 4, [{ id: "s1", lines: 3 }, { id: "s2", lines: 1 }], "0.1.0");
  assert.equal(
    historyChange(snap(1, 6, 6, [{ id: "s1", lines: 4 }, { id: "s2", lines: 2 }], "0.1.0"), prior).reason,
    "2 sessions' lines changed: +2 agent lines",
  );
});

test("a pull request keeps a history of its figures and says what moved them", async () => {
  const repo = "github.com/acme/history";
  const detail = async (number: number) =>
    (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(repo)}&number=${number}`)).body;
  const upload = (id: string, path: string, ...lines: number[]) => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T11:00:00Z", [
      { path, model: null, hashes: lines.map(h) },
    ]);
    s.session.repo.remote = repo;
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  const sent = (number: number, overrides: Record<string, unknown> = {}) =>
    call(tokens.ci, "PUT", "/prs", report({ repo, number, ...overrides }));

  // Two identical reports leave one row. A different event is not, by itself, a change.
  assert.equal((await sent(1, { files: [file("a.ts", 1, 2)] })).status, 200);
  assert.equal((await sent(1, { event: "synchronize", files: [file("a.ts", 1, 2)] })).status, 200);
  let page = await detail(1);
  assert.equal(page.history.length, 1);
  assert.equal(page.history[0].event, "opened");
  assert.equal(page.history[0].change.reason, null);
  assert.deepEqual([page.history[0].lines, page.history[0].agent_lines, page.history[0].commits], [2, 0, 1]);
  assert.deepEqual(page.history[0].sessions, []);

  // A session uploaded between reports matches it again: it is named, and the reason says so.
  // The next report finds nothing more.
  assert.equal((await upload("s-new", "a.ts", 1)).status, 200);
  assert.equal((await sent(1, { event: "synchronize", files: [file("a.ts", 1, 2)] })).status, 200);
  page = await detail(1);
  assert.equal(page.history.length, 2);
  const arrived = page.history[0];
  assert.equal(arrived.event, "match");
  assert.deepEqual(arrived.change.sessions_added.map((s: { session_id: string; lines: number }) => [s.session_id, s.lines]), [["s-new", 1]]);
  assert.equal(arrived.change.sessions_added[0].session.owner_email, "ann@example.com");
  assert.equal(arrived.change.reason, "1 session uploaded since: +1 agent lines");
  assert.deepEqual([arrived.change.agent_lines_before, arrived.agent_lines], [0, 1]);
  assert.deepEqual([arrived.change.lines_before, arrived.lines], [2, 2]);

  // More commits and more lines: the commits are the reason, ahead of anything else.
  assert.equal((await sent(1, { event: "synchronize", commits: 3, files: [file("a.ts", 1, 2, 3, 4)] })).status, 200);
  page = await detail(1);
  assert.equal(page.history[0].change.reason, "2 new commits");
  assert.deepEqual([page.history[0].change.commits_before, page.history[0].commits], [1, 3]);
  assert.deepEqual([page.history[0].change.lines_before, page.history[0].lines], [2, 4]);

  // A session deleted between reports is gone from the next one.
  await db.query(`DELETE FROM sessions WHERE session_id = 's-new' AND org_id = 'default'`);
  assert.equal((await sent(1, { event: "synchronize", commits: 3, files: [file("a.ts", 1, 2, 3, 4)] })).status, 200);
  page = await detail(1);
  assert.deepEqual(page.history[0].change.sessions_gone.map((s: { session_id: string; session: unknown }) => [s.session_id, s.session]), [["s-new", null]]);
  assert.equal(page.history[0].change.reason, "1 session no longer matched: -1 agent lines");

  // A newer Action that moves nothing else is its own row. The one before it keeps its version.
  assert.equal((await sent(2, {
    commits: 1, files: [file("b.ts", 10)], reporter: { name: "sessionly-action", version: "0.1.0" },
  })).status, 200);
  assert.equal((await sent(2, {
    event: "synchronize", commits: 1, files: [file("b.ts", 10)], reporter: { name: "sessionly-action", version: "0.2.0" },
  })).status, 200);
  page = await detail(2);
  assert.equal(page.history.length, 2);
  assert.equal(page.history[0].reporter_version, "0.2.0");
  assert.equal(page.history[0].change.reason, "Action 0.2.0, was 0.1.0");
  assert.deepEqual([page.history[0].lines, page.history[0].agent_lines], [1, 0]);
  assert.equal(page.history[1].reporter_version, "0.1.0");
  assert.equal(page.history[1].change.reason, null);
  // The same version again, with the same figures, adds nothing.
  assert.equal((await sent(2, {
    event: "synchronize", commits: 1, files: [file("b.ts", 10)], reporter: { name: "sessionly-action", version: "0.2.0" },
  })).status, 200);
  assert.equal((await detail(2)).history.length, 2);
  // The lines moved, and the version was already the current one: nothing new.
  assert.equal((await sent(2, {
    event: "synchronize", commits: 1, files: [file("b.ts", 10, 11)], reporter: { name: "sessionly-action", version: "0.2.0" },
  })).status, 200);
  page = await detail(2);
  assert.equal(page.history[0].change.reason, "matched again, nothing new");
  assert.equal(page.history[1].reporter_version, "0.2.0");
  // The lines moved with the version: that is the reason.
  assert.equal((await sent(2, {
    event: "synchronize", commits: 1, files: [file("b.ts", 10, 11, 12)], reporter: { name: "sessionly-action", version: "0.3.0" },
  })).status, 200);
  page = await detail(2);
  assert.equal(page.history[0].change.reason, "Action 0.3.0, was 0.2.0");
  assert.equal(page.history[0].reporter_version, "0.3.0");
  assert.equal(page.history[1].reporter_version, "0.2.0");

  // A session that arrives after the last report is a match, not a new report.
  assert.equal((await sent(3, { event: "closed", state: "merged", files: [file("c.ts", 20, 21)] })).status, 200);
  assert.equal((await upload("s-match", "c.ts", 20)).status, 200);
  const matched = await call(tokens.admin, "POST", "/prs/match", { repo, number: 3 });
  assert.equal(matched.status, 200);
  page = await detail(3);
  assert.equal(page.history.length, 2);
  assert.equal(page.history[0].event, "match");
  assert.deepEqual(page.history[0].change.sessions_added.map((s: { session_id: string }) => s.session_id), ["s-match"]);
  assert.equal(page.history[0].change.reason, "1 session uploaded since: +1 agent lines");
  assert.equal(page.history[1].event, "closed");

  // The 51st change drops the oldest row. Fifty are kept, the latest first.
  for (let i = 1; i <= 51; i++) {
    const lines = Array.from({ length: i }, (_, n) => 1000 + n);
    assert.equal((await sent(4, { commits: i, event: i === 1 ? "opened" : "synchronize", files: [file("d.ts", ...lines)] })).status, 200);
  }
  page = await detail(4);
  assert.equal(page.history.length, 50);
  assert.equal(page.history.some((row: { commits: number }) => row.commits === 1), false);
  assert.equal(page.history[0].commits, 51);
  assert.equal(page.history[49].commits, 2);
  assert.equal(page.history[0].change.reason, "1 new commit");

  // A session already matched, whose line count grew, says so.
  assert.equal((await sent(5, { files: [file("e.ts", 30, 31)] })).status, 200);
  assert.equal((await upload("s-grow", "e.ts", 30)).status, 200);
  // a report between the two uploads, or both would be told in one row of matching again
  assert.equal((await sent(5, { event: "synchronize", commits: 2, files: [file("e.ts", 30, 31)] })).status, 200);
  assert.equal((await upload("s-grow", "e.ts", 30, 31)).status, 200);
  assert.equal((await sent(5, { event: "synchronize", commits: 2, files: [file("e.ts", 30, 31)] })).status, 200);
  page = await detail(5);
  assert.equal(page.history[0].change.reason, "1 session's lines changed: +1 agent lines");
  assert.deepEqual(
    page.history[0].change.sessions_changed.map((s: { session_id: string; lines: number; lines_before: number }) => [s.session_id, s.lines_before, s.lines]),
    [["s-grow", 1, 2]],
  );
  assert.equal(page.history[0].change.sessions_added.length, 0);
  assert.equal(page.history[0].change.sessions_gone.length, 0);

  // A rebase that drops commits says so, when nothing else on the ladder moved.
  assert.equal((await sent(6, { commits: 4, files: [file("f.ts", 40)] })).status, 200);
  assert.equal((await sent(6, { event: "synchronize", commits: 2, files: [file("f.ts", 40)] })).status, 200);
  page = await detail(6);
  assert.equal(page.history[0].change.reason, "2 commits removed");
  assert.deepEqual([page.history[0].change.commits_before, page.history[0].commits], [4, 2]);
});

test("two reports of a new pull request at once keep one history row when the figures match", async () => {
  const repo = "github.com/acme/history-once";
  const detail = async (number: number) =>
    (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(repo)}&number=${number}`)).body;
  const same = report({ repo, number: 1, files: [file("a.ts", 1, 2)] });
  const [a, b] = await Promise.all([call(tokens.ci, "PUT", "/prs", same), call(tokens.ci, "PUT", "/prs", same)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal((await detail(1)).history.length, 1);

  const [c, d] = await Promise.all([
    call(tokens.ci, "PUT", "/prs", report({ repo, number: 2, commits: 1, files: [file("b.ts", 1)] })),
    call(tokens.ci, "PUT", "/prs", report({ repo, number: 2, commits: 2, event: "synchronize", files: [file("b.ts", 1, 2)] })),
  ]);
  assert.equal(c.status, 200);
  assert.equal(d.status, 200);
  const both = await detail(2);
  assert.deepEqual(both.history.map((row: { commits: number }) => row.commits).sort((x: number, y: number) => x - y), [1, 2]);
});

test("another organisation's history is not visible", async () => {
  await newOrg(db, "org-hist", "History");
  const ci = await tokenFor(db, { email: "ci@hist.example", role: "ci" }, "org-hist");
  const admin = await tokenFor(db, { email: "boss@hist.example", role: "admin" }, "org-hist");
  const repo = "github.com/hist/app";
  assert.equal((await call(ci, "PUT", "/prs", report({ repo, number: 1, files: [file("a.ts", 1)] }))).status, 200);
  const theirs = await call(admin, "GET", `/prs/detail?repo=${encodeURIComponent(repo)}&number=1`);
  assert.equal(theirs.status, 200);
  assert.equal(theirs.body.history.length, 1);

  // The default organisation is told nothing of it, by the API or by a query with no filter.
  assert.equal((await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(repo)}&number=1`)).status, 404);
  await db.asOrg("default", async (scoped) => {
    const rows = await scoped.query<{ repo: string }>(`SELECT repo FROM pull_request_reports`);
    assert.equal(rows.some((row) => row.repo === repo), false);
    assert.ok(rows.length > 0);
  });
  // Writing a row into the other organisation is refused.
  await assert.rejects(
    db.asOrg("default", (scoped) =>
      scoped.query(
        `INSERT INTO pull_request_reports (org_id, repo, number, event, commits, lines, agent_lines, sessions)
         VALUES ('org-hist', $1, 1, 'manual', 1, 1, 0, '[]')`,
        [repo],
      ),
    ),
    /row-level security/,
  );
  // And that organisation sees its own, and only its own.
  const [seen] = await db.asOrg("org-hist", (scoped) => scoped.query<{ n: unknown }>(`SELECT count(*) AS n FROM pull_request_reports`));
  const [all] = await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM pull_request_reports WHERE org_id = 'org-hist'`);
  const [others] = await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM pull_request_reports WHERE org_id <> 'org-hist'`);
  assert.equal(Number(seen?.n), Number(all?.n));
  assert.equal(Number(seen?.n), 1);
  assert.ok(Number(others?.n) > 0);
});

test("what was spent on a pull request: its sessions' cost, split by the lines each contributed to it", async () => {
  const repo = "github.com/acme/cost";
  const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
  const upload = (id: string, path: string, numbers: number[], cost: unknown, remote = repo) => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", [{ path, model: null, hashes: numbers.map(h) }]);
    s.session.repo.remote = remote;
    if (cost) (s.session as Record<string, unknown>).cost = cost;
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  const detail = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}&number=${number}`)).body;
  const none = { sessions_without_cost: 0, sessions_with_cost_partial: 0, sessions_unshared: 0, sessions_unshared_for_good: 0, sessions_uncounted: 0 };

  // one session of a hundred lines: forty went into one pull request, ten into another, fifty into neither.
  // All of what it cost is theirs, four to one: the fifty that got nowhere were paid for on the way to these
  assert.equal((await upload("c-wide", "c.ts", range(1000, 100), { total_usd: 10, source: "recorded" })).status, 200);
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 1, files: [file("c.ts", ...range(1000, 40), 5000)] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 2, event: "synchronize", files: [file("c.ts", ...range(1040, 10))] }));
  const a = await detail(1);
  assert.deepEqual(a.cost, { usd: 8, estimated: false, sessions: 1, ...none, per_agent_line_usd: 0.2, opened_usd: 8, opened_is_floor: false, opened_estimated: false, opened_surviving_lines: 40, per_surviving_line_usd: 0.2, per_surviving_line_is_floor: false });
  assert.deepEqual(
    [a.sessions[0].lines, a.sessions[0].contributed_lines, a.sessions[0].hashed_lines, a.sessions[0].cost_share_usd, a.sessions[0].session.cost_usd],
    [40, 40, 100, 8, 10],
  );
  // not seen from the start: what a line that survived cost is not known, what one that is there cost is
  const b = await detail(2);
  assert.deepEqual([b.cost.usd, b.cost.opened_usd, b.cost.per_agent_line_usd, b.cost.per_surviving_line_usd], [2, null, 0.2, null]);
  // review takes half of them out: what was spent on it was spent, and the lines that are left cost twice as much each
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 1, event: "closed", state: "merged", files: [file("c.ts", ...range(1000, 20), 5000)] }));
  const reviewed = await detail(1);
  assert.deepEqual(reviewed.cost, { usd: 8, estimated: false, sessions: 1, ...none, per_agent_line_usd: 0.4, opened_usd: 8, opened_is_floor: false, opened_estimated: false, opened_surviving_lines: 20, per_surviving_line_usd: 0.4, per_surviving_line_is_floor: false });
  assert.deepEqual([reviewed.sessions[0].lines, reviewed.sessions[0].contributed_lines, reviewed.sessions[0].cost_share_usd], [20, 40, 8]);
  // and the other pull request's share is what it was
  assert.equal((await detail(2)).cost.usd, 2);

  // all of a session's lines in one pull request: its cost is the pull request's, estimated as it is
  await upload("c-whole", "d.ts", range(2000, 5), { total_usd: 2, source: "estimated" });
  // a session with no cost figure, and one taken back since: the cost is the others', and is said to be a floor
  await upload("c-none", "e.ts", range(3000, 3), null);
  await upload("c-gone", "f.ts", range(4000, 2), { total_usd: 50, source: "recorded" });
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 3, files: [file("d.ts", ...range(2000, 5)), file("e.ts", ...range(3000, 3)), file("f.ts", ...range(4000, 2))] }));
  assert.equal((await detail(3)).cost.usd, 52);
  assert.equal((await call(tokens.ann, "DELETE", "/sessions/m1/claude-code/c-gone")).status, 200);
  const c = await detail(3);
  // what a line cost is said of the lines that have a cost: five of the ten, and so is what one that
  // survived cost, which is then no floor. What it was opened with cost is what is known of it, and is
  assert.deepEqual(c.cost, { usd: 2, estimated: true, sessions: 3, ...none, sessions_without_cost: 2, per_agent_line_usd: 0.4, opened_usd: 2, opened_is_floor: true, opened_estimated: true, opened_surviving_lines: 10, per_surviving_line_usd: 0.4, per_surviving_line_is_floor: false });
  // the lines of the one taken back are not kept past it, nor is what it was charged; that it had two is
  const kept = await db.query(`SELECT session_id, lines, matched IS NULL AND contributed IS NULL AS forgotten, charged_usd FROM pull_sessions WHERE repo = $1 AND number = 3 ORDER BY session_id`, [repo]);
  assert.deepEqual(kept.map((row) => [row.session_id, Number(row.lines), row.forgotten, row.charged_usd]), [["c-gone", 2, true, null], ["c-none", 3, false, null], ["c-whole", 5, false, 2]]);
  // and it is not then taken to be charged another way, to be charged again
  const [unweighed] = await db.query(`SELECT count(*) AS n FROM pull_sessions s JOIN pull_requests r USING (org_id, repo, number) WHERE s.repo = $1 AND (${UNWEIGHED})`, [repo]);
  assert.equal(Number(unweighed!.n), 0);
  const shares = Object.fromEntries(c.sessions.map((s: any) => [s.session_id, [s.hashed_lines, s.cost_share_usd]]));
  assert.deepEqual(shares, { "c-whole": [5, 2], "c-none": [3, null], "c-gone": [null, null] });

  // one with no session at all has no cost, which is not a cost of nothing
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 4, files: [file("g.ts", 6000)] }));
  assert.deepEqual((await detail(4)).cost, { usd: null, estimated: false, sessions: 0, ...none, per_agent_line_usd: null, opened_usd: null, opened_is_floor: false, opened_estimated: false, opened_surviving_lines: null, per_surviving_line_usd: null, per_surviving_line_is_floor: false });

  // the list says the same of each as its page, and the summary is their sum
  const list = (await call(tokens.admin, "GET", "/prs?repo=acme/cost")).body.pulls;
  for (const row of list) assert.deepEqual(row.cost, (await detail(row.number)).cost, `#${row.number}`);
  const total = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost")).body.total;
  assert.deepEqual(
    [total.cost_usd, total.cost_estimated, total.pulls_with_cost_missing],
    [list.reduce((sum: number, row: any) => sum + (row.cost.usd ?? 0), 0), true, 1],
  );
  assert.equal(total.cost_usd, 12);
  // of those seen from the start: the eight dollars #1 was opened for and the two known of #3's, for the 30
  // lines that survived, of which 25 are of a session with a cost: #3's five with one. Those without a cost
  // are left out of both sides, so it is no floor: none of the sessions with a cost leaves requests out.
  // What the summary says a surviving line cost is those costs over those lines, as each page has them
  assert.deepEqual([total.agent_lines_surviving, total.agent_lines_surviving_once], [30, 25]);
  assert.deepEqual([total.per_surviving_line_usd, total.per_surviving_line_is_floor, total.per_surviving_line_estimated], [0.4, false, true]);
  assert.equal(total.per_surviving_line_usd, (reviewed.cost.opened_usd + c.cost.opened_usd) / total.agent_lines_surviving_once);

  // the same lines in two pull requests (a release of what the first brought): the session is counted once,
  // in the first. Six dollars for its ten lines there, sixty cents a line, and all of them survived; the
  // later one has nothing that is new in it, and is charged nothing
  await upload("c-twice", "h.ts", range(7000, 10), { total_usd: 6, source: "recorded" });
  for (const number of [5, 6]) await call(tokens.ci, "PUT", "/prs", report({ repo, number, files: [file("h.ts", ...range(7000, 10))] }));
  const twice = async (number: number) => {
    const { cost, sessions } = await detail(number);
    return [cost.usd, cost.per_agent_line_usd, sessions[0].cost_share_usd, cost.opened_usd, cost.per_surviving_line_usd];
  };
  assert.deepEqual(await twice(5), [6, 0.6, 6, 6, 0.6]);
  assert.deepEqual(await twice(6), [0, null, 0, 0, null]);
  assert.equal((await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost")).body.total.cost_usd, 18);
  // a push that takes them out of either moves nothing: it was opened with them, and is charged as it was
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 6, event: "synchronize", files: [file("h.ts", 7999)] }));
  assert.deepEqual([(await detail(5)).cost.usd, (await detail(6)).cost.usd, (await detail(6)).cost.per_surviving_line_usd], [6, 0, null]);
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 5, event: "synchronize", files: [file("h.ts", 7998)] }));
  assert.deepEqual([(await detail(5)).cost.usd, (await detail(6)).cost.usd], [6, 0]);

  // a session stored again with another cost: its pull requests are charged again, as they were split
  assert.equal((await upload("c-wide", "c.ts", [], { total_usd: 9, source: "recorded" })).status, 200);
  assert.deepEqual([(await detail(1)).cost.usd, (await detail(2)).cost.usd], [7.2, 1.8]);
  assert.equal((await detail(1)).sessions[0].hashed_lines, 0);

  // ten of a session's thirty lines, the same ten in two pull requests: all it cost in the first
  await upload("c-part", "i.ts", range(8000, 30), { total_usd: 30, source: "recorded" });
  for (const number of [7, 8]) await call(tokens.ci, "PUT", "/prs", report({ repo, number, files: [file("i.ts", ...range(8000, 10))] }));
  assert.deepEqual([(await detail(7)).cost.usd, (await detail(8)).cost.usd], [30, 0]);
  // a third, with ten others of its lines, that is closed without merging takes its share as they do: its money did not get merged
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 9, event: "closed", state: "closed", files: [file("i.ts", ...range(8010, 10))] }));
  assert.deepEqual([(await detail(7)).cost.usd, (await detail(8)).cost.usd, (await detail(9)).cost.usd], [15, 0, 15]);
  // and one of the two closing so moves no charge
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 8, event: "closed", state: "closed", files: [file("i.ts", ...range(8000, 10))] }));
  assert.deepEqual([(await detail(7)).cost.usd, (await detail(8)).cost.usd, (await detail(9)).cost.usd], [15, 0, 15]);

  // the total leaves out the ones closed without merging; asked for alone, they are summed
  const all = (await call(tokens.admin, "GET", "/prs?repo=acme/cost&limit=500")).body.pulls;
  const sum = (rows: any[]) => Math.round(rows.reduce((n: number, row: any) => n + (row.cost?.usd ?? 0), 0) * 1e6) / 1e6;
  assert.deepEqual(all.filter((row: any) => row.state === "closed").map((row: any) => row.number).sort(), [8, 9]);
  assert.equal((await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost")).body.total.cost_usd, sum(all.filter((row: any) => row.state !== "closed")));
  assert.equal((await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost&state=closed")).body.total.cost_usd, sum(all.filter((row: any) => row.state === "closed")));
  assert.equal((await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost&state=closed")).body.total.cost_usd, 15);

  // the summary says how many closed unmerged ones with a cost it leaves out
  const leftOut = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost")).body.total.pulls_closed_with_cost;
  assert.equal(leftOut, 2);

  // a cost that leaves requests out is a floor, and the summary counts its pull request as one
  const before = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost")).body.total.pulls_with_cost_missing;
  await upload("c-partial", "j.ts", range(9000, 4), { total_usd: 1, source: "partial_estimate", unpriced_requests: 3 });
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 10, files: [file("j.ts", ...range(9000, 4))] }));
  const partial = (await detail(10)).cost;
  assert.deepEqual([partial.usd, partial.estimated, partial.sessions_without_cost, partial.sessions_with_cost_partial], [1, true, 0, 1]);
  assert.equal((await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost")).body.total.pulls_with_cost_missing, before + 1);
  // a recorded total with an estimate beside it that leaves requests out: its session says how many, so its page says at least
  await upload("c-both", "m.ts", range(9700, 4), { total_usd: 10, source: "recorded_and_estimated", unpriced_requests: 2 });
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 12, files: [file("m.ts", ...range(9700, 4))] }));
  const both = (await detail(12)).sessions[0].session;
  assert.deepEqual([both.cost_usd, both.cost_source, both.unpriced_requests], [10, "recorded_and_estimated", 2]);
  assert.equal((await detail(10)).sessions[0].session.unpriced_requests, 3);

  // a session that only pushed review fixes is in what was spent, and not in what the first version cost
  await upload("c-lost", "k.ts", range(9500, 4), { total_usd: 4, source: "recorded" }, `${repo}-2`);
  await upload("c-kept", "l.ts", range(9600, 4), { total_usd: 4, source: "recorded" }, `${repo}-2`);
  await call(tokens.ci, "PUT", "/prs", report({ repo: `${repo}-2`, number: 1, files: [file("k.ts", ...range(9500, 4))] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: `${repo}-2`, number: 1, event: "synchronize", files: [file("k.ts", 9500), file("l.ts", ...range(9600, 4))] }));
  const lost = (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}-2&number=1`)).body.cost;
  // eight dollars for the five agent lines it has now; opened for four, with four lines of which one is left
  assert.deepEqual([lost.usd, lost.per_agent_line_usd, lost.opened_usd, lost.per_surviving_line_usd], [8, 1.6, 4, 4]);
  await call(tokens.ci, "PUT", "/prs", report({ repo: `${repo}-2`, number: 1, event: "synchronize", files: [file("l.ts", ...range(9600, 4))] }));
  const gone = (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}-2&number=1`)).body.cost;
  // every line it was opened with went in review: the four dollars were spent, and no line survived to divide them by
  assert.deepEqual([gone.usd, gone.opened_usd, gone.opened_surviving_lines, gone.per_surviving_line_usd], [8, 4, 0, null]);
  // and when review leaves no agent line at all, both sessions are still charged, and still on its page
  await call(tokens.ci, "PUT", "/prs", report({ repo: `${repo}-2`, number: 1, event: "synchronize", files: [file("z.ts", 1)] }));
  const bare = (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}-2&number=1`)).body;
  assert.deepEqual([bare.cost.usd, bare.cost.sessions, bare.cost.opened_usd, bare.cost.per_agent_line_usd], [8, 2, 4, null]);
  assert.deepEqual(
    bare.sessions.map((s: any) => [s.session_id, s.lines, s.contributed_lines, s.cost_share_usd]),
    [["c-kept", 0, 4, 4], ["c-lost", 0, 4, 4]],
  );
  // its history names the sessions with lines in it, as it did
  assert.deepEqual(bare.history[0].sessions, []);
  await upload("c-fine", "m.ts", range(9700, 4), { total_usd: 2, source: "recorded" }, `${repo}-2`);
  await call(tokens.ci, "PUT", "/prs", report({ repo: `${repo}-2`, number: 2, files: [file("m.ts", ...range(9700, 4))] }));
  // four dollars of lines that are gone and two of lines that stayed, for the four that stayed
  assert.equal((await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost-2")).body.total.per_surviving_line_usd, 1.5);

  // lines that moved from one pull request to another were opened in both, and are paid for once
  const moved = `${repo}-3`;
  await upload("c-moved", "n.ts", range(9800, 10), { total_usd: 10, source: "recorded" }, moved);
  await call(tokens.ci, "PUT", "/prs", report({ repo: moved, number: 1, files: [file("n.ts", ...range(9800, 10))] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: moved, number: 1, event: "synchronize", files: [file("z.ts", 1)] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: moved, number: 2, files: [file("n.ts", ...range(9800, 10))] }));
  const opened = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${moved}&number=${number}`)).body.cost.opened_usd;
  assert.deepEqual([await opened(1), await opened(2)], [10, 0]);
  // the ten that survived in the second were paid for in the first: of what one cost, the second says nothing
  assert.equal((await call(tokens.admin, "GET", `/prs/detail?repo=${moved}&number=2`)).body.cost.per_surviving_line_usd, null);
  // between them, ten dollars for the ten lines that survived, though in the second only
  const movedTotal = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost-3")).body.total;
  assert.deepEqual([movedTotal.cost_usd, movedTotal.per_surviving_line_usd, movedTotal.agent_lines_surviving_once], [10, 1, 10]);

  // one not seen from the start (a release of what was merged) is charged for what is new in it: nothing.
  // Each line was paid for in the one opened with them, and survives there
  const released = `${repo}-4`;
  await upload("c-released", "o.ts", range(9900, 10), { total_usd: 10, source: "recorded" }, released);
  await call(tokens.ci, "PUT", "/prs", report({ repo: released, number: 1, files: [file("o.ts", ...range(9900, 10))] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: released, number: 2, event: "synchronize", files: [file("o.ts", ...range(9900, 10))] }));
  const of = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${released}&number=${number}`)).body.cost;
  assert.deepEqual([(await of(1)).usd, (await of(1)).opened_usd, (await of(1)).per_surviving_line_usd], [10, 10, 1]);
  assert.deepEqual([(await of(2)).usd, (await of(2)).opened_usd], [0, null]);
  const releasedTotal = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/cost-4")).body.total;
  assert.deepEqual([releasedTotal.cost_usd, releasedTotal.per_surviving_line_usd, releasedTotal.agent_lines_surviving_once], [10, 1, 10]);

  // a session taken back and sent again: the pull request from before is matched again as it arrives, so which of
  // its lines it has is known once more, and a new one with the same lines has nothing new in it for sure
  await upload("c-gone", "f.ts", range(4000, 2), { total_usd: 50, source: "recorded" });
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 11, files: [file("f.ts", ...range(4000, 2))] }));
  const three = (await detail(3)).cost;
  assert.deepEqual([three.usd, three.sessions_unshared, three.sessions_unshared_for_good], [52, 0, 0]);
  const eleven = await detail(11);
  assert.deepEqual([eleven.cost.usd, eleven.cost.estimated, eleven.cost.sessions_unshared], [0, false, 0]);
  assert.deepEqual([eleven.cost.opened_usd, eleven.cost.opened_estimated], [0, false]);
  assert.deepEqual([eleven.sessions[0].cost_share_usd, eleven.sessions[0].unshared, eleven.sessions[0].uncounted], [0, false, false]);
});

test("a line opened in two pull requests survives once between them, wherever it ended up", async () => {
  const repo = "github.com/acme/halves";
  const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
  const upload = (id: string, path: string, numbers: number[], usd: number, remote = repo) => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", [{ path, model: null, hashes: numbers.map(h) }]);
    s.session.repo.remote = remote;
    (s.session as Record<string, unknown>).cost = { total_usd: usd, source: "recorded" };
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  const cost = async (number: number, remote = repo) => (await call(tokens.admin, "GET", `/prs/detail?repo=${remote}&number=${number}`)).body.cost;
  const summary = async (query: string) => (await call(tokens.admin, "GET", `/prs/summary?${query}`)).body.total;

  // ten lines for six dollars, both pull requests opened with all of them: the six dollars and the ten lines are the first one's
  assert.equal((await upload("c-halves", "a.ts", range(100, 10), 6)).status, 200);
  for (const number of [1, 2]) await call(tokens.ci, "PUT", "/prs", report({ repo, number, files: [file("a.ts", ...range(100, 10))] }));
  // review leaves four in the first, merged; the second keeps all ten. Each line was paid for in the
  // first, and survives in the second: the session paid six dollars for ten lines that survived
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 1, event: "closed", state: "merged", files: [file("a.ts", ...range(100, 4))] }));
  const one = await cost(1);
  assert.deepEqual([one.opened_usd, one.per_surviving_line_usd], [6, 0.6]);
  // the summary of it alone says the same: the ten are its own
  const merged = await summary("repo=acme/halves&state=merged");
  assert.deepEqual([merged.per_surviving_line_usd, merged.agent_lines_surviving, merged.agent_lines_surviving_once], [0.6, 4, 10]);

  // of both: each line once between them
  const two = await cost(2);
  assert.deepEqual([two.opened_usd, two.per_surviving_line_usd], [0, null]);
  const both = await summary("repo=acme/halves");
  assert.deepEqual([both.agent_lines_surviving, both.agent_lines_surviving_once, both.per_surviving_line_usd], [14, 10, 0.6]);

  // a pull request with lines of its own: whole lines, the same on its page and in the summary
  const solo = `${repo}-solo`;
  await upload("c-solo", "b.ts", range(200, 8), 4, solo);
  await call(tokens.ci, "PUT", "/prs", report({ repo: solo, number: 1, files: [file("b.ts", ...range(200, 8))] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: solo, number: 1, event: "synchronize", files: [file("b.ts", ...range(200, 5))] }));
  const own = await cost(1, solo);
  assert.deepEqual([own.opened_usd, own.per_surviving_line_usd], [4, 0.8]);
  const whole = await summary("repo=acme/halves-solo");
  assert.deepEqual([whole.per_surviving_line_usd, whole.agent_lines_surviving, whole.agent_lines_surviving_once], [0.8, 5, 5]);

  // kept before which lines survived was: as many of its lines as of all of them survived there, until weighed again
  await db.query(`UPDATE pull_sessions SET opened_kept = NULL WHERE repo = $1`, [repo]);
  assert.equal((await cost(1)).per_surviving_line_usd, 1.5);
  // which the server does once, as it starts, a batch at a time, and matching again does too
  const weighAll = async (atOnce?: number) => {
    let batches = 0;
    let after: SessionAt | null = null;
    while ((after = await db.asOrg(DEFAULT_ORG, (tx) => weighKeptSome(tx, after, atOnce)))) batches += 1;
    return batches;
  };
  assert.equal(await weighAll(), 1);
  assert.equal(await weighAll(), 0);
  // one charged another way than now (before the way was kept, or as it was before it changed) is
  // charged again, once
  const [charged] = await db.query(`SELECT session_id, charged_usd FROM pull_sessions WHERE repo = $1 AND number = 1 AND charged_usd IS NOT NULL LIMIT 1`, [repo]);
  await db.query(`UPDATE pull_sessions SET charged_usd = 999, charged_as = NULL WHERE repo = $1 AND number = 1 AND session_id = $2`, [repo, charged!.session_id]);
  assert.equal(await weighAll(), 1);
  assert.equal(await weighAll(), 0);
  const [again] = await db.query(`SELECT charged_usd, charged_as FROM pull_sessions WHERE repo = $1 AND number = 1 AND session_id = $2`, [repo, charged!.session_id]);
  assert.deepEqual([Number(again!.charged_usd), Number(again!.charged_as)], [Number(charged!.charged_usd), CHARGED_AS]);
  // and one a server from before charged again its own way since: what it came to is not what this one's did
  await db.query(`UPDATE pull_sessions SET charged_usd = 999 WHERE repo = $1 AND number = 1 AND session_id = $2`, [repo, charged!.session_id]);
  assert.equal(await weighAll(), 1);
  assert.equal(await weighAll(), 0);
  const [back] = await db.query(`SELECT charged_usd, charged_as_usd FROM pull_sessions WHERE repo = $1 AND number = 1 AND session_id = $2`, [repo, charged!.session_id]);
  assert.deepEqual([Number(back!.charged_usd), Number(back!.charged_as_usd)], [Number(charged!.charged_usd), Number(charged!.charged_usd)]);
  // one charged by a later way is left as it is: a server from before does not go through it again,
  // even where that one was charged again since by a server from before that
  await db.query(`UPDATE pull_sessions SET charged_as = $3, charged_usd = 999 WHERE repo = $1 AND number = 1 AND session_id = $2`, [repo, charged!.session_id, CHARGED_AS + 1]);
  assert.equal(await weighAll(), 0);
  // and where it charges it again itself, it leaves the way and what that came to, for the later one to find
  await db.asOrg(DEFAULT_ORG, async (tx) => {
    await holdPullSessions(tx);
    await chargeAgain(tx, [{ machine_id: "m1", source: "claude-code", session_id: String(charged!.session_id) }]);
  });
  const [later] = await db.query(`SELECT charged_usd, charged_as, charged_as_usd FROM pull_sessions WHERE repo = $1 AND number = 1 AND session_id = $2`, [repo, charged!.session_id]);
  assert.deepEqual([Number(later!.charged_usd), Number(later!.charged_as), Number(later!.charged_as_usd)], [Number(charged!.charged_usd), CHARGED_AS + 1, Number(charged!.charged_usd)]);
  await db.query(`UPDATE pull_sessions SET charged_as = $3 WHERE repo = $1 AND number = 1 AND session_id = $2`, [repo, charged!.session_id, CHARGED_AS]);
  // and all of a repository's charged the way before, the ones charged nothing too, are charged again once
  await db.query(`UPDATE pull_sessions SET charged_as = 1 WHERE repo = $1`, [repo]);
  assert.equal(await weighAll(), 1);
  assert.equal(await weighAll(), 0);
  assert.deepEqual([(await cost(1)).per_surviving_line_usd, (await cost(2)).per_surviving_line_usd], [0.6, null]);
  await db.query(`UPDATE pull_sessions SET opened_kept = NULL WHERE repo = $1 AND number = 2`, [repo]);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 2 })).status, 200);
  const [weighed] = await db.query(`SELECT opened_kept FROM pull_sessions WHERE repo = $1 AND number = 2`, [repo]);
  assert.notEqual(weighed!.opened_kept, null);
  assert.equal(Number(weighed!.opened_kept), 0);

  // a pull request not seen from the start (a release of what was merged) keeps lines that went in
  // review elsewhere: they did not survive there, and it is never weighed for it
  const release = `${repo}-release`;
  await upload("c-release", "r.ts", range(300, 4), 4, release);
  await call(tokens.ci, "PUT", "/prs", report({ repo: release, number: 1, files: [file("r.ts", ...range(300, 4))] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: release, number: 1, event: "synchronize", files: [file("r.ts", ...range(300, 2))] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: release, number: 2, event: "synchronize", files: [file("r.ts", ...range(300, 4))] }));
  assert.equal((await cost(1, release)).per_surviving_line_usd, 2);
  const unweighed = await db.query(`SELECT number FROM pull_sessions WHERE repo = $1 AND opened_kept IS NULL`, [release]);
  assert.deepEqual(unweighed.map((row) => Number(row.number)), [2]);
  assert.equal(await weighAll(), 0);

  // opened by one with a cost and one without, review keeps only the second's: what survived is not said
  // to be nothing, and no cost per surviving line is made up of the other's lines
  const mixed = `${repo}-mixed`;
  await upload("c-paid", "p.ts", range(400, 5), 5, mixed);
  const free = session("c-free", "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", [{ path: "q.ts", model: null, hashes: range(500, 5).map(h) }]);
  free.session.repo.remote = mixed;
  await call(tokens.ann, "PUT", "/sessions/m1/claude-code/c-free", free);
  await call(tokens.ci, "PUT", "/prs", report({ repo: mixed, number: 1, files: [file("p.ts", ...range(400, 5)), file("q.ts", ...range(500, 5))] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: mixed, number: 1, event: "synchronize", files: [file("q.ts", ...range(500, 5))] }));
  const paid = await cost(1, mixed);
  assert.deepEqual([paid.opened_usd, paid.opened_is_floor, paid.opened_surviving_lines, paid.per_surviving_line_usd], [5, true, 5, null]);

  // two with a cost, one kept before which of its lines survived was: of the lines that survived, those of the
  // other one are not taken to be its. The other's four survived and its own none: eight dollars for four lines
  await upload("c-old", "c.ts", range(600, 4), 4, mixed);
  await upload("c-new", "d.ts", range(700, 4), 4, mixed);
  await call(tokens.ci, "PUT", "/prs", report({ repo: mixed, number: 2, files: [file("c.ts", ...range(600, 4)), file("d.ts", ...range(700, 4))] }));
  await call(tokens.ci, "PUT", "/prs", report({ repo: mixed, number: 2, event: "synchronize", files: [file("d.ts", ...range(700, 4))] }));
  assert.equal((await cost(2, mixed)).per_surviving_line_usd, 2);
  await db.query(`UPDATE pull_sessions SET opened_kept = NULL, opened_here = NULL WHERE session_id = 'c-old'`);
  assert.equal((await cost(2, mixed)).per_surviving_line_usd, 2);

  // one that weighing leaves as it was does not keep the ones after it from being weighed, nor is met again
  await db.query(`UPDATE pull_sessions SET opened_kept = NULL, opened_lines = NULL WHERE session_id = 'c-halves'`);
  await db.query(`UPDATE pull_sessions SET opened_kept = NULL WHERE session_id = 'c-solo'`);
  await weighAll(1);
  const after = await db.query(`SELECT session_id, opened_kept FROM pull_sessions WHERE session_id IN ('c-old', 'c-solo') ORDER BY session_id`);
  assert.deepEqual(after.map((row) => [row.session_id, Number(row.opened_kept)]), [["c-old", 0], ["c-solo", 5]]);
  // the hour's looking for those a server from before charged again passes over one that weighing
  // leaves as it was (what it opened with not kept): it would be met every hour
  await db.query(`UPDATE pull_sessions SET charged_usd = 999 WHERE session_id = 'c-solo'`);
  const recharge = async () => {
    let batches = 0;
    let next: SessionAt | null = null;
    while ((next = await db.asOrg(DEFAULT_ORG, (tx): Promise<SessionAt | null> => weighKeptSome(tx, next, 1, UNCHARGED)))) batches += 1;
    return batches;
  };
  assert.equal(await recharge(), 1);
  assert.equal(await recharge(), 0);
  const stuck = await db.query(`SELECT DISTINCT s.session_id FROM pull_sessions s JOIN pull_requests r USING (org_id, repo, number) WHERE ${UNWEIGHED}`);
  assert.deepEqual(stuck.map((row) => row.session_id), ["c-halves"]);
});

test("a session's cost is split between the pull requests it has lines in by what it contributed to each", () => {
  const lines = (path: string, ...numbers: number[]) => ({ [path]: numbers.map(h) });
  const row = (head_ref: string | null, contributed: Record<string, string[]> | null, count = 0, base_ref: string | null = null) => ({
    head_ref,
    base_ref,
    lines: contributed ? Object.values(contributed).flat().length : count,
    contributed,
  });
  const usd = (charged: (number | null)[]) => charged.map((one) => one && Math.round(one * 1e6) / 1e6);
  const whole = { cost_usd: 10, by_branch: null };
  // no cost figure, or no session: nothing is said
  assert.deepEqual(charge(null, [row(null, lines("a.ts", 1))]), [null]);
  assert.deepEqual(charge({ ...whole, cost_usd: null }, [row(null, lines("a.ts", 1))]), [null]);
  // nor of one whose cost is no amount
  assert.deepEqual(charge({ ...whole, cost_usd: -5 }, [row(null, lines("a.ts", 1))]), [null]);
  assert.deepEqual(charge({ ...whole, cost_usd: Infinity }, [row(null, lines("a.ts", 1))]), [null]);
  // all of it to the one it contributed to, however few lines; six lines and four: six dollars and four
  assert.deepEqual(usd(charge(whole, [row("feat", lines("a.ts", 1))])), [10]);
  assert.deepEqual(usd(charge(whole, [row("a", lines("a.ts", 1, 2, 3, 4, 5, 6)), row("b", lines("b.ts", 7, 8, 9, 10))])), [6, 4]);
  // the same lines in two are the first one's, and a later one is charged for what is new in it;
  // one whose lines were not kept counts as many as it had
  assert.deepEqual(usd(charge(whole, [row("a", lines("a.ts", 1, 2)), row("b", lines("a.ts", 1, 2))])), [10, 0]);
  assert.deepEqual(usd(charge(whole, [row("a", lines("a.ts", 1, 2)), row("b", lines("a.ts", 1, 2, 3, 4, 5, 6))])), [3.333333, 6.666667]);
  assert.deepEqual(usd(charge(whole, [row("a", null, 3), row("b", lines("a.ts", 1))])), [7.5, 2.5]);
  // its turns name their branches: what was spent on each is its pull requests', and what was spent
  // on the branch they are based on, before theirs was made, is theirs too; the rest is no one's
  const turns = { cost_usd: 10, by_branch: [{ branch: "feat", usd: 6 }, { branch: "main", usd: 3 }, { branch: "tmp", usd: 1 }] };
  assert.deepEqual(usd(charge(turns, [row("main", lines("b.ts", 2), 0, "release"), row("feat", lines("a.ts", 1))])), [3, 6]);
  // a cent spent on its base does not make the names say what it cost: nothing was spent on its own
  // branch, and its share by lines is the more
  assert.deepEqual(usd(charge({ cost_usd: 20.01, by_branch: [{ branch: "main", usd: 0.01 }, { branch: "tmp", usd: 20 }] }, [row("feat", lines("a.ts", 1), 0, "main")])), [20.01]);
  // and what was spent on its base is what it is charged where that is the more
  assert.deepEqual(usd(charge(turns, [row("feat", lines("a.ts", 1, 2, 3, 4, 5, 6, 7, 8, 9)), row("late", lines("b.ts", 10), 0, "release")])), [9, 1]);
  // an amount that is no number is no amount
  assert.deepEqual(usd(charge({ cost_usd: 10, by_branch: [{ branch: "feat", usd: Infinity }, { branch: "main", usd: 3 }] }, [row("feat", lines("a.ts", 1))])), [10]);
  // one with its lines and nothing spent on its branch nor its base (renamed before it was pushed):
  // the names are what is off there, and it is charged its share of all it cost by lines, as of one
  // that names none; the others keep what their branches say
  assert.deepEqual(usd(charge(turns, [row("renamed", lines("a.ts", 1), 0, "develop")])), [10]);
  assert.deepEqual(usd(charge(turns, [row("feat", lines("a.ts", 1, 2, 3), 0, "develop"), row("renamed", lines("b.ts", 4, 5), 0, "develop")])), [6, 4]);
  // one of two lines in ten: a fifth of all it cost, and what was spent on main is still no one's
  assert.deepEqual(usd(charge(turns, [row("feat", lines("a.ts", 1, 2, 3, 4, 5, 6, 7, 8), 0, "develop"), row("renamed", lines("b.ts", 9, 10), 0, "develop")])), [6, 2]);
  // more than was spent between them (nine and four of ten): it is the names that are off, and the
  // renamed one keeps its share by lines, two of five; the other has what is left
  assert.deepEqual(usd(charge(turns, [row("feat", lines("a.ts", 1, 2, 3)), row("renamed", lines("b.ts", 4, 5), 0, "develop")])), [6, 4]);
  // one with what was spent on its base above its share is brought down with the others to that share
  // and no further: three and a third kept, and the eight and a third over it brought to five
  assert.deepEqual(
    usd(charge(turns, [row("feat", lines("a.ts", 1, 2, 3), 0, "develop"), row("late", lines("b.ts", 4)), row("renamed", lines("c.ts", 5, 6), 0, "develop")])),
    [4.090909, 2.575758, 3.333333],
  );
  // a renamed one of one line beside two whose branches say what they cost, far from their lines:
  // it keeps its share, and the two keep what their branches say, brought down alike to what is left
  const far = { cost_usd: 100, by_branch: [{ branch: "a", usd: 90 }, { branch: "b", usd: 10 }] };
  const wide = (n: number, from: number) => Array.from({ length: n }, (_, k) => from + k);
  assert.deepEqual(
    usd(charge(far, [row("a", lines("a.ts", ...wide(10, 0))), row("b", lines("b.ts", ...wide(100, 100))), row("renamed", lines("c.ts", 999), 0, "develop")])),
    [89.189189, 9.90991, 0.900901],
  );
  // all of them such ones: their shares by lines, never more than it cost, however they round
  const thirds = charge({ cost_usd: 10, by_branch: [{ branch: "tmp", usd: 10 }] }, [row("x", lines("a.ts", 1)), row("y", lines("b.ts", 2)), row("z", lines("c.ts", 3))]);
  assert.ok(thirds.reduce((sum, one) => sum! + one!, 0)! <= 10);
  assert.deepEqual(usd(thirds), [3.333333, 3.333333, 3.333333]);
  // nor where what the branches say, brought down, would round a hair over it
  const hair = charge({ cost_usd: 6.37, by_branch: [{ branch: "a", usd: 14.19 }, { branch: "main", usd: 3.94 }] }, [
    row("a", lines("a.ts", 1, 2, 3, 4, 5, 6)),
    row("b", lines("b.ts", 7, 8, 9, 10, 11)),
    row("c", lines("c.ts", 12, 13)),
  ]);
  assert.ok(hair.reduce((sum, one) => sum! + one!, 0)! <= 6.37);
  // and of one that names no branch, shared by lines
  const sevenths = charge({ cost_usd: 790.09, by_branch: null }, [1, 2, 3, 4, 5, 6, 7].map((n) => row(`p${n}`, lines(`${n}.ts`, n))));
  assert.ok(sevenths.reduce((sum, one) => sum! + one!, 0)! <= 790.09);
  // turns that add up to more than was spent, with no such one beside them: what the branches say,
  // brought down alike, nine and three to six and two
  assert.deepEqual(usd(charge({ cost_usd: 8, by_branch: [{ branch: "a", usd: 9 }, { branch: "b", usd: 3 }] }, [row("a", lines("a.ts", 1)), row("b", lines("b.ts", 2))])), [6, 2]);
  // one session, eight pull requests, each from a worktree on its own branch while its turns ran from
  // the checkout of the first: all they name is that one's branch, and main. Each is charged by its
  // lines, as of a session that names none; before, the first was charged most of it
  const checkout = { cost_usd: 790.09, by_branch: [{ branch: "outcome-linking", usd: 756.68 }, { branch: "main", usd: 33.41 }] };
  const worktrees = [
    row("outcome-linking", null, 4000, "main"),
    row("outcome-linking-phase-2", null, 3134, "main"),
    row("outcome-linking-phase-3", null, 2734, "main"),
    row("outcome-linking-phase-4", null, 1000, "main"),
    row("outcome-linking-phase-5", null, 800, "main"),
    row("outcome-linking-phase-5-alerts", null, 1356, "main"),
    row("release-0.10.0", null, 50, "main"),
    row("demo-later-commits", null, 20, "main"),
  ];
  const cents = (charged: (number | null)[]) => charged.map((one) => one && Math.round(one * 100) / 100);
  assert.deepEqual(cents(charge(checkout, worktrees)), [241.36, 189.11, 164.97, 60.34, 48.27, 81.82, 3.02, 1.21]);
  assert.deepEqual(cents(charge(checkout, worktrees)), cents(charge({ cost_usd: 790.09, by_branch: null }, worktrees)));
  // where what was spent on no pull request's branch can be the second's, nothing is over: the first
  // keeps what was spent on its branch, and its share of main
  assert.deepEqual(cents(charge({ cost_usd: 1390.09, by_branch: [...checkout.by_branch, { branch: "scratch", usd: 600 }] }, worktrees.slice(0, 2))), [775.41, 610.67]);
  // a report that does not say what it is based on is taken to be based on main
  assert.deepEqual(usd(charge(turns, [row("feat", lines("a.ts", 1))])), [9]);
  assert.deepEqual(usd(charge(turns, [row("feat", lines("a.ts", 1), 0, "develop")])), [6]);
  // two that are based on it share what was spent there by their lines, three to one,
  // and each has what was spent on its own branch
  const two = { cost_usd: 10, by_branch: [{ branch: "feat", usd: 6 }, { branch: "other", usd: 1 }, { branch: "main", usd: 3 }] };
  assert.deepEqual(usd(charge(two, [row("feat", lines("a.ts", 1, 2, 3), 0, "main"), row("other", lines("b.ts", 4), 0, "main")])), [8.25, 1.75]);
  // two on the one branch share what was spent on it; a branch that is a pull request's own
  // is not also the base of the ones stacked on it afterwards
  assert.deepEqual(usd(charge(turns, [row("main", lines("c.ts", 5), 0, "release"), row("feat", lines("a.ts", 1, 2, 3), 0, "main"), row("feat", lines("b.ts", 4), 0, "main")])), [3, 4.5, 1.5]);
  // where the ones based on it had their lines first, what was spent on it stays with them when its
  // own comes: that one is charged for its line, one of the five
  assert.deepEqual(usd(charge(turns, [row("feat", lines("a.ts", 1, 2, 3), 0, "main"), row("feat", lines("b.ts", 4), 0, "main"), row("main", lines("c.ts", 5), 0, "release")])), [6.3, 2.1, 0.6]);
  // one that brings an earlier one's lines again, on a branch of its own: what was spent there went on
  // those lines, and is the earlier one's; with a line that is new in it, a third of it is its own
  const again = { cost_usd: 10, by_branch: [{ branch: "one", usd: 4 }, { branch: "two", usd: 6 }] };
  assert.deepEqual(usd(charge(again, [row("one", lines("a.ts", 1, 2)), row("two", lines("a.ts", 1, 2))])), [10, 0]);
  assert.deepEqual(usd(charge(again, [row("one", lines("a.ts", 1, 2)), row("two", lines("a.ts", 1, 2, 3))])), [8, 2]);
  // never more than it cost, whatever the turns add up to, or with one that names no branch beside them
  assert.deepEqual(usd(charge({ ...turns, cost_usd: 4 }, [row("feat", lines("a.ts", 1), 0, "develop")])), [4]);
  assert.deepEqual(usd(charge(turns, [row("feat", lines("a.ts", 1)), row(null, lines("b.ts", 2), 0, "develop")])), [5, 5]);
  // turns that name no branch say no more than the session does
  assert.deepEqual(usd(charge({ cost_usd: 10, by_branch: [{ branch: null, usd: 10 }] }, [row("feat", lines("a.ts", 1))])), [10]);
  // and beside turns that name one, what they cost is shared out by lines: no name says nothing of where the work went
  const some = { cost_usd: 10, by_branch: [{ branch: null, usd: 9 }, { branch: "feat", usd: 1 }] };
  assert.deepEqual(usd(charge(some, [row("feat", lines("a.ts", 1), 0, "develop")])), [10]);
  assert.deepEqual(usd(charge(some, [row("feat", lines("a.ts", 1, 2), 0, "develop"), row("feat", lines("b.ts", 3), 0, "develop")])), [6.666667, 3.333333]);
  // a release of what an earlier one brought: nothing in it is new, so what was spent on its branch
  // (the planning, on what the first is based on) is the first one's still, and it is charged nothing
  const planned = { cost_usd: 10, by_branch: [{ branch: "develop", usd: 9 }, { branch: "feat", usd: 1 }] };
  assert.deepEqual(usd(charge(planned, [row("feat", lines("a.ts", 1, 2, 3), 0, "develop")])), [10]);
  assert.deepEqual(usd(charge(planned, [row("feat", lines("a.ts", 1, 2, 3), 0, "develop"), row("develop", lines("a.ts", 1, 2, 3), 0, "main")])), [10, 0]);
  // with a line of its own it is charged for that one, as one of the four: no more moves
  assert.deepEqual(usd(charge(planned, [row("feat", lines("a.ts", 1, 2, 3), 0, "develop"), row("develop", { "a.ts": [1, 2, 3].map(h), "v.ts": [4].map(h) }, 0, "main")])), [7.75, 2.25]);
  // a release that has the lines of one of two that are based on its branch: the other keeps its
  // share of what was spent there, and nothing moves when the release comes
  const both = { cost_usd: 10, by_branch: [{ branch: "develop", usd: 4 }, { branch: "one", usd: 3 }, { branch: "two", usd: 3 }] };
  const based = [row("one", lines("a.ts", 1, 2, 3), 0, "develop"), row("two", lines("b.ts", 9), 0, "develop")];
  assert.deepEqual(usd(charge(both, based)), [6, 4]);
  assert.deepEqual(usd(charge(both, [...based, row("develop", lines("a.ts", 1, 2, 3), 0, "main")])), [6, 4, 0]);
  // lines together: each as often as the one that has it most
  assert.deepEqual(unionLines({ "a.ts": [h(1), h(1), h(2)] }, { "a.ts": [h(1), h(3)], "constructor": [h(4)] }), { "a.ts": [h(1), h(1), h(2), h(3)], "constructor": [h(4)] });
  // a file renamed between the two: its lines are in both, once
  assert.deepEqual(unionLines({ "b.ts": [h(1), h(2)] }, { "a.ts": [h(1), h(2), h(5)] }), { "b.ts": [h(1), h(2)], "a.ts": [h(5)] });
  assert.deepEqual(unionLines(null, { "a.ts": [h(1)] }), { "a.ts": [h(1)] });
  assert.equal(unionLines(null, null), null);
});

test("what was spent getting a pull request merged stays spent, and every dollar is in one of three places", async () => {
  const repo = "github.com/acme/spent";
  const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
  const put = (id: string, usd: number | null, files: Record<string, number[]>, more: { source?: string; branch?: string; by_branch?: unknown; started?: string } = {}) => {
    const source = more.source ?? "claude-code";
    const s = session(id, source, "claude-opus-5-5", more.started ?? "2026-11-10T09:00:00Z", Object.entries(files).map(([path, numbers]) => ({ path, model: null, hashes: numbers.map(h) })));
    Object.assign(s.session.repo, { remote: repo, ...(more.branch ? { branch: more.branch } : {}) });
    if (usd != null) (s.session as Record<string, unknown>).cost = { total_usd: usd, source: "recorded", ...(more.by_branch ? { by_branch: more.by_branch } : {}) };
    return call(tokens.ann, "PUT", `/sessions/m1/${source}/${id}`, s);
  };
  const sent = (number: number, files: unknown[], more: Record<string, unknown> = {}) => call(tokens.ci, "PUT", "/prs", report({ repo, number, files, ...more }));
  const pull = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}&number=${number}`)).body;
  const cost = async (number: number) => (await pull(number)).cost;
  const spent = async (by = "tool") => (await call(tokens.admin, "GET", `/summary?by=${by}&repo=acme/spent`)).body;
  const cents = (usd: number) => Math.round(usd * 100);
  const addsUp = (t: any, where: string) =>
    assert.equal(cents(t.in_pr_usd + t.closed_unmerged_usd + t.not_in_pr_usd), cents(t.cost_usd), `${where}: ${JSON.stringify([t.in_pr_usd, t.closed_unmerged_usd, t.not_in_pr_usd, t.cost_usd])}`);

  // a ten dollar session feeds one pull request, and review takes every line of it out
  assert.equal((await put("sp-all", 10, { "a.ts": range(100, 10) }, { branch: "feat-a" })).status, 200);
  await sent(1, [file("a.ts", ...range(100, 10))], { head_ref: "feat-a" });
  assert.deepEqual([(await cost(1)).usd, (await cost(1)).opened_usd, (await cost(1)).per_surviving_line_usd], [10, 10, 1]);
  await sent(1, [file("a.ts", 9999)], { head_ref: "feat-a", event: "synchronize" });
  const all = await cost(1);
  assert.deepEqual([all.usd, all.opened_usd, all.opened_surviving_lines, all.per_surviving_line_usd, all.per_agent_line_usd], [10, 10, 0, null, null]);

  // a session that only pushed review fixes is in what was spent, and not in what the first version cost
  await put("sp-open", 6, { "b.ts": range(200, 5) });
  await sent(2, [file("b.ts", ...range(200, 5))]);
  await put("sp-fix", 3, { "c.ts": range(300, 2) }, { started: "2026-11-10T13:00:00Z" });
  await sent(2, [file("b.ts", ...range(200, 5)), file("c.ts", ...range(300, 2))], { event: "synchronize" });
  assert.deepEqual([(await cost(2)).usd, (await cost(2)).opened_usd, (await cost(2)).sessions], [9, 6, 2]);
  // and stays in it when a later push takes its fixes out again: they are in no report any more
  await sent(2, [file("b.ts", ...range(200, 4))], { event: "synchronize" });
  const fixed = await pull(2);
  assert.deepEqual([fixed.cost.usd, fixed.cost.opened_usd, fixed.cost.per_surviving_line_usd], [9, 6, 1.5]);
  assert.deepEqual(fixed.sessions.map((s: any) => [s.session_id, s.lines, s.contributed_lines, s.cost_share_usd]), [["sp-open", 4, 5, 6], ["sp-fix", 0, 2, 3]]);

  // six lines in one pull request and four in another: six dollars and four, whatever review does after
  await put("sp-split", 10, { "d.ts": range(400, 6), "e.ts": range(500, 4) });
  await sent(3, [file("d.ts", ...range(400, 6))]);
  await sent(4, [file("e.ts", ...range(500, 4))]);
  assert.deepEqual([(await cost(3)).usd, (await cost(4)).usd], [6, 4]);
  await sent(3, [file("d.ts", ...range(400, 2))], { event: "synchronize", state: "merged" });
  await sent(4, [file("e.ts", 500, 9998)], { event: "synchronize" });
  assert.deepEqual([(await cost(3)).usd, (await cost(4)).usd, (await cost(3)).opened_usd, (await cost(3)).per_surviving_line_usd], [6, 4, 6, 3]);

  // Claude Code says which branch each turn ran on: what was spent on the pull request's counts, and
  // what was spent on main before the branch was made, and not what was spent on another
  await put("sp-turns", 10, { "f.ts": range(600, 3) }, { branch: "main", by_branch: [{ branch: "feat-f", usd: 6 }, { branch: "main", usd: 3 }, { branch: "spike", usd: 1 }] });
  await sent(5, [file("f.ts", ...range(600, 3))], { head_ref: "feat-f", base_ref: "main" });
  const five = await pull(5);
  assert.deepEqual([five.cost.usd, five.cost.opened_usd, five.sessions[0].cost_share_usd], [9, 9, 9]);
  // one whose lines are in a pull request on a branch it spent nothing on, nor on its base (renamed
  // before it was pushed): the lines say it is its work, and it pays whole
  await put("sp-renamed", 3, { "g.ts": range(700, 2) }, { branch: "wip", by_branch: [{ branch: "wip", usd: 3 }] });
  await sent(6, [file("g.ts", ...range(700, 2))], { head_ref: "feat-g", base_ref: "develop" });
  const six = await pull(6);
  assert.deepEqual([six.cost.usd, six.cost.sessions, six.cost.sessions_without_cost, six.sessions[0].cost_share_usd], [3, 1, 0, 3]);

  // Codex names one branch for a session: all of it is charged where its lines are, though two of its
  // ten lines are there and the rest was other work, and so is one that began on main
  await put("sp-codex", 5, { "h.ts": range(800, 10) }, { source: "codex", branch: "feat-h" });
  await put("sp-main", 1.25, { "i.ts": range(900, 2) }, { source: "codex", branch: "main" });
  await sent(7, [file("h.ts", 800, 801), file("i.ts", ...range(900, 2))], { head_ref: "feat-h" });
  const seven = await pull(7);
  assert.deepEqual([seven.cost.usd, seven.cost.sessions], [6.25, 2]);
  assert.deepEqual(
    seven.sessions.map((s: any) => [s.session_id, s.cost_share_usd]).sort(),
    [["sp-codex", 5], ["sp-main", 1.25]],
  );

  // one closed without merging, one session that reached no pull request, and one whose lines
  // turned out to be a later session's: it is in no pull request once that one is uploaded
  await put("sp-closed", 2.57, { "j.ts": range(1000, 3) });
  await sent(8, [file("j.ts", ...range(1000, 3))], { state: "closed", event: "closed" });
  await put("sp-none", 1.11, { "k.ts": range(1100, 3) });
  await put("sp-early", 4, { "l.ts": range(1200, 2) }, { started: "2026-11-10T08:00:00Z" });
  await sent(9, [file("l.ts", ...range(1200, 2))]);
  assert.equal((await cost(9)).usd, 4);
  await put("sp-late", 2.03, { "l.ts": range(1200, 2) }, { started: "2026-11-10T10:00:00Z" });
  const nine = await pull(9);
  assert.deepEqual([nine.cost.usd, nine.sessions.map((s: any) => s.session_id)], [2.03, ["sp-late"]]);

  // merged or open, closed unmerged, and in no pull request: between them, all that was spent
  const { total, groups } = await spent();
  assert.deepEqual(
    [total.in_pr_usd, total.closed_unmerged_usd, total.not_in_pr_usd, total.cost_usd],
    // sp-all, sp-open and sp-fix, sp-split, nine of sp-turns, sp-renamed, sp-codex and sp-main, sp-late; sp-closed; the rest of sp-turns, sp-none, sp-early
    [10 + 9 + 10 + 9 + 3 + 5 + 1.25 + 2.03, 2.57, 1 + 1.11 + 4, 57.96],
  );
  addsUp(total, "total");
  assert.deepEqual(groups.map((g: any) => g.key).sort(), ["claude-code", "codex"]);
  for (const g of groups) addsUp(g, g.key);
  for (const by of ["day", "model", "repo", "user"]) for (const g of (await spent(by)).groups) addsUp(g, `${by} ${g.key}`);
  // what is in pull requests is what their pages say was spent on them
  const pulls = (await call(tokens.admin, "GET", "/prs?repo=acme/spent&limit=500")).body.pulls;
  const sum = (rows: any[]) => rows.reduce((n: number, row: any) => n + (row.cost?.usd ?? 0), 0);
  assert.equal(cents(sum(pulls.filter((p: any) => p.state !== "closed"))), cents(total.in_pr_usd));
  assert.equal(cents(sum(pulls.filter((p: any) => p.state === "closed"))), cents(total.closed_unmerged_usd));
  const summary = (await call(tokens.admin, "GET", "/prs/summary?repo=acme/spent")).body.total;
  assert.equal(cents(summary.cost_usd), cents(total.in_pr_usd));
  // and what the summary says a line that survived cost is what those opened from the start cost, over
  // the lines of theirs that survived, as each page has them
  const open = pulls.filter((p: any) => p.state !== "closed" && p.cost?.opened_usd != null);
  const openedFor = open.reduce((n: number, p: any) => n + p.cost.opened_usd, 0);
  assert.deepEqual(open.map((p: any) => p.number).sort(), [1, 2, 3, 4, 5, 6, 7, 9]);
  assert.equal(summary.per_surviving_line_usd, Math.round((openedFor / summary.agent_lines_surviving_once) * 1e6) / 1e6);
  // (ten lines went from #1 with ten dollars: 4 + 2 + 1 + 3 + 2 + 2 + 2 + 2 are left of the rest)
  assert.deepEqual([openedFor, summary.agent_lines_surviving_once], [10 + 6 + 6 + 4 + 9 + 3 + 5 + 1.25 + 2.03, 18]);

  // closing one moves its money from one place to the other, and no charge
  await sent(4, [file("e.ts", 500, 9998)], { event: "closed", state: "closed" });
  const closed = (await spent()).total;
  assert.deepEqual([closed.in_pr_usd, closed.closed_unmerged_usd, closed.not_in_pr_usd], [total.in_pr_usd - 4, 2.57 + 4, total.not_in_pr_usd].map((n) => Math.round(n * 1e6) / 1e6));
  assert.deepEqual([(await cost(3)).usd, (await cost(4)).usd], [6, 4]);

  // a session stored again with another cost: charged again, split as it was
  await put("sp-split", 20, { "d.ts": range(400, 6), "e.ts": range(500, 4) });
  assert.deepEqual([(await cost(3)).usd, (await cost(4)).usd], [12, 8]);
  addsUp((await spent()).total, "after it cost more");

  // deleting a session takes what it cost out of every pull request and every one of the three
  assert.equal((await call(tokens.ann, "DELETE", "/sessions/m1/claude-code/sp-split")).status, 200);
  assert.deepEqual([(await cost(3)).usd, (await cost(3)).sessions_without_cost, (await cost(4)).usd], [null, 1, null]);
  assert.deepEqual((await db.query(`SELECT charged_usd, contributed FROM pull_sessions WHERE session_id = 'sp-split'`)).map((row) => [row.charged_usd, row.contributed]), [[null, null], [null, null]]);
  const after = (await spent()).total;
  assert.deepEqual(
    [after.in_pr_usd, after.closed_unmerged_usd, after.not_in_pr_usd, after.cost_usd],
    [total.in_pr_usd - 10, 2.57, total.not_in_pr_usd, 47.96].map((n) => Math.round(n * 1e6) / 1e6),
  );
  addsUp(after, "after deleting");
  for (const g of (await spent()).groups) addsUp(g, `after deleting, ${g.key}`);
  // someone who sees only their own sessions is told the same of those
  addsUp((await call(tokens.ann, "GET", "/summary?by=tool&repo=acme/spent")).body.total, "their own");
  // a cost below nothing is no cost: it charges nothing, and takes nothing off the total or off what
  // is in pull requests, so the three still come to the total
  const off = "github.com/acme/below";
  for (const [id, usd, hashes] of [["sp-below", -5, []], ["sp-above", 10, [h(801), h(802)]]] as const) {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", hashes.length ? [{ path: "z.ts", model: null, hashes: [...hashes] }] : []);
    s.session.repo.remote = off;
    (s.session as Record<string, unknown>).cost = { total_usd: usd, source: "estimated" };
    assert.equal((await call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s)).status, 200);
  }
  await call(tokens.ci, "PUT", "/prs", report({ repo: off, number: 1, files: [file("z.ts", 801, 802)] }));
  const below = (await call(tokens.admin, "GET", "/summary?by=tool&repo=acme/below")).body.total;
  assert.deepEqual([below.cost_usd, below.in_pr_usd, below.closed_unmerged_usd, below.not_in_pr_usd], [10, 10, 0, 0]);
  addsUp(below, "with a cost below nothing");
  const alone = (await call(tokens.admin, "GET", "/summary?by=tool&repo=acme/below&q=sp-below")).body.total;
  assert.deepEqual([alone.sessions, alone.cost_usd, alone.in_pr_usd, alone.not_in_pr_usd], [1, 0, 0, 0]);
});

test("what a session gave and is charged holds through copies of a line and a later pull request with the same lines, and moves with a pull request's branches", async () => {
  const repo = "github.com/acme/held";
  const put = (id: string, usd: number, files: Record<string, number[]>, by_branch?: unknown) => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T13:00:00Z", Object.entries(files).map(([path, numbers]) => ({ path, model: null, hashes: numbers.map(h) })));
    s.session.repo.remote = repo;
    (s.session as Record<string, unknown>).cost = { total_usd: usd, source: "recorded", ...(by_branch ? { by_branch } : {}) };
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  const sent = (number: number, files: unknown[], more: Record<string, unknown> = {}) => call(tokens.ci, "PUT", "/prs", report({ repo, number, files, ...more }));
  const pull = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}&number=${number}`)).body;

  // three of the same line in a later push, and review takes two of them out: the one left is
  // still in the file, and the two that went are still what the session gave
  await sent(1, [file("m.ts", 9001)]);
  assert.equal((await put("h-same", 4, { "m.ts": [1300, 1300, 1300], "n.ts": [1400] })).status, 200);
  await sent(1, [file("m.ts", 9001, 1300, 1300, 1300)], { event: "synchronize" });
  await sent(2, [file("n.ts", 1400)]);
  const gave = async () => [1, 2].map(async (n) => (await pull(n)).sessions.map((x: any) => [x.lines, x.contributed_lines, x.cost_share_usd]));
  assert.deepEqual(await Promise.all(await gave()), [[[3, 3, 3]], [[1, 1, 1]]]);
  await sent(1, [file("m.ts", 9001, 1300)], { event: "synchronize" });
  assert.deepEqual(await Promise.all(await gave()), [[[1, 3, 3]], [[1, 1, 1]]]);
  // and when the last copy goes too
  await sent(1, [file("m.ts", 9001)], { event: "synchronize" });
  assert.deepEqual(await Promise.all(await gave()), [[[0, 3, 3]], [[1, 1, 1]]]);

  // a copy each of two sessions, of which review takes one: the one left is put down to one of
  // them, and the other still gave the copy that went
  await sent(5, [file("r.ts", 9002)]);
  await put("h-one", 2, { "r.ts": [1700] });
  await put("h-two", 3, { "r.ts": [1700] });
  await sent(5, [file("r.ts", 9002, 1700, 1700)], { event: "synchronize" });
  const both = async () => (await pull(5)).sessions.map((x: any) => [x.session_id, x.contributed_lines, x.cost_share_usd]).sort();
  assert.deepEqual(await both(), [["h-one", 1, 2], ["h-two", 1, 3]]);
  await sent(5, [file("r.ts", 9002, 1700)], { event: "synchronize" });
  assert.deepEqual(await both(), [["h-one", 1, 2], ["h-two", 1, 3]]);
  await sent(5, [file("r.ts", 9002)], { event: "synchronize" });
  assert.deepEqual(await both(), [["h-one", 1, 2], ["h-two", 1, 3]]);

  // files by names that every object has already: what went from them is kept as any other
  await sent(6, [file("s.ts", 9003)]);
  await put("h-odd", 5, { constructor: [1800], ["__proto__"]: [1801], "s.ts": [1802] });
  await sent(6, [file("s.ts", 9003, 1802), file("constructor", 1800), file("__proto__", 1801)], { event: "synchronize" });
  const odd = async () => (await pull(6)).sessions.map((x: any) => [x.lines, x.contributed_lines, x.cost_share_usd]);
  assert.deepEqual(await odd(), [[3, 3, 5]]);
  await sent(6, [file("s.ts", 9003, 1802)], { event: "synchronize" });
  assert.deepEqual(await odd(), [[1, 3, 5]]);
  await sent(6, [file("s.ts", 9003)], { event: "synchronize" });
  assert.deepEqual(await odd(), [[0, 3, 5]]);

  // a file the session renamed in review, and then again (its lines are matched by the file they
  // are in, so it wrote them in each): they are the same lines, not given a second time nor a
  // third, and what the session is charged in its two pull requests stays where it was
  const three = [1900, 1901, 1902];
  await put("h-moved", 12, { "old.ts": three, "new.ts": three, "newer.ts": three, "apart.ts": three, "other.ts": [1910, 1911, 1912] });
  await sent(7, [file("old.ts", 1900, 1901, 1902)]);
  await sent(8, [file("other.ts", 1910, 1911, 1912)]);
  const moved = async () => Promise.all([7, 8].map(async (n) => (await pull(n)).sessions.map((x: any) => [x.lines, x.contributed_lines, x.cost_share_usd])));
  assert.deepEqual(await moved(), [[[3, 3, 6]], [[3, 3, 6]]]);
  await sent(7, [file("new.ts", 1900, 1901, 1902)], { event: "synchronize" });
  assert.deepEqual(await moved(), [[[3, 3, 6]], [[3, 3, 6]]]);
  await sent(7, [file("newer.ts", 1900, 1901, 1902)], { event: "synchronize" });
  assert.deepEqual(await moved(), [[[3, 3, 6]], [[3, 3, 6]]]);
  // one of them moved to another file and one taken out: three given still
  await sent(7, [file("newer.ts", 1900), file("apart.ts", 1901)], { event: "synchronize" });
  assert.deepEqual(await moved(), [[[2, 3, 6]], [[3, 3, 6]]]);

  // a file of its lines from a later push that someone renames, with no session that wrote it under
  // the new name: the lines are in the pull request and no one's now, and what the session gave stays
  await sent(15, [file("y.ts", 9004)]);
  await put("h-lone", 3, { "lone.ts": [2300, 2301] });
  await sent(15, [file("y.ts", 9004), file("lone.ts", 2300, 2301)], { event: "synchronize" });
  const lone = async () => (await pull(15)).sessions.map((x: any) => [x.lines, x.contributed_lines, x.cost_share_usd]);
  assert.deepEqual(await lone(), [[2, 2, 3]]);
  await sent(15, [file("y.ts", 9004), file("alone.ts", 2300, 2301)], { event: "synchronize" });
  assert.deepEqual(await lone(), [[0, 2, 3]]);

  // a line that went in review, and then another session writes a line of the same words in another
  // file: that says nothing of the one that went, which the first session gave still
  await sent(16, [file("y.ts", 9005)]);
  await put("h-went", 10, { "g.ts": [2400] });
  await sent(16, [file("y.ts", 9005), file("g.ts", 2400)], { event: "synchronize" });
  await sent(16, [file("y.ts", 9005)], { event: "synchronize" });
  await put("h-wrote", 4, { "i.ts": [2400, 2401] });
  await sent(16, [file("y.ts", 9005), file("i.ts", 2400, 2401)], { event: "synchronize" });
  const sixteen = await pull(16);
  assert.deepEqual([sixteen.cost.usd, sixteen.sessions.map((x: any) => [x.session_id, x.lines, x.contributed_lines, x.cost_share_usd]).sort()], [14, [["h-went", 0, 1, 10], ["h-wrote", 2, 2, 4]]]);

  // the same line of two sessions in two files, and review takes the one file's: the copy that went
  // is the session's that had it there, whatever the sessions are called, and stays its own when the
  // other file's copy turns out to be a third session's, uploaded later
  await sent(17, [file("y.ts", 9006)]);
  await put("h-b", 10, { "k.ts": [2500] });
  await put("h-a", 20, { "l.ts": [2500] });
  await sent(17, [file("y.ts", 9006), file("k.ts", 2500), file("l.ts", 2500)], { event: "synchronize" });
  await sent(17, [file("y.ts", 9006), file("l.ts", 2500)], { event: "synchronize" });
  const late = session("h-c", "claude-code", "claude-opus-5-5", "2026-11-10T14:00:00Z", [{ path: "l.ts", model: null, hashes: [h(2500)] }]);
  late.session.repo.remote = repo;
  (late.session as Record<string, unknown>).cost = { total_usd: 30, source: "recorded" };
  await call(tokens.ann, "PUT", "/sessions/m1/claude-code/h-c", late);
  const seventeen = await pull(17);
  assert.deepEqual([seventeen.cost.usd, seventeen.sessions.map((x: any) => [x.session_id, x.lines, x.contributed_lines, x.cost_share_usd]).sort()], [40, [["h-b", 0, 1, 10], ["h-c", 1, 1, 30]]]);

  // two copies of a line, of which review takes one, and the one left is no one's now (its commits
  // are someone else's): the copy that went is kept, and the same report again changes nothing
  await put("h-twice", 10, { "v.ts": [2600, 2600] });
  await sent(18, [file("y.ts", 9007)], { commit_emails: ["ann@example.com"] });
  await sent(18, [file("y.ts", 9007), file("v.ts", 2600, 2600)], { event: "synchronize", commit_emails: ["ann@example.com"] });
  const twice = async () => (await pull(18)).sessions.map((x: any) => [x.lines, x.contributed_lines, x.cost_share_usd]);
  assert.deepEqual(await twice(), [[2, 2, 10]]);
  for (let again = 0; again < 3; again++) {
    await sent(18, [file("y.ts", 9007), file("v.ts", 2600)], { event: "synchronize", commit_emails: ["bob@example.com"] });
    assert.deepEqual(await twice(), [[0, 1, 10]], `report ${again + 1}`);
  }
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 18 })).status, 200);
  assert.deepEqual(await twice(), [[0, 1, 10]]);

  // a line the pull request was opened with and that the session has in a file pushed later too:
  // when review takes the first of the two out, both are what the session gave still
  await put("h-first", 8, { "f.ts": [2700, 2701], "e.ts": [2700, 2702] });
  await sent(19, [file("f.ts", 2700, 2701)]);
  await sent(19, [file("f.ts", 2700, 2701), file("e.ts", 2700, 2702)], { event: "synchronize" });
  const first = async () => (await pull(19)).sessions.map((x: any) => [x.lines, x.contributed_lines, x.cost_share_usd]);
  assert.deepEqual(await first(), [[4, 4, 8]]);
  await sent(19, [file("f.ts", 2701), file("e.ts", 2700, 2702)], { event: "synchronize" });
  assert.deepEqual(await first(), [[3, 4, 8]]);
  await sent(19, [file("f.ts", 2701), file("e.ts", 2700, 2702)], { event: "synchronize" });
  assert.deepEqual(await first(), [[3, 4, 8]]);

  // a line the pull request was opened with, that review took out, and that turns out to be a later
  // session's, uploaded since: it is there to match by still, so it is that one's alone and counts once
  const later = (id: string, usd: number, files: Record<string, number[]>) => {
    const one = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T14:00:00Z", Object.entries(files).map(([path, numbers]) => ({ path, model: null, hashes: numbers.map(h) })));
    one.session.repo.remote = repo;
    (one.session as Record<string, unknown>).cost = { total_usd: usd, source: "recorded" };
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, one);
  };
  await put("h-opened", 12, { "o.ts": [2900, 2901], "o2.ts": [2902, 2903] });
  await sent(22, [file("o2.ts", 2902, 2903)]);
  await sent(23, [file("o.ts", 2900, 2901)]);
  await sent(23, [file("o.ts", 2901)], { event: "synchronize" });
  const opened = async () => (await pull(23)).sessions.map((x: any) => [x.session_id, x.lines, x.contributed_lines, x.cost_share_usd]).sort();
  assert.deepEqual(await opened(), [["h-opened", 1, 2, 6]]);
  await later("h-theirs", 10, { "o.ts": [2900] });
  assert.deepEqual(await opened(), [["h-opened", 1, 1, 4], ["h-theirs", 0, 1, 10]]);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 23 })).status, 200);
  assert.deepEqual(await opened(), [["h-opened", 1, 1, 4], ["h-theirs", 0, 1, 10]]);

  // a session that is deleted and stored anew at once, as the demo's copy of it is: its lines in the
  // pull request stay through it, and the copies that went in review are kept, one of two of a line
  // and one in another file
  await put("h-anew", 5, { "c1.ts": [3000, 3000, 3001], "c2.ts": [3002], "c3.ts": [3002] });
  await sent(24, [file("y.ts", 9008)]);
  await sent(24, [file("y.ts", 9008), file("c1.ts", 3000, 3000, 3001), file("c2.ts", 3002), file("c3.ts", 3002)], { event: "synchronize" });
  await sent(24, [file("y.ts", 9008), file("c1.ts", 3000, 3001), file("c2.ts", 3002)], { event: "synchronize" });
  const anew = async () => (await pull(24)).sessions.map((x: any) => [x.lines, x.contributed_lines, x.cost_share_usd]);
  assert.deepEqual(await anew(), [[3, 5, 5]]);
  await db.query(`DELETE FROM sessions WHERE session_id = 'h-anew'`);
  await put("h-anew", 5, { "c1.ts": [3000, 3000, 3001], "c2.ts": [3002], "c3.ts": [3002] });
  assert.deepEqual(await anew(), [[3, 5, 5]]);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 24 })).status, 200);
  assert.deepEqual(await anew(), [[3, 5, 5]]);

  // one stacked on another: what was spent on main is the one's that is based on it, until the first
  // is merged and the second is based on main as well, with not a line of either changed
  await put("h-stack", 10, { "p.ts": [1500, 1501], "q.ts": [1600, 1601] }, [{ branch: "main", usd: 4 }, { branch: "st1", usd: 3 }, { branch: "st2", usd: 3 }]);
  await sent(3, [file("p.ts", 1500, 1501)], { head_ref: "st1", base_ref: "main" });
  await sent(4, [file("q.ts", 1600, 1601)], { head_ref: "st2", base_ref: "st1" });
  assert.deepEqual([(await pull(3)).cost.usd, (await pull(4)).cost.usd], [7, 3]);
  await sent(4, [file("q.ts", 1600, 1601)], { head_ref: "st2", base_ref: "main", event: "edited" });
  assert.deepEqual([(await pull(3)).cost.usd, (await pull(4)).cost.usd], [5, 5]);

  // a release of what an earlier one brought, from the branch that one is based on, where the
  // planning was: nothing moves off the first, and the release is charged nothing
  await put("h-plan", 10, { "t.ts": [2000, 2001, 2002] }, [{ branch: "develop", usd: 9 }, { branch: "feat", usd: 1 }]);
  await sent(9, [file("t.ts", 2000, 2001, 2002)], { head_ref: "feat", base_ref: "develop" });
  assert.equal((await pull(9)).cost.usd, 10);
  await sent(10, [file("t.ts", 2000, 2001, 2002)], { head_ref: "develop", base_ref: "main" });
  assert.deepEqual([(await pull(9)).cost.usd, (await pull(10)).cost.usd], [10, 0]);
  // which is the first of two that are open goes by when they were opened, not by their numbers
  await put("h-order", 4, { "u.ts": [2100, 2101] });
  await sent(11, [file("u.ts", 2100, 2101)], { created_at: "2026-11-12T12:00:00Z" });
  await sent(12, [file("u.ts", 2100, 2101)], { created_at: "2026-11-11T12:00:00Z" });
  assert.deepEqual([(await pull(11)).cost.usd, (await pull(12)).cost.usd], [0, 4]);
  // and one that is merged had its lines before one that is open still: a stack merged from the top
  // leaves the upper one's lines in the lower one, which was opened first and did not bring them
  await sent(11, [file("u.ts", 2100, 2101)], { created_at: "2026-11-12T12:00:00Z", event: "closed", state: "merged", merged_at: "2026-11-13T12:00:00Z" });
  assert.deepEqual([(await pull(11)).cost.usd, (await pull(12)).cost.usd], [4, 0]);
  // as it did before one merged after it
  await sent(12, [file("u.ts", 2100, 2101)], { created_at: "2026-11-11T12:00:00Z", event: "closed", state: "merged", merged_at: "2026-11-14T12:00:00Z" });
  assert.deepEqual([(await pull(11)).cost.usd, (await pull(12)).cost.usd], [4, 0]);

  // one closed without merging keeps what it cost while no other has its lines; done again as
  // another, the one that may ship has them, and the closed one keeps the line that only it has
  await put("h-redo", 6, { "w.ts": [2200, 2201, 2202] });
  await sent(13, [file("w.ts", 2200, 2201, 2202)]);
  await sent(13, [file("w.ts", 2200, 2201, 2202)], { event: "closed", state: "closed", closed_at: "2026-11-12T12:00:00Z" });
  assert.equal((await pull(13)).cost.usd, 6);
  await sent(14, [file("w.ts", 2200, 2201)], { created_at: "2026-11-13T12:00:00Z" });
  assert.deepEqual([(await pull(13)).cost.usd, (await pull(14)).cost.usd], [2, 4]);
  const buckets = async () => {
    const { total } = (await call(tokens.admin, "GET", `/summary?by=tool&repo=acme/held`)).body;
    return [total.in_pr_usd, total.closed_unmerged_usd, total.not_in_pr_usd].map((usd: number) => Math.round(usd * 100) / 100);
  };
  const before = await buckets();
  // merged, it has them still; and opened again, the closed one is before it once more
  await sent(14, [file("w.ts", 2200, 2201)], { created_at: "2026-11-13T12:00:00Z", event: "closed", state: "merged", merged_at: "2026-11-14T12:00:00Z" });
  assert.deepEqual([(await pull(13)).cost.usd, (await pull(14)).cost.usd], [2, 4]);
  assert.deepEqual(await buckets(), before);
  await sent(13, [file("w.ts", 2200, 2201, 2202)], { event: "reopened", state: "open" });
  await sent(14, [file("w.ts", 2200, 2201)], { created_at: "2026-11-13T12:00:00Z", event: "reopened", state: "open" });
  assert.deepEqual([(await pull(13)).cost.usd, (await pull(14)).cost.usd], [6, 0]);
});

test("a share is unsure when a pull request it is split with did not keep which lines are whose", async () => {
  const repo = "github.com/acme/unkept";
  const s = session("c-unkept", "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", [{ path: "p.ts", model: null, hashes: [100, 101, 102, 103].map(h) }]);
  s.session.repo.remote = repo;
  (s.session as Record<string, unknown>).cost = { total_usd: 8, source: "recorded" };
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/c-unkept", s)).status, 200);
  const files = [file("p.ts", 100, 101, 102, 103)];
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 1, files }));
  await call(tokens.ci, "PUT", "/prs", report({ repo, number: 2, event: "closed", state: "closed", files }));
  const of = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}&number=${number}`)).body;
  const flags = (p: any) => [p.cost.estimated, p.cost.sessions_unshared, p.cost.sessions_unshared_for_good, p.sessions[0].unshared];
  // the same four lines in both, and which they are is kept: all it cost in the first, for sure
  const open = await of(1);
  assert.deepEqual(flags(open), [false, 0, 0, false]);
  assert.deepEqual([open.cost.usd, open.cost.per_agent_line_usd, (await of(2)).cost.usd], [8, 2, 0]);
  // the one closed without merging as if it were from before which lines are whose was kept: they may be
  // the same ones or others, so what each is charged is an estimate. It can be matched again, to find out
  await db.query(`UPDATE pull_sessions SET matched = NULL, contributed = NULL WHERE repo = $1 AND number = 2`, [repo]);
  assert.deepEqual(flags(await of(1)), [true, 1, 0, true]);
  assert.deepEqual(flags(await of(2)), [true, 1, 0, true]);
  // and as if it could not: only a new report of it by the Action says which lines they are
  await db.query(`UPDATE pull_requests SET committers = NULL WHERE repo = $1 AND number = 2`, [repo]);
  assert.deepEqual(flags(await of(1)), [true, 1, 1, true]);
  // charged again, by the lines it was opened with, which are kept still: the same four, the first one's
  await db.asOrg(DEFAULT_ORG, async (tx) => {
    await holdPullSessions(tx);
    await chargeAgain(tx, [{ machine_id: "m1", source: "claude-code", session_id: "c-unkept" }]);
  });
  assert.deepEqual([(await of(1)).cost.usd, (await of(2)).cost.usd], [8, 0]);
});

test("a deleted session's lines count whole in each of its pull requests", async () => {
  const repo = "github.com/acme/forgot";
  const lines = Array.from({ length: 10 }, (_, i) => 200 + i);
  const s = session("c-forgot", "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", [{ path: "q.ts", model: null, hashes: lines.map(h) }]);
  s.session.repo.remote = repo;
  (s.session as Record<string, unknown>).cost = { total_usd: 6, source: "recorded" };
  const put = () => call(tokens.ann, "PUT", "/sessions/m1/claude-code/c-forgot", s);
  assert.equal((await put()).status, 200);
  for (const number of [1, 2]) await call(tokens.ci, "PUT", "/prs", report({ repo, number, files: [file("q.ts", ...lines)] }));
  const weights = async () =>
    (await db.query(`SELECT number, weight, opened_weight FROM pull_sessions WHERE repo = $1 ORDER BY number`, [repo])).map((row) => [
      Number(row.number),
      Number(row.weight),
      Number(row.opened_weight),
    ]);
  // the same ten lines in both, opened with them: they are the first one's
  assert.deepEqual(await weights(), [[1, 10, 10], [2, 0, 0]]);
  assert.equal((await call(tokens.ann, "DELETE", "/sessions/m1/claude-code/c-forgot")).status, 200);
  // which they were is gone: all ten count in each, as for a pull request whose lines were not kept
  assert.deepEqual(await weights(), [[1, 10, 10], [2, 10, 10]]);
  // sent again: both are matched again as it arrives, and which lines they have is known once more.
  // The same ten in each: the first one's, and the six dollars with them
  assert.equal((await put()).status, 200);
  assert.deepEqual(await weights(), [[1, 10, 10], [2, 0, 0]]);
  const cost = (await call(tokens.admin, "GET", `/prs/detail?repo=${repo}&number=1`)).body.cost;
  assert.deepEqual(
    [cost.usd, cost.per_agent_line_usd, cost.estimated, cost.sessions_unshared, cost.opened_usd, cost.opened_estimated, cost.per_surviving_line_usd],
    [6, 0.6, false, 0, 6, false, 0.6],
  );
});

test("counting sessions' line hashes waits for none that another transaction holds", async (t) => {
  // Only a server takes two transactions at once.
  if (!process.env.TEST_DATABASE_URL) return t.skip("needs a Postgres server (TEST_DATABASE_URL)");
  const s = (id: string) => session(id, "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", [{ path: "r.ts", model: null, hashes: [h(300), h(301)] }]);
  for (const id of ["c-held", "c-free"]) assert.equal((await call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s(id))).status, 200);
  await db.query(`UPDATE sessions SET hashed_lines = NULL WHERE session_id IN ('c-held', 'c-free')`);
  // one held, as stopping a repository holds the sessions it deletes: it is passed over, to be tried again
  const meanwhile = await db.transaction(async (tx) => {
    await tx.query(`SELECT 1 FROM sessions WHERE session_id = 'c-held' FOR UPDATE`);
    return countHashedLines(db);
  });
  assert.deepEqual(meanwhile, { counted: 1, failed: 1 });
  assert.deepEqual(await countHashedLines(db), { counted: 1, failed: 0 });
  const counted = await db.query(`SELECT session_id, hashed_lines FROM sessions WHERE session_id IN ('c-held', 'c-free') ORDER BY session_id`);
  assert.deepEqual(counted.map((row) => [row.session_id, Number(row.hashed_lines)]), [["c-free", 2], ["c-held", 2]]);
});

test("a line in several pull requests counts in the first of them", () => {
  const a = { "a.ts": [h(1), h(2), h(2)], "b.ts": [h(1)] };
  // alone: every line counts
  assert.deepEqual(weigh([{ live: true, lines: 4, matched: a }]), [4]);
  // the same file in a later one, with one copy of the line that is twice here: nothing in it is new
  const less = { "a.ts": [h(1), h(2)] };
  assert.deepEqual(weigh([{ live: true, lines: 4, matched: a }, { live: true, lines: 2, matched: less }]), [4, 0]);
  // and in an earlier one: its two lines are its own, and the second copy and the other file's line are new here
  assert.deepEqual(weigh([{ live: true, lines: 2, matched: less }, { live: true, lines: 4, matched: a }]), [2, 2]);
  // one closed without merging takes nothing from the others, before them or after: its own lines count beside theirs
  const one = { "a.ts": [h(1)] };
  assert.deepEqual(weigh([{ live: true, lines: 1, matched: one }, { live: false, lines: 1, matched: one }]), [1, 0]);
  assert.deepEqual(weigh([{ live: false, lines: 1, matched: one }, { live: true, lines: 1, matched: one }]), [1, 1]);
  // one whose lines were not kept counts them all
  assert.deepEqual(weigh([{ live: true, lines: 7, matched: null }, { live: true, lines: 1, matched: { "a.ts": [h(1)] } }]), [7, 1]);
});

test("what a session's opening lines still there count as is the first one's, wherever they survived", () => {
  const both = { "a.ts": [h(1), h(2), h(2)] };
  const opened = [{ live: true, matched: both }, { live: true, matched: both }];
  // all still there in the second only: all three survived, and are the first one's
  const kept = weighKept(opened, [{ live: true, matched: {} }, { live: true, matched: both }]);
  assert.deepEqual(kept, [3, 0]);
  // one copy of the line it had twice is left: that copy is one line
  assert.deepEqual(weighKept(opened, [{ live: true, matched: { "a.ts": [h(2)] } }, { live: true, matched: {} }]), [1, 0]);
  // opened once in one and twice in the other, one copy left: half of what each has of its own
  const uneven = [{ live: true, matched: { "a.ts": [h(3)] } }, { live: true, matched: { "a.ts": [h(3), h(3)] } }];
  assert.deepEqual(weighKept(uneven, [{ live: true, matched: {} }, { live: true, matched: { "a.ts": [h(3)] } }]), [0.5, 0.5]);
  // as what it contributed counts: a later one that gave the line too has none of it, though it was opened with it
  const gave = [{ matched: { "a.ts": [h(3)] } }, { matched: { "a.ts": [h(3)] } }];
  assert.deepEqual(weighKept([{ live: true, matched: { "a.ts": [h(3)] } }], [{ live: true, matched: { "a.ts": [h(3)] } }], gave, [1]), [0]);
  assert.deepEqual(weighKept([{ live: true, matched: { "a.ts": [h(3)] } }], [{ live: true, matched: { "a.ts": [h(3)] } }], gave, [0]), [1]);
  // and one whose lines were not kept says nothing
  assert.deepEqual(weighKept([{ live: true, matched: null }], [{ live: true, matched: both }]), [null]);
});

test("a merged pull request's agent lines are counted again on its branch 7 and 30 days after", async () => {
  const repo = "github.com/acme/after";
  const q = encodeURIComponent(repo);
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const day = 86_400;
  // The organisation began counting 20 days ago.
  await db.query(`UPDATE orgs SET after_merge_since = now() - interval '20 days' WHERE id = 'default'`);
  const upload = (id: string, lines: { path: string; hashes: string[] }[]) => {
    const s = session(id, "claude-code", "claude-opus-5-5", ago(50), lines.map((l) => ({ ...l, model: null })));
    s.session.repo.remote = repo;
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  const merged = (number: number, days: number, files: unknown[], more: Record<string, unknown> = {}) =>
    call(tokens.ci, "PUT", "/prs", report({ repo, number, state: "merged", event: "closed", base_ref: "main", created_at: ago(days + 2), merged_at: ago(days), files, ...more }));
  const due = async (token = tokens.ci) => (await call(token, "GET", `/prs/due?repo=${q}`)).body.due;
  const count = (number: number, files: unknown[], token = tokens.ci, checkpoints: string[] = ["7d", "30d"]) =>
    call(token, "PUT", "/prs/after-merge", { repo, number, checkpoints, files });
  const detail = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${q}&number=${number}`)).body;

  assert.equal((await upload("am-1", [file("a.ts", 1, 2, 3), file("b.ts", 4)])).status, 200);
  assert.equal((await upload("am-3", [file("c.ts", 30, 31)])).status, 200);
  // #1 merged 8 days ago, with 4 agent lines in two files, and one line nobody's session wrote.
  assert.equal((await merged(1, 8, [file("a.ts", 1, 2, 3, 9), file("b.ts", 4), file("docs.md", 70)])).body.attribution.now.agent_lines, 4);
  // #2 merged 2 days ago: no age reached. #3 merged 40 days ago: it was 7 days old before any were counted.
  assert.equal((await merged(2, 2, [file("a.ts", 1)])).status, 200);
  assert.equal((await merged(3, 40, [file("c.ts", 30, 31)])).body.attribution.now.agent_lines, 2);
  // #4 has no agent lines to look for, and #5 is not merged.
  assert.equal((await merged(4, 8, [file("docs.md", 71)])).status, 200);
  assert.equal((await call(tokens.ci, "PUT", "/prs", report({ repo, number: 5, created_at: ago(9), files: [file("c.ts", 30)] }))).status, 200);

  // The longest merged first: which ages, and which files to read. No hashes.
  assert.deepEqual(await due(), [
    { number: 3, base_ref: "main", checkpoints: ["30d"], paths: ["c.ts"] },
    { number: 1, base_ref: "main", checkpoints: ["7d"], paths: ["a.ts", "b.ts"] },
  ]);
  assert.deepEqual(await due(tokens.admin), await due());
  assert.equal((await call(tokens.ann, "GET", `/prs/due?repo=${q}`)).status, 403);
  assert.equal((await count(1, [], tokens.ann)).status, 403);
  assert.equal((await call(tokens.ci, "GET", "/prs/due")).status, 400);

  // A file asked for and left out would count as gone: refused, and nothing is kept.
  const partial = await count(1, [file("a.ts", 1, 2, 3)]);
  assert.equal(partial.status, 422);
  assert.match(partial.body.error, /leaves out 1 of the files asked for \(b\.ts\)/);
  assert.equal((await count(5, [file("c.ts", 30)])).status, 422);
  assert.equal((await count(99, [])).status, 404);
  assert.equal((await count(1, [{ path: "a.ts", hashes: ["the line itself"] }])).status, 422);
  // The ages the files were read for are said, and are the only ones kept.
  assert.equal((await call(tokens.ci, "PUT", "/prs/after-merge", { repo, number: 1, files: [] })).status, 422);
  assert.equal((await count(1, [], tokens.ci, ["90d"])).status, 422);
  assert.deepEqual((await count(1, [file("a.ts", 1), file("b.ts")], tokens.ci, ["30d"])).body.stored, []);

  // On main now: a.ts has two of its three agent lines (one of them twice), and b.ts is gone.
  const first = await count(1, [file("a.ts", 1, 3, 3, 77), file("b.ts")]);
  assert.equal(first.status, 200);
  assert.equal(first.body.stored.length, 1);
  const seven = first.body.stored[0];
  assert.deepEqual([seven.checkpoint, seven.agent_lines, seven.surviving], ["7d", 4, 2]);
  assert.ok(seven.age_seconds >= 8 * day && seven.age_seconds < 8 * day + 600, String(seven.age_seconds));

  let page = await detail(1);
  assert.deepEqual(page.after_merge, [seven]);
  // The pull request's own figures are what they were, and so is the history of its reports: a count is not one.
  assert.equal(page.attribution.now.agent_lines, 4);
  assert.deepEqual(page.history.map((row: any) => [row.event, row.agent_lines]), [["closed", 4]]);

  // Counted again with everything back: the count of day 8 stays, and it is not asked for again.
  assert.deepEqual((await count(1, [file("a.ts", 1, 2, 3), file("b.ts", 4)])).body.stored, []);
  assert.deepEqual((await detail(1)).after_merge, [seven]);
  assert.deepEqual((await due()).map((pull: any) => pull.number), [3]);

  // A session uploaded since is compared with the report before it, not with the count on main.
  assert.equal((await upload("am-late", [file("docs.md", 70)])).status, 200);
  page = await detail(1);
  assert.deepEqual(page.history.map((row: any) => row.event), ["match", "closed"]);
  assert.equal(page.history[0].change.reason, "1 session uploaded since: +1 agent lines");
  assert.deepEqual([page.history[0].change.agent_lines_before, page.history[0].agent_lines], [4, 5]);
  assert.deepEqual(page.after_merge, [seven]);

  // 31 days after merging, the next age is due: counted of the lines it has now, with the age it really is.
  await db.query(`UPDATE pull_requests SET merged_at = now() - interval '31 days' WHERE repo = $1 AND number = 1`, [repo]);
  assert.deepEqual((await due()).find((pull: any) => pull.number === 1), { number: 1, base_ref: "main", checkpoints: ["30d"], paths: ["a.ts", "b.ts", "docs.md"] });
  // Files read for 7 days, when 30 was not due yet, say nothing of day 30 however late they arrive.
  assert.deepEqual((await count(1, [file("a.ts"), file("b.ts"), file("docs.md")], tokens.ci, ["7d"])).body.stored, []);
  const later = await count(1, [file("a.ts", 1), file("b.ts"), file("docs.md", 70)]);
  const thirty = later.body.stored[0];
  assert.deepEqual([later.body.stored.length, thirty.checkpoint, thirty.agent_lines, thirty.surviving], [1, "30d", 5, 2]);
  assert.ok(thirty.age_seconds >= 31 * day);
  assert.deepEqual((await detail(1)).after_merge, [seven, thirty]);

  // #3 missed nothing it could have had: 30 days only, taken on day 40.
  const old = await count(3, [file("c.ts", 30, 31)]);
  assert.deepEqual(old.body.stored.map((row: any) => [row.checkpoint, row.agent_lines, row.surviving, Math.floor(row.age_seconds / day)]), [["30d", 2, 2, 40]]);
  assert.deepEqual(await due(), []);

  // Many reports later the counts are still there: they are no part of the 50 reports kept.
  for (let i = 0; i < 52; i++) {
    assert.equal((await merged(3, 40, [file("c.ts", 30, 31)], { commits: 2 + i })).status, 200);
  }
  page = await detail(3);
  assert.equal(page.history.length, 50);
  assert.deepEqual(page.after_merge.map((row: any) => row.checkpoint), ["30d"]);
  // What is looked for is what is counted: the hashes kept, whatever the number of lines beside them says.
  // (Where a repository is shown, files not shown are taken out of the hashes before it is matched again.)
  assert.equal((await merged(6, 8, [file("c.ts", 30, 31)])).body.attribution.now.agent_lines, 2);
  await db.query(`UPDATE pull_sessions SET matched = '{"c.ts": ["${h(30)}"]}' WHERE repo = $1 AND number = 6`, [repo]);
  assert.deepEqual((await count(6, [file("c.ts", 30, 31)])).body.stored.map((row: any) => [row.agent_lines, row.surviving]), [[1, 1]]);
  // and one with no hashes kept has nothing to look for
  assert.equal((await merged(7, 8, [file("c.ts", 30, 31)])).status, 200);
  await db.query(`UPDATE pull_sessions SET matched = '{}' WHERE repo = $1 AND number = 7`, [repo]);
  assert.deepEqual(await due(), []);
  assert.deepEqual((await count(7, [file("c.ts", 30, 31)])).body.stored, []);
  // Another organisation sees none of them.
  await newOrg(db, "org-after");
  assert.deepEqual(await db.asOrg("org-after", (scoped) => scoped.query(`SELECT 1 FROM pull_after_merge`)), []);
  assert.equal((await db.asOrg("default", (scoped) => scoped.query(`SELECT 1 FROM pull_after_merge WHERE repo = $1`, [repo]))).length, 4);
});

test("pull requests and sessions from before the cost was shown have one after the upgrade", async (t) => {
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-cost-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const old = await openDb(url, { migrations: migrationAt("ALTER TABLE sessions ADD COLUMN hashed_lines") });
  await old.query(`INSERT INTO orgs (id, name) VALUES ('old-cost', 'Old')`);
  const lines = JSON.stringify([{ path: "a.ts", hashes: [h(1), h(2), h(3)] }, { path: "b.ts", hashes: [h(4)] }, { path: "c.ts" }]);
  await old.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, cost_usd, cost_source, payload) VALUES
       ('old-cost', 'm1', 'claude-code', 's1', 'ann@example.com', 'metadata', 8, 'recorded', $1::jsonb),
       ('old-cost', 'm1', 'claude-code', 's2', 'ann@example.com', 'metadata', 1, 'recorded', '{"session":{}}')`,
    [JSON.stringify({ session: {}, lines: JSON.parse(lines) })],
  );
  const attribution = `{"first":{"lines":2,"agent_lines":2},"now":{"lines":2,"agent_lines":2,"by":[]},"by":[]}`;
  await old.query(
    `INSERT INTO pull_requests (org_id, repo, number, author, state, first_event, last_event, first_files, last_files, attribution, detail) VALUES
       ('old-cost', 'github.com/acme/old', 1, 'ann', 'merged', 'opened', 'closed', '[]', '[]', $1::jsonb, $2::jsonb),
       ('old-cost', 'github.com/acme/old', 2, 'ann', 'merged', 'opened', 'closed', '[]', '[]', $1::jsonb, NULL),
       ('old-cost', 'github.com/acme/old', 3, 'ann', 'merged', 'opened', 'closed', '[]', '[]', $1::jsonb, $2::jsonb)`,
    [attribution, JSON.stringify({
      files: [],
      sessions: [
        { machine_id: "m1", source: "claude-code", session_id: "s1", lines: 2 },
        { machine_id: "m1", source: "claude-code", session_id: "s0", lines: 0 },
      ],
    })],
  );
  await old.query(`UPDATE pull_requests SET reporter_version = '0.4.0', commits = 7 WHERE org_id = 'old-cost' AND number = 1`);
  await old.close();

  const upgraded = await openDb(url);
  try {
    const hashed = () =>
      upgraded
        .query(`SELECT session_id, hashed_lines FROM sessions WHERE org_id = 'old-cost' ORDER BY session_id`)
        .then((rows) => rows.map((row) => [row.session_id, row.hashed_lines == null ? null : Number(row.hashed_lines)]));
    // not counted by the upgrade itself, which would hold every session meanwhile, but once the server is up
    assert.deepEqual(await hashed(), [["s1", null], ["s2", null]]);
    assert.deepEqual(await countHashedLines(upgraded, 1), { counted: 2, failed: 0 });
    assert.deepEqual(await hashed(), [["s1", 4], ["s2", 0]]);
    assert.deepEqual(await countHashedLines(upgraded), { counted: 0, failed: 0 });
    // the database counts them itself when a payload is stored, whoever stores it: a server from before this too
    await upgraded.query(`UPDATE sessions SET payload = '{"session":{},"lines":[{"path":"a.ts","hashes":["0000000000000001"]}]}' WHERE org_id = 'old-cost' AND session_id = 's2'`);
    assert.deepEqual(await hashed(), [["s1", 4], ["s2", 1]]);
    const upgradedApp = createApp(upgraded);
    const admin = await tokenFor(upgraded, { email: "boss@example.com", role: "admin" }, "old-cost");
    // until the server has charged the sessions it held to their pull requests, what one is charged of
    // each is not known, and is said so
    const early = await (await upgradedApp.request("/api/v1/prs?state=merged", { headers: { authorization: `Bearer ${admin}` } })).json() as any;
    const first = early.pulls.find((p: any) => p.number === 1).cost;
    assert.deepEqual([first.usd, first.sessions_without_cost, first.sessions_uncounted], [null, 1, 1]);
    // and its row says so, where it would have a share; the one with no line in it is no session of it
    const page = await (await upgradedApp.request("/api/v1/prs/detail?repo=github.com/acme/old&number=1", { headers: { authorization: `Bearer ${admin}` } })).json() as any;
    assert.deepEqual(page.sessions.map((s: any) => [s.session_id, s.cost_share_usd, s.uncounted]), [["s1", null, true]]);
    // the first history row is the figures already stored, and the sessions that had lines then
    const kept = (sessions: { session_id: string; lines: number }[]) => sessions.map((s) => [s.session_id, s.lines]).sort();
    assert.equal(page.history.length, 1);
    assert.equal(page.history[0].change.reason, null);
    assert.equal(page.history[0].event, "closed");
    assert.equal(page.history[0].reporter_version, "0.4.0");
    assert.deepEqual([page.history[0].commits, page.history[0].lines, page.history[0].agent_lines], [7, 2, 2]);
    assert.deepEqual(kept(page.history[0].sessions), [["s1", 2]]);
    const bare = await (await upgradedApp.request("/api/v1/prs/detail?repo=github.com/acme/old&number=2", { headers: { authorization: `Bearer ${admin}` } })).json() as any;
    assert.equal(bare.history.length, 1);
    assert.deepEqual(bare.history[0].sessions, []);
    const third = await (await upgradedApp.request("/api/v1/prs/detail?repo=github.com/acme/old&number=3", { headers: { authorization: `Bearer ${admin}` } })).json() as any;
    assert.equal(third.history[0].reporter_version, null);
    assert.deepEqual(kept(third.history[0].sessions), [["s1", 2]]);
    // which it does once it is up, a batch at a time
    let after: SessionAt | null = null;
    while ((after = await upgraded.asOrg("old-cost", (tx) => weighKeptSome(tx, after, 1)))) continue;
    assert.equal(await upgraded.asOrg("old-cost", (tx) => weighKeptSome(tx)), null);
    const list = await (await upgradedApp.request("/api/v1/prs?state=merged", { headers: { authorization: `Bearer ${admin}` } })).json() as any;
    const costs = Object.fromEntries(list.pulls.map((p: any) => [p.number, p.cost && [p.cost.usd, p.cost.estimated, p.cost.sessions_unshared, p.cost.opened_usd]]));
    // these were last reported before what they are matched by was kept: matching again cannot share the lines out, and that is said
    assert.deepEqual(list.pulls.filter((p: any) => p.cost).map((p: any) => [p.matchable, p.cost.sessions_unshared_for_good]), [[false, 1], [false, 1]]);
    // two lines of the session in each of two, and all it cost between them: which lines was not kept, so they
    // may be the same two, and the cost is said to be an estimate; what they were opened with cost is not known.
    // The other was reported before sessions were kept at all.
    assert.deepEqual(costs, { 1: [4, true, 1, null], 2: null, 3: [4, true, 1, null] });
    const summary = await (await upgradedApp.request("/api/v1/prs/summary", { headers: { authorization: `Bearer ${admin}` } })).json() as any;
    // that one has agent lines and no cost: the total is a floor
    assert.deepEqual([summary.total.cost_usd, summary.total.cost_estimated, summary.total.pulls_with_cost_missing], [8, true, 1]);
  } finally {
    await upgraded.close();
  }
});

test("a pull request's local review runs: its sessions', and those of a session in its repository that names it", async () => {
  const run = (id: string, more: Record<string, unknown>) => ({
    id, command: "code-review", via: "skill", ran: "local", status: "ok", subagents: 1, ...more,
  });
  const put = (id: string, lines: number[], reviews: unknown[] | null, remote = "github.com/acme/web") => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T09:00:00Z", lines.length ? [{ path: "rv.ts", model: null, hashes: lines.map(h) }] : []) as any;
    s.session.repo.remote = remote;
    // From a collector that counts review runs: the count is always there.
    if (reviews) Object.assign(s.session, { reviews, counts: { reviews: reviews.length } });
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  await put("rv-a", [4101], [
    run("t1", { at: "2026-11-10T09:30:00Z", effort: "xhigh", findings: 4, estimated_cost_usd: 1.25 }),
    // 09:10 as another offset writes it: the order is by the instant, not the text
    run("t2", { at: "2026-11-10T10:10:00+01:00", effort: "high", pull_number: 41, estimated_cost_usd: 0.5 }),
    // another pull request's
    run("t3", { effort: "high", pull_number: 42, estimated_cost_usd: 9 }),
    // refused before it began: no review ran
    run("t4", { at: "2026-11-10T09:40:00Z", pull_number: 41, status: "rejected" }),
  ]);
  // review-only: no line in it
  await put("rv-b", [], [run("u1", { at: "2026-11-10T09:20:00Z", command: "ultrareview", via: "slash_command", ran: "cloud", pull_number: 41 })]);
  // the same number in another repository
  await put("rv-c", [], [run("x1", { pull_number: 41, estimated_cost_usd: 5 })], "github.com/acme/api");
  // from a collector that did not count them
  await put("rv-d", [4102], null);
  await call(tokens.ci, "PUT", "/prs", report({ number: 41, files: [file("rv.ts", 4101, 4102)] }));

  const expected = {
    runs: 3,
    cloud: 1,
    by_effort: { xhigh: 1, high: 1 },
    findings: 4,
    cost_usd: 1.75,
    sessions_unknown: 1,
    shared_with: 0,
  };
  const detail = await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent("github.com/acme/web")}&number=41`);
  // The page has each run too, in the order the pull request was reviewed in.
  const { each, ...summed } = detail.body.local_reviews;
  assert.deepEqual(summed, expected);
  assert.deepEqual(
    each.map((r: any) => [r.at.slice(11, 16), r.command, r.effort, r.ran, r.names_pull, r.cost_usd, r.findings, r.session_id]),
    [
      ["10:10", "code-review", "high", "local", true, 0.5, null, "rv-a"],
      ["09:20", "ultrareview", null, "cloud", true, null, null, "rv-b"],
      ["09:30", "code-review", "xhigh", "local", false, 1.25, 4, "rv-a"],
    ],
  );
  const listed = (await call(tokens.admin, "GET", "/prs?limit=500")).body.pulls.find((p: any) => p.repo === "github.com/acme/web" && p.number === 41);
  assert.deepEqual(listed.local_reviews, expected);
  // a pull request with no session at all says nothing
  await call(tokens.ci, "PUT", "/prs", report({ number: 44, files: [file("none.ts", 4401)] }));
  assert.equal((await call(tokens.admin, "GET", "/prs?limit=500")).body.pulls.find((p: any) => p.repo === "github.com/acme/web" && p.number === 44).local_reviews, null);

  const rows = (await call(tokens.admin, "GET", "/sessions?limit=200")).body.sessions;
  const runs = (id: string) => rows.find((r: any) => r.session_id === id).review_runs;
  assert.deepEqual([runs("rv-a"), runs("rv-b"), runs("rv-d")], [4, 1, null]);
  // The numbers a session's runs name are kept beside it, each once.
  const named = await db.query<{ session_id: string; review_pulls: unknown }>(
    `SELECT session_id, review_pulls FROM sessions WHERE session_id IN ('rv-a', 'rv-d') ORDER BY session_id`,
  );
  assert.deepEqual(named.map((row) => (typeof row.review_pulls === "string" ? JSON.parse(row.review_pulls) : row.review_pulls)), [[41, 42], []]);

  // On a pull request's own branch, a run that names none is of it: Codex's /review names a branch, not a number.
  const onBranch = (id: string, branch: string, at: string, remote = "github.com/acme/web") => {
    const s = session(id, "codex", "gpt-6-luna", at, []) as any;
    s.session.repo.remote = remote;
    s.session.repo.branch = branch;
    const reviews = [{ id: `${id}-r`, at, command: "review", via: "codex_review", ran: "local", target: "base_branch", status: "ok", subagents: 1, findings: 2, estimated_cost_usd: 0.2 }];
    Object.assign(s.session, { reviews, counts: { reviews: 1 } });
    return call(tokens.ann, "PUT", `/sessions/m1/codex/${id}`, s);
  };
  await call(tokens.ci, "PUT", "/prs", report({ number: 45, head_ref: "feat/branch", base_ref: "main", files: [file("br.ts", 4501)] }));
  await onBranch("cx-on", "feat/branch", "2026-11-10T13:00:00Z");
  await onBranch("cx-other", "feat/elsewhere", "2026-11-10T13:00:00Z");
  const ofBranch = async () => (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent("github.com/acme/web")}&number=45`)).body.local_reviews;
  const before = await ofBranch();
  assert.deepEqual([before.runs, before.findings, before.cost_usd, before.shared_with], [1, 2, 0.2, 0]);
  assert.deepEqual(before.each.map((r: any) => [r.command, r.via, r.target, r.names_pull, r.session_id]), [["review", "codex_review", "base_branch", false, "cx-on"]]);
  // After it is merged, the branch's name may be used again: a later run there is not of it.
  await call(tokens.ci, "PUT", "/prs", report({ number: 45, head_ref: "feat/branch", base_ref: "main", state: "merged", merged_at: "2026-11-10T14:00:00Z", event: "closed", files: [file("br.ts", 4501)] }));
  await onBranch("cx-late", "feat/branch", "2026-11-10T15:00:00Z");
  assert.equal((await ofBranch()).runs, 1);
  // Not where the branch is the one it merges into, as a fork's main is.
  await call(tokens.ci, "PUT", "/prs", report({ number: 46, head_ref: "main", base_ref: "main", files: [file("mn.ts", 4601)] }));
  await onBranch("cx-main", "main", "2026-11-10T13:00:00Z");
  assert.equal((await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent("github.com/acme/web")}&number=46`)).body.local_reviews, null);

  // A branch that has one pull request after another, as develop does: a run is of the one open at the time.
  await call(tokens.ci, "PUT", "/prs", report({ number: 48, head_ref: "develop", base_ref: "main", state: "merged", merged_at: "2026-11-10T12:00:00Z", event: "closed", files: [file("d1.ts", 4801)] }));
  await call(tokens.ci, "PUT", "/prs", report({ number: 49, head_ref: "develop", base_ref: "main", files: [file("d2.ts", 4901)] }));
  await onBranch("cx-d1", "develop", "2026-11-10T11:00:00Z");
  await onBranch("cx-d2", "develop", "2026-11-10T13:00:00Z");
  const sessionsOf = async (number: number) =>
    (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent("github.com/acme/web")}&number=${number}`)).body.local_reviews.each.map((r: any) => r.session_id);
  assert.deepEqual([await sessionsOf(48), await sessionsOf(49)], [["cx-d1"], ["cx-d2"]]);

  // A fork's branch is the fork's: a branch of that name in the repository it merges into is another.
  await call(tokens.ci, "PUT", "/prs", report({ number: 50, head_repo: "github.com/ann/web", head_ref: "feat/fork", base_ref: "main", files: [file("fk.ts", 5001)] }));
  await onBranch("cx-base", "feat/fork", "2026-11-10T13:00:00Z");
  await onBranch("cx-fork", "feat/fork", "2026-11-10T13:00:00Z", "github.com/ann/web");
  assert.deepEqual(await sessionsOf(50), ["cx-fork"]);

  // A matched session that went on after the merge: its later run that names none is not of this one.
  await put("rv-m", [4701], [run("m1", { at: "2026-11-10T09:00:00Z", effort: "constructor" }), run("m2", { at: "2026-11-10T16:00:00Z" })]);
  await call(tokens.ci, "PUT", "/prs", report({ number: 47, state: "merged", merged_at: "2026-11-10T14:00:00Z", event: "closed", files: [file("rv.ts", 4701)] }));
  const merged = (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent("github.com/acme/web")}&number=47`)).body.local_reviews;
  assert.deepEqual(merged.each.map((r: any) => [r.at.slice(11, 16), r.status]), [["09:00", "ok"]]);
  // What was sent as its effort is a string: one that is no effort is not counted by.
  assert.deepEqual(merged.by_effort, {});

  // Matched to a second pull request too: its runs that name none are on each.
  await put("rv-a", [4101, 4301], [run("t1", { effort: "xhigh" })]);
  await call(tokens.ci, "PUT", "/prs", report({ number: 43, files: [file("rv.ts", 4301)] }));
  const again = (await call(tokens.admin, "GET", "/prs?limit=500")).body.pulls.filter((p: any) => p.repo === "github.com/acme/web" && [41, 43].includes(p.number));
  assert.deepEqual(again.map((p: any) => [p.number, p.local_reviews.runs, p.local_reviews.shared_with]), [[43, 1, 1], [41, 2, 1]]);

  // What a session names as a pull request is any number at all: one that can be no pull request's is
  // stored, counts for none, and the pages still answer.
  const big = await put("rv-big", [], [run("b1", { pull_number: 3000000000 }), run("b2", { pull_number: 1e21 }), run("b3", { pull_number: 41 })]);
  assert.equal(big.status, 200);
  for (const path of ["/prs?limit=500", "/prs/summary", `/prs/detail?repo=${encodeURIComponent("github.com/acme/web")}&number=41`])
    assert.equal((await call(tokens.admin, "GET", path)).status, 200, path);
  const kept = await db.query<{ review_pulls: unknown }>(`SELECT review_pulls FROM sessions WHERE session_id = 'rv-big'`);
  assert.deepEqual(typeof kept[0]!.review_pulls === "string" ? JSON.parse(kept[0]!.review_pulls) : kept[0]!.review_pulls, [41]);

  // A matched session that was deleted since: its runs are not known, which is not none.
  await db.query(`DELETE FROM sessions WHERE session_id = 'rv-a'`);
  const gone = (await call(tokens.admin, "GET", "/prs?limit=500")).body.pulls.find((p: any) => p.repo === "github.com/acme/web" && p.number === 43);
  assert.deepEqual([gone.local_reviews.runs, gone.local_reviews.sessions_unknown], [0, 1]);
});

test("a report stores who reviewed and whose feedback each round followed; an old row gets it when matched again; the summary sums by bot", async () => {
  const repo = "github.com/acme/split";
  const BOT = "coderabbitai[bot]";
  const OTHER = "sonarcloud[bot]";
  const when = (minutes: number) => new Date(Date.parse("2026-11-10T12:00:00Z") + minutes * 60_000).toISOString();
  const inline = (author: string, at: string, reply = false) => ({ kind: "inline", author, bot: author.endsWith("[bot]"), at, path: "src/a.ts", line: 1, reply });
  const who = (...logins: string[]) => logins.map((author) => ({ author, bot: author.endsWith("[bot]") }));
  const send = (number: number, more: Record<string, unknown>) =>
    call(tokens.ci, "PUT", "/prs", report({ repo, number, url: `https://github.com/acme/split/pull/${number}`, files: [file("src/a.ts", 1)], ...more }));
  const at = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(repo)}&number=${number}`)).body;
  const merged = { event: "closed", state: "merged", merged_at: "2026-11-11T12:00:00Z" };

  // The Action says whose feedback each round followed: a bot's, then a person's and the bot's; a last comment nothing followed.
  const feedback = [
    inline(BOT, when(1)), inline(BOT, when(2)),
    { kind: "review", author: "bob", bot: false, at: when(11), state: "changes_requested" }, inline(BOT, when(12), true),
    { kind: "conversation", author: "bob", bot: false, at: when(21) }, inline(OTHER, when(22)),
  ];
  // (as the Action that says it does; one that names no version is one from before it did)
  const says = { reporter: { name: "sessionly-action", version: CURRENT_ACTION } };
  assert.equal((await send(1, { ...says, feedback: [], review_round_authors: [] })).status, 200);
  assert.deepEqual((await at(1)).review_split, { reviewers: [], author: null, rounds: { bots: 0, people: 0, both: 0 }, round_authors: [], unknown: null });
  await send(1, { ...says, event: "synchronize", commits: 2, review_rounds: 1, feedback: feedback.slice(0, 2), review_round_authors: [who(BOT)] });
  assert.deepEqual((await at(1)).review_split.rounds, { bots: 1, people: 0, both: 0 });
  const last = { ...says, ...merged, commits: 3, review_rounds: 2, feedback, review_round_authors: [who(BOT), who(BOT, "bob")] };
  await send(1, last);
  const one = (await at(1)).review_split;
  assert.deepEqual([one.rounds, one.round_authors, one.unknown], [{ bots: 1, people: 0, both: 1 }, [who(BOT), who("bob", BOT)], null]);
  assert.deepEqual(
    one.reviewers.map((r: any) => [r.author, r.bot, r.reviews, r.changes_requested, r.inline, r.replies, r.conversation]),
    [[BOT, true, 0, 0, 2, 1, 0], [OTHER, true, 0, 0, 1, 0, 0], ["bob", false, 1, 1, 0, 0, 1]],
  );
  assert.deepEqual([one.reviewers[0].first_at, one.reviewers[0].last_at], [when(1), when(12)]);
  // nothing of the author's among them: no row for the author
  assert.equal(one.author, null);
  // the list has the rounds by kind, and leaves who reviewed and who each round followed to the page
  const listed = (await call(tokens.admin, "GET", `/prs?repo=${encodeURIComponent(repo)}&state=merged`)).body.pulls;
  assert.deepEqual(listed.map((p: any) => p.review_split), [{ rounds: one.rounds, unknown: null }]);

  // What it says is taken only whole: not as many rounds as it counted, or not of the shape, and the report is refused.
  const long = Array.from({ length: MAX_ROUND_AUTHORS + 1 }, (_, i) => ({ author: `u${i}`, bot: false }));
  for (const bad of [[who(BOT)], [who(BOT), []], [who(BOT), [{ author: "" }]], [who(BOT), [{ author: "bob" }]], [who(BOT), [{ author: BOT, bot: "true" }]], "two", null, [who(BOT), who(BOT), who(BOT)], [who(BOT), long]]) {
    const refused = await send(1, { ...last, review_round_authors: bad });
    assert.equal(refused.status, 422, JSON.stringify(bad).slice(0, 80));
    assert.match(refused.body.error, /review_round_authors/);
  }
  assert.equal((await send(1, { ...last, review_rounds: MAX_ROUNDS + 1, review_round_authors: Array.from({ length: MAX_ROUNDS + 1 }, () => who(BOT)) })).status, 422);
  // as many rounds as it may name, each of as many as a round may: more names in all than are taken
  const full = Array.from({ length: MAX_ROUNDS }, (_, r) => Array.from({ length: MAX_ROUND_AUTHORS }, (_, i) => ({ author: `u${r}-${i}`, bot: false })));
  assert.ok(MAX_ROUNDS * MAX_ROUND_AUTHORS > MAX_ROUND_NAMES);
  assert.equal((await send(1, { ...last, review_rounds: MAX_ROUNDS, review_round_authors: full })).status, 422);
  assert.deepEqual((await at(1)).review_split, one);

  // An Action from before it said. No round is none; whose feedback any round followed is not known, and who reviewed still is.
  // (with an answer of the author's, which is no review: counted in the author's own row)
  const later = [inline(BOT, when(1)), inline("cy", when(12)), inline("ann", when(13), true)];
  await send(2, { feedback: later.slice(0, 1) });
  assert.deepEqual((await at(2)).review_split.rounds, { bots: 0, people: 0, both: 0 });
  await send(2, { event: "synchronize", commits: 2, review_rounds: 1, feedback: later.slice(0, 1) });
  await send(2, { ...merged, commits: 2, review_rounds: 1, feedback: later });
  const two = (await at(2)).review_split;
  assert.deepEqual([two.rounds, two.round_authors, two.unknown, two.reviewers.map((r: any) => r.author)], [null, null, "action_did_not_say", [BOT, "cy"]]);
  assert.deepEqual([two.author.author, two.author.inline, two.author.replies], ["ann", 0, 1]);
  // One that says, in a report that did not (the one its `backfill` makes up of how the pull request began, should
  // the report after it fail): not even no rounds are known.
  await send(3, { ...says, ...merged, commits: 3, feedback: [inline(BOT, when(1)), inline("dee", when(2))] });
  const three = (await at(3)).review_split;
  assert.deepEqual([three.rounds, three.unknown, three.reviewers.map((r: any) => r.author)], [null, "not_kept", [BOT, "dee"]]);
  // an Action from before reviews and comments were sent: no reviewers to name; no rounds are none, and some are not known
  const none = { reviewers: [], author: null, rounds: { bots: 0, people: 0, both: 0 }, round_authors: [], unknown: null };
  await send(4, { ...merged });
  assert.deepEqual((await at(4)).review_split, none);
  await send(4, { ...merged, review_rounds: 2 });
  assert.deepEqual((await at(4)).review_split, { reviewers: [], author: null, rounds: null, round_authors: null, unknown: "action_did_not_say" });
  await send(4, { ...merged });

  const summary = (await call(tokens.admin, "GET", `/prs/summary?repo=${encodeURIComponent(repo)}&state=merged`)).body;
  assert.deepEqual(summary.by_reviewer, [
    // alone in the first round of the first, and with bob in its second; the rounds of the other two are not known
    { author: BOT, pulls: 3, reviews: 0, changes_requested: 0, inline: 4, replies: 1, conversation: 0, rounds_alone: 1, rounds_shared: 1, pulls_with_rounds_known: 1 },
    { author: OTHER, pulls: 1, reviews: 0, changes_requested: 0, inline: 1, replies: 0, conversation: 0, rounds_alone: 0, rounds_shared: 0, pulls_with_rounds_known: 1 },
    { author: null, pulls: 3, reviews: 1, changes_requested: 1, inline: 2, replies: 0, conversation: 1, rounds_alone: 0, rounds_shared: 1, pulls_with_rounds_known: 1 },
  ]);
  // the sums are those of the pages
  const pages = await Promise.all([1, 2, 3].map(async (n) => (await at(n)).review_split));
  const ofBot = pages.flatMap((split: any) => split.reviewers).filter((r: any) => r.author === BOT);
  assert.equal(ofBot.reduce((sum: number, r: any) => sum + r.inline, 0), summary.by_reviewer[0].inline);

  // a row from before this was worked out: matching again fills it, with no report from GitHub
  const stored = async (number: number) => (await db.query(`SELECT review_split, review_split_at, updated_at FROM pull_requests WHERE repo = $1 AND number = $2`, [repo, number]))[0]!;
  const before = await stored(1);
  await db.query(`UPDATE pull_requests SET review_split = NULL, review_split_rule = NULL, review_split_at = NULL WHERE repo = $1`, [repo]);
  // (its page works it out as it is read, the same; the list and the sums wait for it to be stored)
  assert.deepEqual((await at(1)).review_split, one);
  assert.equal((await stored(1)).review_split, null);
  assert.equal((await call(tokens.admin, "GET", `/prs?repo=${encodeURIComponent(repo)}&state=merged`)).body.pulls.find((p: any) => p.number === 1).review_split, null);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 1 })).status, 200);
  assert.notEqual((await stored(1)).review_split, null);
  assert.deepEqual((await at(1)).review_split, one);
  assert.deepEqual((await stored(1)).updated_at, before.updated_at);
  // and the server goes through the rest once it is up, some at a time, each on its own
  const unsplit = async (atOnce?: number) => {
    const found: PullAt[] = [];
    let after: PullAt | null = null;
    for (;;) {
      const some: PullAt[] = await db.asOrg(DEFAULT_ORG, (tx) => unsplitPulls(tx, after, atOnce));
      if (some.length === 0) return found;
      found.push(...some);
      after = some[some.length - 1]!;
    }
  };
  const mine = async (atOnce?: number) => (await unsplit(atOnce)).filter((pull) => pull.repo === repo).map((pull) => pull.number);
  assert.deepEqual(await mine(1), [2, 3, 4]);
  for (const number of await mine()) await db.asOrg(DEFAULT_ORG, (tx) => splitReviews(tx, repo, number));
  assert.deepEqual([(await at(2)).review_split, (await at(3)).review_split, (await at(4)).review_split], [two, three, none]);
  assert.deepEqual(await mine(), []);
  // one listed and then worked out by someone else (a report, another server) is not worked out again
  await db.query(`UPDATE pull_requests SET review_split = jsonb_set(review_split, '{unknown}', '"kept"') WHERE repo = $1 AND number = 4`, [repo]);
  await db.asOrg(DEFAULT_ORG, (tx) => splitReviews(tx, repo, 4));
  assert.equal((await at(4)).review_split.unknown, "kept");
  await db.query(`UPDATE pull_requests SET review_split = jsonb_set(review_split, '{unknown}', 'null') WHERE repo = $1 AND number = 4`, [repo]);
  // one worked out by a later rule than this server's (a server put back to this version): not read by this one,
  // which does not know what shape it has. Its page has this server's own; it is not in the list, nor summed, and
  // the summary says one is left out
  await db.query(`UPDATE pull_requests SET review_split_rule = 99, review_split = '{"of":"another rule"}' WHERE repo = $1 AND number = 3`, [repo]);
  assert.deepEqual((await at(3)).review_split, three);
  const without = (await call(tokens.admin, "GET", `/prs/summary?repo=${encodeURIComponent(repo)}&state=merged`)).body;
  assert.deepEqual(without.by_reviewer.map((r: any) => [r.author, r.pulls]), [[BOT, 2], [OTHER, 1], [null, 2]]);
  assert.deepEqual([summary.reviewers_pending, without.reviewers_pending], [0, 1]);
  // and worked out again by this one's rule
  assert.deepEqual(await mine(), [3]);
  await db.asOrg(DEFAULT_ORG, (tx) => splitReviews(tx, repo, 3));
  assert.deepEqual([(await at(3)).review_split, await mine()], [three, []]);
  // one whose last report was stored by a server from before this, beside this one: its split is from the report before, and is gone through again
  await db.query(`UPDATE pull_requests SET updated_at = clock_timestamp(), review_rounds = 0 WHERE repo = $1 AND number = 2`, [repo]);
  assert.deepEqual(await mine(), [2]);
  // and until then is not given out as that report's: its page works out that report's own, no rounds from an Action that counted none
  assert.deepEqual([(await at(2)).review_split.rounds, (await at(2)).review_split.unknown], [{ bots: 0, people: 0, both: 0 }, null]);
  assert.deepEqual((await call(tokens.admin, "GET", `/prs?repo=${encodeURIComponent(repo)}&state=merged`)).body.pulls.find((p: any) => p.number === 2).review_split, null);
  await db.asOrg(DEFAULT_ORG, (tx) => splitReviews(tx, repo, 2));
  assert.deepEqual([(await at(2)).review_split.rounds, await mine()], [{ bots: 0, people: 0, both: 0 }, []]);
  // and what the Action said of the rounds of the report before is not that report's: the first had two rounds, a bot's and one of both
  await db.query(`UPDATE pull_requests SET updated_at = clock_timestamp() WHERE repo = $1 AND number = 1`, [repo]);
  await db.asOrg(DEFAULT_ORG, (tx) => splitReviews(tx, repo, 1));
  assert.deepEqual([(await at(1)).review_split.rounds, (await at(1)).review_split.unknown], [null, "not_kept"]);
  // its next report says again
  await send(1, last);
  assert.deepEqual((await at(1)).review_split, one);
  // matching again leaves one that is not from before as it is
  await db.query(`UPDATE pull_requests SET review_split = jsonb_set(review_split, '{unknown}', '"kept"') WHERE repo = $1 AND number = 2`, [repo]);
  assert.equal((await call(tokens.admin, "POST", "/prs/match", { repo, number: 2 })).status, 200);
  assert.equal((await at(2)).review_split.unknown, "kept");
});

test("old sessions on other branches cannot fill capture gaps in a new pull request", async () => {
  const put = async (id: string, branch: string, day: string, hashes: number[], ended = day, missing = 3, starts = 9) => {
    const data = session(id, "codex", "model", day, [file("capture.rs", ...hashes)]);
    const repo = { ...data.session.repo, remote: "github.com/acme/capture", branch };
    const counts = { shell_capture: { starts, missing_ends: missing, ...(missing >= 2 ? { recovered: 2 } : {}) } };
    const upload = { ...data, lines: hashes.length ? data.lines : [], session: { ...data.session, repo, ended_at: ended, counts } };
    assert.equal((await call(tokens.ann, "PUT", `/sessions/m1/codex/${id}`, upload)).status, 200);
  };
  await put("other-branch", "old", "2026-10-10T00:00:00Z", [1, 2], "2026-11-03T11:00:00Z");
  await put("early-on-branch", "new", "2026-10-10T00:00:00Z", [3]);
  await put("started-before-switch", "main", "2026-11-10T00:00:00Z", [4, 5]);
  const pr = report({ repo: "github.com/acme/capture", head_ref: "new", files: [file("capture.rs", 1, 2, 3, 4, 5)] });
  const result = await call(tokens.ci, "PUT", "/prs", pr);
  assert.equal(result.body.attribution.now.agent_lines, 3);
  assert.deepEqual(result.body.attribution.shell_capture, { starts: 18, missing_ends: 6, recovered: 4 });
  const current = async () => (await call(tokens.admin, "GET", "/prs/detail?repo=github.com/acme/capture&number=7")).body.attribution;
  // A completion catches up without changing any line hashes.
  await put("started-before-switch", "main", "2026-11-10T00:00:00Z", [4, 5], undefined, 1);
  assert.deepEqual((await current()).shell_capture, { starts: 18, missing_ends: 4, recovered: 2 });
  await put("started-before-switch", "main", "2026-11-10T00:00:00Z", [4, 5], undefined, 1, 20);
  assert.equal((await current()).shell_capture.starts, 29);
  // Only the end time changes, bringing this session inside the window.
  await put("other-branch", "old", "2026-10-10T00:00:00Z", [1, 2], "2026-11-03T13:00:00Z");
  assert.equal((await current()).now.agent_lines, 5);
  await put("other-branch", "old", "2026-10-10T00:00:00Z", [], "2026-11-03T13:00:00Z", 0);
  assert.equal((await current()).now.agent_lines, 3);
});

test("pull requests whose comment is behind what the server has are named as stale, with what it is to say, until the Action says it is written", async () => {
  const repo = "github.com/acme/stale";
  const q = encodeURIComponent(repo);
  const behind = async (token = tokens.ci) => (await call(token, "GET", `/prs/stale?repo=${q}`)).body.stale as any[];
  const stale = async () => (await behind()).map((p) => p.number);
  const upload = (id: string, hashes: number[], path = "late.ts") => {
    const s = session(id, "claude-code", "claude-opus-5-5", "2026-11-10T00:00:00Z", [file(path, ...hashes)]);
    s.session.repo.remote = repo;
    return call(tokens.ann, "PUT", `/sessions/m1/claude-code/${id}`, s);
  };
  const reported = (number: number, event: string, more: Record<string, unknown> = {}) =>
    call(tokens.ci, "PUT", "/prs", report({ repo, number, event, files: [file("late.ts", 1, 2, 3)], ...more }));
  const commented = (number: number, more: Record<string, unknown> = {}, token = tokens.ci) =>
    call(token, "PUT", "/prs/comment", { repo, number, written: true, ...more });
  /** Report, and write the comment from that report's answer, as a run of the Action does. */
  const written = async (number: number, event: string, more: Record<string, unknown> = {}) => {
    const answer = (await reported(number, event, more)).body;
    assert.match(answer.reported_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    assert.deepEqual((await commented(number, { as_of: answer.reported_at })).body, { stored: true });
    return answer;
  };

  // Opened by an agent still in the turn that wrote it: nothing of its session is there yet, and the comment says so.
  assert.equal((await written(1, "opened")).attribution.now.agent_lines, 0);
  // One nobody wrote a comment on, and one merged long ago with one.
  assert.equal((await reported(2, "opened")).status, 200);
  await written(3, "closed", { state: "merged", merged_at: "2026-11-12T00:00:00Z" });
  assert.deepEqual(await stale(), []);
  // The turn ends and its lines arrive: the figures move, and the comment is behind.
  assert.equal((await upload("late-1", [1, 2])).status, 200);
  assert.equal((await call(tokens.admin, "GET", `/prs/detail?repo=${q}&number=2`)).body.attribution.now.agent_lines, 2);
  // Only the one with a comment that is not long closed, with the figures as they are and what its last report was.
  const [one, ...rest] = await behind();
  assert.deepEqual([rest, one.number, one.event, one.files_without_diff, one.attribution.now.agent_lines], [[], 1, "opened", 0, 2]);
  assert.deepEqual(one.attribution, (await call(tokens.admin, "GET", `/prs/detail?repo=${q}&number=1`)).body.attribution);
  assert.deepEqual((await behind(tokens.admin)).map((p) => p.number), [1]);
  assert.equal((await call(tokens.ann, "GET", `/prs/stale?repo=${q}`)).status, 403);
  assert.equal((await call(tokens.ci, "GET", "/prs/stale")).status, 400);
  // The same upload again changes nothing, and neither does being read: it is named until its comment is written.
  assert.equal((await upload("late-1", [1, 2])).status, 200);
  assert.deepEqual(await stale(), [1]);
  // Written from those figures, as of when the server gave them.
  assert.equal((await commented(1, { as_of: one.as_of })).status, 200);
  assert.deepEqual(await stale(), []);
  // The same upload once more is no change, and the comment stays as good as it is.
  assert.equal((await upload("late-1", [1, 2])).status, 200);
  assert.deepEqual(await stale(), []);
  // Behind again when more arrives.
  assert.equal((await upload("late-1", [1, 2, 3])).status, 200);
  assert.deepEqual(await stale(), [1]);
  const again = await written(1, "synchronize");
  assert.deepEqual(await stale(), []);
  // A report that writes no comment (several reported at once, each night) and changes nothing the comment says
  // leaves it as good as it was; one that changes the figures puts it behind.
  assert.equal((await reported(1, "manual")).status, 200);
  assert.deepEqual(await stale(), []);
  const more = { files: [file("late.ts", 1, 2, 3, 4)] };
  assert.equal((await reported(1, "manual", more)).status, 200);
  assert.deepEqual(await stale(), [1]);
  // A run that says an earlier time than the figures are of leaves it behind, as the comment then is.
  await written(1, "synchronize", more);
  assert.deepEqual(await stale(), []);
  assert.equal((await commented(1, { as_of: again.reported_at })).status, 200);
  assert.deepEqual(await stale(), [1]);
  // With no time said, as of its latest report: also one that changed the figures itself, and not as of what arrived since.
  assert.equal((await commented(1)).status, 200);
  assert.deepEqual(await stale(), []);
  assert.equal((await reported(1, "manual", { files: [file("late.ts", 1, 2, 3, 4, 5)] })).status, 200);
  assert.equal((await commented(1)).status, 200);
  assert.deepEqual(await stale(), []);
  assert.equal((await upload("late-1", [1, 2, 3, 4, 5])).status, 200);
  assert.equal((await commented(1)).status, 200);
  assert.deepEqual(await stale(), [1]);
  assert.equal((await upload("late-1", [1, 2, 3])).status, 200);
  await written(1, "synchronize", more);
  assert.deepEqual(await stale(), []);
  // Found to have no comment: not named again, whatever arrives.
  assert.equal((await upload("late-1", [1, 2, 3, 4])).status, 200);
  assert.deepEqual(await stale(), [1]);
  assert.equal((await commented(1, { written: false })).status, 200);
  assert.equal((await upload("late-1", [1, 2, 3])).status, 200);
  assert.deepEqual(await stale(), []);

  // Merged before its lines arrived (an agent that merges in the turn that wrote them): named for a week after.
  const merged = new Date(Date.now() - 86_400_000).toISOString();
  const other = { files: [file("merged.ts", 7, 8)] };
  await written(4, "opened", other);
  assert.equal((await written(4, "closed", { ...other, state: "merged", merged_at: merged })).attribution.now.agent_lines, 0);
  assert.equal((await upload("late-3", [7, 8], "merged.ts")).status, 200);
  assert.deepEqual(await stale(), [4]);
  // The ones longest behind first.
  for (const number of [5, 6]) await written(number, "opened", { files: [file(`quiet-${number}.ts`, 9)] });
  for (const number of [6, 5]) assert.equal((await reported(number, "manual", { files: [file(`quiet-${number}.ts`, 9, 10)] })).status, 200);
  assert.deepEqual(await stale(), [4, 6, 5]);

  // Reported again a while after it was opened, it is kept as that; unless another run reported it meanwhile
  // (a review), which is then what it was last reported as, in the answer too.
  const quiet = (number: number) => ({ files: [file(`settled-${number}.ts`, 11)] });
  await reported(8, "opened", quiet(8));
  assert.equal((await reported(8, "settled", quiet(8))).body.event, "settled");
  await reported(9, "opened", quiet(9));
  assert.equal((await reported(9, "review", quiet(9))).body.event, "review");
  assert.equal((await reported(9, "settled", quiet(9))).body.event, "review");
  const kept = (await call(tokens.admin, "GET", `/prs/detail?repo=${q}&number=9`)).body;
  assert.deepEqual(kept.history.map((h: { event: string }) => h.event).filter((event: string) => event === "settled"), []);

  // Who may say so, and of what.
  assert.equal((await commented(1, {}, tokens.ann)).status, 403);
  assert.equal((await commented(99)).status, 404);
  for (const body of [{ repo, number: 1 }, { repo, number: 0, written: true }, { repo, number: 2 ** 31, written: true }, { number: 1, written: true }, { repo, number: 1, written: "yes" }, { repo, number: 1, written: true, as_of: "yesterday" }, { repo, number: 1, written: true, as_of: 5 }]) {
    assert.equal((await call(tokens.ci, "PUT", "/prs/comment", body)).status, 400, JSON.stringify(body));
  }
});

test("review value: what followed each reviewer's comments and each run's findings, and what a bot costs by the price an admin entered", async () => {
  const repo = "github.com/acme/value";
  const BOT = "valuebot[bot]";
  const s = session("va-1", "claude-code", "claude-opus-5-5", "2026-03-05T09:00:00Z", [{ path: "va.ts", model: null, hashes: [h(5101)] }]) as any;
  s.session.repo.remote = repo;
  const run = (id: string, more: Record<string, unknown>) => ({ id, command: "code-review", via: "skill", ran: "local", status: "ok", subagents: 1, ...more });
  Object.assign(s.session, {
    counts: { reviews: 2 },
    reviews: [
      // three found, two of them pointing somewhere
      run("t1", { at: "2026-03-05T09:30:00Z", effort: "high", findings: 3, estimated_cost_usd: 0.6, locations: [{ path: "src/a.ts", line: 10 }, { path: "src/b.ts", line: 4 }] }),
      run("t2", { at: "2026-03-05T09:40:00Z", command: "ultrareview", ran: "cloud", effort: "ultra", findings: 2, locations: [{ path: "src/a.ts", line: 3 }] }),
    ],
  });
  assert.equal((await call(tokens.ann, "PUT", "/sessions/m1/claude-code/va-1", s)).status, 200);
  const feedback = [
    { kind: "inline", author: BOT, bot: true, at: "2026-03-05T12:01:00Z", path: "src/a.ts", line: 10 },
    { kind: "inline", author: BOT, bot: true, at: "2026-03-05T12:02:00Z", path: "src/b.ts", line: 4 },
  ];
  const send = (number: number, more: Record<string, unknown>) =>
    call(tokens.ci, "PUT", "/prs", report({ repo, number, url: null, created_at: "2026-03-05T12:00:00Z", files: [file("va.ts", 5101)], ...more }));
  const summary = async () => (await call(tokens.admin, "GET", `/prs/summary?repo_is=${encodeURIComponent(repo)}`)).body;
  const detail = async (number: number) => (await call(tokens.admin, "GET", `/prs/detail?repo=${encodeURIComponent(repo)}&number=${number}`)).body;

  // An Action from before 0.7.0 says nothing of what followed: all of it is not known, which is not unchanged.
  assert.equal((await send(1, { feedback })).status, 200);
  await send(2, { files: [file("vb.ts", 5102)] });
  const before = await summary();
  assert.deepEqual(before.review_value.map((r: any) => [r.reviewer, r.pulls, r.items, r.changed, r.unchanged, r.unknown, r.cost_usd]), [
    [{ kind: "bot", login: BOT }, 1, 2, 0, 0, 2, null],
    [{ kind: "local", command: "code-review", effort: "high" }, 1, 3, 0, 0, 3, 0.6],
    [{ kind: "local", command: "ultrareview", effort: "ultra" }, 1, 2, 0, 0, 2, null],
  ]);
  assert.equal((await detail(1)).review_outcomes, null);

  // The Action asks where the runs' findings point: path, line and time, nothing they say.
  assert.equal((await call(tokens.ann, "GET", `/prs/findings?repo=${encodeURIComponent(repo)}&number=1`)).status, 403);
  const asked = (await call(tokens.ci, "GET", `/prs/findings?repo=${encodeURIComponent(repo)}&number=1`)).body;
  assert.deepEqual(asked.runs.map((r: any) => [r.at, r.locations]), [
    ["2026-03-05T09:30:00Z", [{ path: "src/a.ts", line: 10 }, { path: "src/b.ts", line: 4 }]],
    ["2026-03-05T09:40:00Z", [{ path: "src/a.ts", line: 3 }]],
  ]);
  assert.ok(asked.runs.every((r: any) => /^[0-9a-f]{16}$/.test(r.key)));
  assert.deepEqual((await call(tokens.ci, "GET", `/prs/findings?repo=${encodeURIComponent(repo)}&number=2`)).body, { runs: [] });
  const [first, second] = asked.runs.map((r: any) => r.key);

  // And says what followed them, and each reviewer's comments.
  const outcomes = {
    review_outcomes: { [BOT]: { changed: 1, applied: 1, unchanged: 0, unknown: 0 } },
    run_outcomes: { [first]: { changed: 1, unchanged: 1, unknown: 0 } },
  };
  assert.equal((await send(1, { event: "synchronize", feedback, ...outcomes })).status, 200);
  const page = await detail(1);
  assert.deepEqual(page.review_outcomes, outcomes.review_outcomes);
  // the finding that names no file is not known; a run the Action said nothing of, all of it
  assert.deepEqual(page.local_reviews.each.map((r: any) => [r.key, r.outcomes]), [
    [first, { changed: 1, unchanged: 1, unknown: 1 }],
    [second, { changed: 0, unchanged: 0, unknown: 2 }],
  ]);
  // A report that says nothing of them, or of some, keeps what was said; one that says replaces it.
  await send(1, { event: "synchronize", feedback });
  assert.deepEqual((await detail(1)).review_outcomes, outcomes.review_outcomes);
  await send(1, { event: "synchronize", feedback, review_outcomes: { bob: { changed: 0, applied: 0, unchanged: 1, unknown: 0 } }, run_outcomes: {} });
  assert.deepEqual((await detail(1)).review_outcomes, { ...outcomes.review_outcomes, bob: { changed: 0, applied: 0, unchanged: 1, unknown: 0 } });
  assert.deepEqual((await detail(1)).local_reviews.each[0].outcomes, { changed: 1, unchanged: 1, unknown: 1 });
  // never more than a run found, whatever a report says
  await send(1, { event: "synchronize", feedback, ...outcomes, run_outcomes: { [first]: { changed: 9, unchanged: 9, unknown: 0 } } });
  assert.deepEqual((await detail(1)).local_reviews.each[0].outcomes, { changed: 3, unchanged: 0, unknown: 0 });
  await send(1, { event: "synchronize", feedback, ...outcomes });
  for (const bad of [{ review_outcomes: { [BOT]: { changed: -1 } } }, { review_outcomes: [] }, { run_outcomes: { "not-a-key": { changed: 1 } } }, { review_outcomes: { "": { changed: 1 } } }]) {
    assert.equal((await send(1, bad)).status, 422, JSON.stringify(bad));
  }

  // Prices: anyone who reads pull requests reads them; only an admin sets them.
  assert.deepEqual((await call(tokens.admin, "GET", "/review-prices")).body, { prices: [] });
  assert.equal((await call(tokens.ann, "GET", "/review-prices")).status, 403);
  const price = { login: BOT, per: "seat_month", usd: 30, seats: 1 };
  assert.equal((await call(tokens.ann, "PUT", "/review-prices", { prices: [price] })).status, 403);
  assert.equal((await call(tokens.ci, "PUT", "/review-prices", { prices: [price] })).status, 403);
  for (const bad of [{}, { prices: [{ ...price, per: "year" }] }, { prices: [{ ...price, usd: -1 }] }, { prices: [price, price] }, { prices: [{ ...price, per: "pull_request", seats: 3 }] }, { prices: [{ ...price, login: "" }] }]) {
    assert.equal((await call(tokens.admin, "PUT", "/review-prices", bad)).status, 400, JSON.stringify(bad));
  }
  const set = (await call(tokens.admin, "PUT", "/review-prices", { prices: [price] })).body.prices;
  assert.equal(set.length, 1);
  // the same price again keeps when it was entered
  assert.equal((await call(tokens.admin, "PUT", "/review-prices", { prices: [price] })).body.prices[0].since, set[0].since);

  // March has two pull requests, one the bot reviewed: its seat is all on that one, and half on each of the two.
  const [bot, high, ultra] = (await summary()).review_value;
  assert.deepEqual(bot, {
    reviewer: { kind: "bot", login: BOT }, pulls: 1, items: 2, items_known: true, changed: 1, applied_suggestions: 1, unchanged: 0, unknown: 0, rounds_alone: 0, pulls_with_rounds_known: 1,
    cost_usd: 30, cost_per_reviewed_pull_usd: 30, cost_per_month_pull_usd: 15, cost_per_change_usd: 15, cost_is_floor: false, too_few: true, price_since: set[0].since,
  });
  assert.deepEqual([high.items, high.changed, high.unchanged, high.unknown, high.cost_usd, high.cost_per_change_usd, high.cost_is_floor], [3, 1, 1, 1, 0.6, 0.6, true]);
  assert.deepEqual([ultra.items, ultra.unknown, ultra.cost_usd], [2, 2, null]);
  assert.deepEqual((await summary()).merge_hours, { bot_reviewed: { pulls: 0, median_hours: null }, not_bot_reviewed: { pulls: 0, median_hours: null } });

  // By the pull request, and none at all: what is not entered is not known.
  await call(tokens.admin, "PUT", "/review-prices", { prices: [{ login: BOT, per: "pull_request", usd: 12 }] });
  assert.deepEqual([(await summary()).review_value[0].cost_usd, (await summary()).review_value[0].cost_per_month_pull_usd], [12, null]);
  await call(tokens.admin, "PUT", "/review-prices", { prices: [] });
  assert.equal((await summary()).review_value[0].cost_usd, null);
});
