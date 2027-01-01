import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Upload } from "@sessionly/schema";
import { createApp } from "../src/app.ts";
import { openDb, type Db } from "../src/db.ts";
import { testDb, tokenFor } from "./helpers.ts";

let db: Db;
let app: ReturnType<typeof createApp>;
const tokens = { admin: "", ann: "", bob: "" };

before(async () => {
  db = await testDb();
  app = createApp(db, { bootstrap: { token: "bootstrap-secret", email: "root@example.com" } });
  tokens.admin = await tokenFor(db, { email: "boss@example.com", role: "admin" });
  tokens.ann = await tokenFor(db, { email: "Ann@Example.com", name: "Ann", role: "member" });
  tokens.bob = await tokenFor(db, { email: "bob@example.com", role: "member" });
});
after(() => db.close());

function upload(id: string, overrides: Record<string, unknown> = {}): Upload {
  return {
    schema_version: 1,
    session: {
      schema_version: 1,
      source: "claude-code",
      collector_version: "0.1.0",
      machine_id: "machine-1",
      captured_by: "hooks",
      content: "metadata",
      session_id: id,
      title: null,
      user: { name: "Someone Else", email: "spoofed@example.com" },
      started_at: "2026-11-10T10:00:00Z",
      ended_at: "2026-11-10T10:30:00Z",
      duration_ms: 1_800_000,
      active_ms: 600_000,
      captured_from_start: true,
      repo: { root: "~/src/web", remote: "github.com/acme/web", branch: "main" },
      models: ["claude-opus-5-5"],
      cost: { total_usd: 2, source: "recorded", transcript_estimate_usd: 2, unpriced_requests: 0, untracked_usd: 0 },
      usage: [{ model: "claude-opus-5-5", requests: 3, input_tokens: 10, output_tokens: 500 }],
      counts: { prompts: 2, tool_calls: 10, tool_failures: 1, files_changed: 2, lines_added: 30, lines_removed: 5 },
      prompts: [{ prompt_id: "p1", text: { sha256: "", chars: 20, preview: "" }, outcome: "completed" }],
      tool_calls: [{ tool_use_id: "t1", tool: "Edit", status: "ok", file_path: "src/app.ts" }],
      files: [{ path: "src/app.ts", writes: 1, lines_added: 30, lines_removed: 5 }],
      ...overrides,
    },
    rewrite: {
      measured_at: "2026-11-12T00:00:00Z",
      files_measured: 2,
      files_rewritten: 1,
      lines_added: 20,
      lines_surviving: 12,
      files: [],
    },
  };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function put(token: string, body: Upload | string, address?: string) {
  const s = typeof body === "string" ? undefined : body.session;
  const path = address ?? `/api/v1/sessions/${s?.machine_id}/${s?.source}/${s?.session_id}`;
  return app.request(path, {
    method: "PUT",
    headers: { ...auth(token), "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function get(token: string, path: string) {
  const response = await app.request(`/api/v1${path}`, { headers: auth(token) });
  return { status: response.status, body: (await response.json()) as any };
}

test("every endpoint needs a known token", async () => {
  assert.equal((await app.request("/api/v1/ping")).status, 401);
  assert.equal((await get("nope", "/ping")).status, 401);
  assert.equal((await app.request("/api/v1/summary", { headers: { authorization: "Basic x" } })).status, 401);
  const ping = await get(tokens.ann, "/ping");
  assert.deepEqual(ping, { status: 200, body: { ok: true, org: "default", email: "ann@example.com", name: "Ann", role: "member" } });
  // the bootstrap token from the environment is an admin
  assert.equal((await get("bootstrap-secret", "/me")).body.role, "admin");
  assert.equal((await app.request("/api/v2/ping")).status, 404);
});

test("an upload is stored under the token's owner and can be replaced", async () => {
  assert.equal((await put(tokens.ann, upload("s-ann-1"))).status, 200);
  const stored = await get(tokens.ann, "/sessions/machine-1/claude-code/s-ann-1");
  assert.equal(stored.status, 200);
  // the uploader is who the token says, not what the record claims
  assert.equal(stored.body.owner_email, "ann@example.com");
  assert.equal(stored.body.upload.session.user.email, "spoofed@example.com");
  assert.equal(stored.body.upload.rewrite.lines_surviving, 12);

  // the same session again, changed: replaced, not duplicated
  const changed = upload("s-ann-1", { cost: { total_usd: 5, source: "estimated" } });
  assert.equal((await put(tokens.ann, changed)).status, 200);
  const list = await get(tokens.ann, "/sessions");
  assert.equal(list.body.total, 1);
  assert.equal(list.body.sessions[0].cost_usd, 5);
  assert.equal(list.body.sessions[0].cost_source, "estimated");
  assert.deepEqual(list.body.sessions[0].rewrite, {
    files_measured: 2, files_rewritten: 1, lines_added: 20, lines_surviving: 12,
  });

  // someone else cannot overwrite it
  assert.equal((await put(tokens.bob, upload("s-ann-1"))).status, 409);
});

test("an uploader can take a session back, and nobody else can", async () => {
  const address = "/api/v1/sessions/machine-1/claude-code/s-ann-gone";
  const remove = (token: string) => app.request(address, { method: "DELETE", headers: auth(token) });
  assert.equal((await put(tokens.ann, upload("s-ann-gone"))).status, 200);
  const before = (await get(tokens.ann, "/sessions")).body.total;

  const answer = async (token: string) => {
    const response = await remove(token);
    return [response.status, await response.json()];
  };
  // not Bob's: he has none to take back, and is told so
  assert.deepEqual(await answer(tokens.bob), [200, { removed: false }]);
  assert.equal((await get(tokens.ann, "/sessions")).body.total, before);

  assert.deepEqual(await answer(tokens.ann), [200, { removed: true }]);
  assert.equal((await get(tokens.ann, "/sessions")).body.total, before - 1);
  assert.equal((await get(tokens.ann, "/sessions/machine-1/claude-code/s-ann-gone")).status, 404);
  // again: there is none
  assert.deepEqual(await answer(tokens.ann), [200, { removed: false }]);
});

test("bad uploads are refused with a reason", async () => {
  const refuse = async (response: Response, status: number, text: RegExp) => {
    assert.equal(response.status, status);
    assert.match(JSON.stringify(await response.json()), text);
  };
  await refuse(await put(tokens.ann, "{ not json", "/api/v1/sessions/m/s/x"), 400, /not JSON/);
  await refuse(await put(tokens.ann, upload("a"), "/api/v1/sessions/machine-1/claude-code/b"), 422, /does not match the session/);
  await refuse(await put(tokens.ann, upload("local-1", { content: "local" })), 422, /not for upload/);
  const wrongType = upload("typed");
  (wrongType.session as any).counts.prompts = "many";
  await refuse(await put(tokens.ann, wrongType), 422, /counts\/prompts/);
  const noId = upload("");
  await refuse(await put(tokens.ann, noId, "/api/v1/sessions/machine-1/claude-code/x"), 422, /required/);
  const big = "x".repeat(33 * 1024 * 1024);
  await refuse(await put(tokens.ann, big, "/api/v1/sessions/m/s/x"), 413, /too large/);
});

test("values and fields from a newer binary are accepted", async () => {
  const future = upload("future-1", { captured_by: "telepathy", brand_new_field: { a: 1 } });
  (future.session as any).tool_calls[0].status = "paused";
  (future.session as any).cost.source = "audited";
  assert.equal((await put(tokens.ann, future)).status, 200);
  const stored = await get(tokens.ann, "/sessions/machine-1/claude-code/future-1");
  assert.equal(stored.body.upload.session.brand_new_field.a, 1);
});

test("members see their own sessions, admins see everyone's", async () => {
  await put(tokens.bob, upload("s-bob-1", {
    started_at: "2026-11-11T09:00:00Z",
    repo: { root: "~/src/api", remote: "github.com/acme/api", branch: "dev" },
    models: ["claude-haiku-5-5", "claude-opus-5-5"],
    cost: null,
    title: "Fix 100% of the billing_bug",
  }));
  const ids = (r: any) => r.body.sessions.map((s: any) => s.session_id).sort();
  assert.deepEqual(ids(await get(tokens.bob, "/sessions")), ["s-bob-1"]);
  assert.ok(!ids(await get(tokens.ann, "/sessions")).includes("s-bob-1"));
  assert.ok(ids(await get(tokens.admin, "/sessions")).includes("s-bob-1"));
  assert.ok(ids(await get(tokens.admin, "/sessions")).includes("s-ann-1"));
  assert.equal((await get(tokens.ann, "/sessions/machine-1/claude-code/s-bob-1")).status, 404);
  assert.equal((await get(tokens.admin, "/sessions/machine-1/claude-code/s-bob-1")).status, 200);

  // filters
  const admin = (query: string) => get(tokens.admin, `/sessions?${query}`);
  assert.deepEqual(ids(await admin("user=BOB")), ["s-bob-1"]);
  // `user` contains the text, so one address counts another. `user_is` is that person only.
  assert.deepEqual(ids(await admin("user=example.com")), ["future-1", "s-ann-1", "s-bob-1"]);
  assert.deepEqual(ids(await admin("user_is=ann@example.com")), ["future-1", "s-ann-1"]);
  assert.deepEqual(ids(await admin("user_is=ann")), []);
  assert.equal((await admin("user_is=ann@example.com&limit=1")).body.total, 2);
  assert.deepEqual(ids(await admin("repo=acme/api")), ["s-bob-1"]);
  assert.deepEqual(ids(await admin("model=haiku")), ["s-bob-1"]);
  assert.deepEqual(ids(await admin("q=billing_bug")), ["s-bob-1"]);
  assert.deepEqual(ids(await admin("q=100%25")), ["s-bob-1"]);
  assert.deepEqual(ids(await admin("q=billing%25bug")), []);
  assert.deepEqual(ids(await admin("q=src/app.ts&user=ann")), ["future-1", "s-ann-1"]);
  assert.deepEqual(ids(await admin("since=2026-11-11&until=2026-11-12")), ["s-bob-1"]);
  assert.equal((await admin("limit=1")).body.sessions.length, 1);
  assert.equal((await admin("limit=1")).body.total, 3);
  assert.equal((await admin("limit=1&offset=5")).body.sessions.length, 0);
  assert.equal((await admin("since=yesterday-ish")).status, 400);
  assert.equal((await admin("limit=-1")).status, 400);

  const options = await get(tokens.admin, "/filters");
  assert.deepEqual(options.body.users, ["ann@example.com", "bob@example.com"]);
  assert.deepEqual(options.body.repos, ["github.com/acme/api", "github.com/acme/web"]);
  assert.deepEqual((await get(tokens.bob, "/filters")).body.users, ["bob@example.com"]);
});

test("summary totals per group and overall", async () => {
  const byUser = await get(tokens.admin, "/summary?by=user");
  assert.equal(byUser.status, 200);
  const ann = byUser.body.groups.find((g: any) => g.key === "ann@example.com");
  assert.equal(ann.sessions, 2);
  assert.equal(ann.cost_usd, 7);
  // one estimated, and one with a source this server doesn't know: neither is "recorded"
  assert.equal(ann.sessions_with_estimated_cost, 2);
  assert.equal(ann.active_ms, 1_200_000);
  assert.equal(ann.prompts, 4);
  assert.deepEqual(ann.rewrite, { files_measured: 4, files_rewritten: 2, lines_added: 40, lines_surviving: 24 });
  const bob = byUser.body.groups.find((g: any) => g.key === "bob@example.com");
  assert.equal(bob.cost_usd, 0);
  assert.equal(bob.sessions_without_cost, 1);
  // The active time of the sessions with a cost figure, which is what the cost is of: all of ann's, none of bob's.
  assert.deepEqual([ann.active_ms_with_cost, bob.active_ms_with_cost, bob.active_ms > 0], [1_200_000, 0, true]);
  assert.equal(byUser.body.total.active_ms_with_cost, 1_200_000);
  // And the cost of the sessions that have active time, which is what an hour's cost is of.
  assert.deepEqual([ann.cost_usd_active, bob.cost_usd_active, byUser.body.total.cost_usd_active], [7, 0, 7]);
  assert.equal(byUser.body.total.sessions, 3);
  assert.equal(byUser.body.total.cost_usd, 7);
  // groups are ordered by cost
  assert.equal(byUser.body.groups[0].key, "ann@example.com");

  const keys = async (by: string, token = tokens.admin) =>
    (await get(token, `/summary?by=${by}`)).body.groups.map((g: any) => g.key);
  assert.deepEqual(await keys("repo"), ["github.com/acme/web", "github.com/acme/api"]);
  assert.deepEqual(await keys("model"), ["claude-opus-5-5", "claude-haiku-5-5"]);
  assert.deepEqual(await keys("day"), ["2026-11-10", "2026-11-11"]);
  assert.deepEqual(await keys("user", tokens.bob), ["bob@example.com"]);
  assert.equal((await get(tokens.admin, "/summary?by=planet")).status, 400);

  const none = await get(tokens.admin, "/summary?user=nobody");
  assert.deepEqual(none.body.groups, []);
  assert.equal(none.body.total.sessions, 0);
  assert.equal(none.body.total.cost_usd, 0);
});

test("a summary by day puts a session's cost on each day it was spent on, and the session on the day it started", async () => {
  const cost = (total_usd: number, by_day?: unknown) => ({
    cost: { total_usd, source: "estimated", transcript_estimate_usd: total_usd, unpriced_requests: 0, ...(by_day ? { by_day } : {}) },
  });
  const at = (day: string, hour: string) => ({ started_at: `${day}T${hour}:00:00Z`, ended_at: `${day}T${hour}:30:00Z` });
  // ten dollars over three days, shared out as the days' own figures are (a half of what it came to)
  assert.equal((await put(tokens.ann, upload("byday-long", { ...at("2026-11-20", "22"), ...cost(10, [
    { day: "2026-11-20", usd: 1.5 }, { day: "2026-11-21", usd: 3 }, { day: "2026-11-22", usd: 0.5 },
  ]) }))).status, 200);
  // one that says no days, one with no cost, and some whose days cannot be right: all on the day each started
  await put(tokens.ann, upload("byday-one", { ...at("2026-11-21", "09"), ...cost(2) }));
  await put(tokens.ann, upload("byday-none", { ...at("2026-11-23", "09"), cost: null }));
  await put(tokens.ann, upload("byday-lost", { ...at("2026-11-24", "09"), ...cost(4, [{ day: "1970-01-01", usd: 1 }, { day: "2026-11-24", usd: 1 }]) }));
  await put(tokens.ann, upload("byday-ahead", { ...at("2026-11-24", "10"), ...cost(1, [{ day: "2099-01-01", usd: 1 }]) }));

  const byDay = async (more = "") => (await get(tokens.admin, `/summary?by=day&q=byday-${more}`)).body;
  const { groups, total } = await byDay();
  assert.deepEqual(
    groups.map((g: any) => [g.key, g.cost_usd, g.not_in_pr_usd, g.sessions, g.sessions_without_cost]),
    [
      ["2026-11-20", 3, 3, 1, 0],
      ["2026-11-21", 8, 8, 1, 0],
      // spent on, by a session that started the day before
      ["2026-11-22", 1, 1, 0, 0],
      ["2026-11-23", 0, 0, 1, 1],
      ["2026-11-24", 5, 5, 2, 0],
    ],
  );
  // between them, the total: every dollar once, and every session
  assert.deepEqual([total.cost_usd, total.sessions], [17, 5]);
  assert.equal(groups.reduce((n: number, g: any) => n + g.cost_usd, 0), total.cost_usd);
  assert.equal(groups.reduce((n: number, g: any) => n + g.sessions, 0), total.sessions);
  // its other figures stay on the day it started
  assert.deepEqual(groups.map((g: any) => g.prompts), [2, 2, 0, 2, 4]);

  // a period is of the sessions that started in it, as everywhere: one that began before is not in it, whatever it spent since
  const since = await byDay("&since=2026-11-21");
  assert.deepEqual(since.groups.map((g: any) => [g.key, g.cost_usd]), [["2026-11-21", 2], ["2026-11-23", 0], ["2026-11-24", 5]]);
  assert.equal(since.total.cost_usd, 7);
  // and one that began in it is in it whole, whatever it spent after
  const until = await byDay("&until=2026-11-21");
  assert.deepEqual(until.groups.map((g: any) => [g.key, g.cost_usd]), [["2026-11-20", 3], ["2026-11-21", 6], ["2026-11-22", 1]]);
  assert.equal(until.total.cost_usd, 10);
});

test("a summary by day marks a day's cost as a floor where a session that leaves requests out spent on it", async () => {
  const at = (day: string, hour: string) => ({ started_at: `${day}T${hour}:00:00Z`, ended_at: `${day}T${hour}:30:00Z` });
  // Started on the 10th, and spent on the 10th and the 11th, leaving requests out: both days are at least what they show.
  assert.equal((await put(tokens.ann, upload("floorday-long", { ...at("2026-09-10", "22"), cost: {
    total_usd: 4, source: "partial_estimate", unpriced_requests: 3,
    by_day: [{ day: "2026-09-10", usd: 1 }, { day: "2026-09-11", usd: 3 }],
  } }))).status, 200);
  // Started on the 11th, all of it priced.
  await put(tokens.ann, upload("floorday-whole", { ...at("2026-09-11", "09"), cost: { total_usd: 2, source: "estimated", unpriced_requests: 0 } }));
  // On the 12th, a session that leaves requests out and spent nothing on any day named: all of it on the day it started.
  await put(tokens.ann, upload("floorday-later", { ...at("2026-09-12", "09"), cost: { total_usd: 1, source: "partial_estimate", unpriced_requests: 1 } }));

  const { groups, total } = (await get(tokens.admin, "/summary?by=day&q=floorday-")).body;
  assert.deepEqual(
    groups.map((g: any) => [g.key, g.cost_usd, g.sessions, g.sessions_with_cost_partial]),
    [
      ["2026-09-10", 1, 1, 1],
      // no session that leaves requests out started on it, but one spent on it
      ["2026-09-11", 5, 1, 1],
      ["2026-09-12", 1, 1, 1],
    ],
  );
  assert.equal(total.sessions_with_cost_partial, 2);
});

test("files agents changed, per repository", async () => {
  const withFiles = (id: string, files: unknown[], rewriteFiles: unknown[]) => {
    const u = upload(id, { files });
    u.rewrite!.files = rewriteFiles as never;
    return u;
  };
  await put(tokens.ann, withFiles("files-1",
    [{ path: "src/app.ts", writes: 2, lines_added: 30, lines_removed: 5, created: true },
     { path: "README.md", reads: 1, writes: 0 }],
    [{ path: "src/app.ts", lines_added: 20, lines_surviving: 5, exists: true }]));
  await put(tokens.ann, withFiles("files-2",
    [{ path: "src/app.ts", writes: 1, lines_added: 10, lines_removed: 0 },
     { path: "src/gone.ts", writes: 1, lines_added: 4, lines_removed: 0 }],
    [{ path: "src/app.ts", lines_added: 8, lines_surviving: 8, exists: true },
     { path: "src/gone.ts", lines_added: 4, lines_surviving: 0, exists: false }]));

  const web = await get(tokens.admin, "/files?repo_is=github.com/acme/web&q=files-");
  assert.equal(web.status, 200);
  assert.equal(web.body.total, 2);
  assert.deepEqual(web.body.files.map((f: any) => f.path), ["src/app.ts", "src/gone.ts"]);
  const app = web.body.files[0];
  assert.deepEqual(
    [app.sessions, app.lines_added, app.lines_removed, app.created],
    [2, 40, 5, true],
  );
  assert.deepEqual(app.rewrite, { lines_added: 28, lines_surviving: 13, exists: true });
  assert.equal(web.body.files[1].rewrite.exists, false);
  // a file that was only read is not listed
  assert.ok(!JSON.stringify(web.body).includes("README.md"));

  // exact repository match, the limit, and visibility
  assert.equal((await get(tokens.admin, "/files?repo_is=acme/web")).body.total, 0);
  const limited = await get(tokens.admin, "/files?repo_is=github.com/acme/web&q=files-&limit=1");
  assert.equal(limited.body.files.length, 1);
  assert.equal(limited.body.total, 2);
  assert.equal((await get(tokens.bob, "/files?repo_is=github.com/acme/web")).body.total, 0);
  // a session without a rewrite measurement still lists its files
  const api = await get(tokens.bob, "/files?repo_is=github.com/acme/api");
  assert.equal(api.body.files[0].path, "src/app.ts");
});

test("a file outside the repository is no file of it, from an older collector too", async () => {
  const scratch = "/tmp/claude-1000/-home-ann-src-web/s1/scratchpad/review-837.md";
  const old = upload("outside-1", {
    counts: { prompts: 2, tool_calls: 3, files_read: 2, files_changed: 3, lines_added: 2894, lines_removed: 2 },
    tool_calls: [
      { tool_use_id: "t1", tool: "Edit", status: "ok", file_path: "src/outside.ts" },
      { tool_use_id: "t2", tool: "Write", status: "ok", file_path: scratch },
    ],
    files: [
      { path: "src/outside.ts", reads: 1, writes: 1, lines_added: 10, lines_removed: 2 },
      { path: "/tmp/attr.kggm/github.diff", writes: 1, lines_added: 2844, lines_removed: 0, created: true },
      { path: scratch, reads: 1, writes: 1, lines_added: 40, lines_removed: 0 },
      { path: "C:\\Users\\ann\\notes.md", reads: 1, writes: 0 },
    ],
    instruction_files: ["CLAUDE.md", "~/.claude/CLAUDE.md"],
  });
  old.rewrite = {
    measured_at: "2026-11-12T00:00:00Z",
    files_measured: 2,
    files_rewritten: 1,
    lines_added: 2854,
    lines_surviving: 8,
    files: [
      { path: "src/outside.ts", lines_added: 10, lines_surviving: 8, exists: true },
      { path: "/tmp/attr.kggm/github.diff", lines_added: 2844, lines_surviving: 0, exists: false },
    ],
  };
  assert.equal((await put(tokens.ann, old)).status, 200);

  const stored = await get(tokens.ann, "/sessions/machine-1/claude-code/outside-1");
  const text = JSON.stringify(stored.body.upload);
  assert.ok(!["/tmp", "-home-ann", "~/scratch", "~/.claude", "Users"].some((part) => text.includes(part)), text);
  const s = stored.body.upload.session;
  assert.deepEqual(s.files.map((f: any) => f.path), ["src/outside.ts"]);
  assert.deepEqual(
    [s.counts.files_read, s.counts.files_changed, s.counts.lines_added, s.counts.lines_removed],
    [1, 1, 10, 2],
  );
  assert.deepEqual(s.tool_calls.map((t: any) => t.file_path), ["src/outside.ts", null]);
  assert.deepEqual(s.instruction_files, ["CLAUDE.md"]);

  const listed = (await get(tokens.ann, "/sessions?q=outside-1")).body.sessions[0];
  assert.deepEqual(
    [listed.files_changed, listed.lines_added, listed.lines_removed],
    [1, 10, 2],
  );
  assert.deepEqual(listed.rewrite, { files_measured: 1, files_rewritten: 0, lines_added: 10, lines_surviving: 8 });

  // and the repository's files are its files only, of any session already here
  const files = await get(tokens.admin, "/files?repo_is=github.com/acme/web");
  assert.ok(files.body.files.every((f: any) => !/^([/\\~]|[A-Za-z]:)/.test(f.path)), JSON.stringify(files.body));
});

test("a session in no repository is filed under none", async () => {
  await put(tokens.bob, upload("loose-1", {
    repo: null,
    cwd: "~/Downloads/x",
    files: [{ path: "~/Downloads/x/a.txt", writes: 1, lines_added: 3 }],
    counts: { prompts: 1, files_changed: 1, lines_added: 3 },
  }));
  const listed = (await get(tokens.bob, "/sessions?q=loose-1")).body.sessions[0];
  assert.deepEqual([listed.repo, listed.files_changed, listed.lines_added], [null, 0, 0]);
  assert.ok(!(await get(tokens.admin, "/filters")).body.repos.includes("~/Downloads/x"));
  assert.equal((await get(tokens.bob, "/files?repo_is=~/Downloads/x")).body.total, 0);
});

test("sessions from several agents are told apart", async () => {
  const before = (await get(tokens.admin, "/summary?by=tool")).body;
  assert.deepEqual(before.groups.map((g: any) => g.key), ["claude-code"]);
  assert.deepEqual(before.total.tools, ["claude-code"]);

  const files = [{ path: "src/app.ts", writes: 1, lines_added: 3, lines_removed: 1 }];
  // Cursor records no cost and no model
  await put(tokens.ann, upload("cur-1", { source: "cursor", captured_by: "transcript", models: [], cost: null, usage: [], files }));
  await put(tokens.ann, upload("grok-1", {
    source: "grok",
    captured_by: "transcript",
    models: ["grok-4.7-build"],
    cost: { total_usd: 1, source: "recorded" },
    usage: [],
    files,
  }));

  const byTool = (await get(tokens.admin, "/summary?by=tool")).body;
  const tool = (key: string) => byTool.groups.find((g: any) => g.key === key);
  assert.deepEqual(byTool.groups.map((g: any) => g.key).sort(), ["claude-code", "cursor", "grok"]);
  assert.deepEqual(
    [tool("cursor").sessions, tool("cursor").cost_usd, tool("cursor").sessions_without_cost, tool("cursor").models],
    [1, 0, 1, []],
  );
  assert.deepEqual([tool("grok").cost_usd, tool("grok").models, tool("grok").tools], [1, ["grok-4.7-build"], ["grok"]]);
  assert.equal(tool("claude-code").sessions, before.total.sessions);
  assert.deepEqual(byTool.total.tools, ["claude-code", "cursor", "grok"]);

  // which agents and models worked in a repository, and on a file
  const byRepo = (await get(tokens.admin, "/summary?by=repo")).body;
  const web = byRepo.groups.find((g: any) => g.key === "github.com/acme/web");
  assert.deepEqual(web.tools, ["claude-code", "cursor", "grok"]);
  assert.deepEqual(web.models, ["claude-opus-5-5", "grok-4.7-build"]);
  assert.deepEqual(byRepo.groups.find((g: any) => g.key === "github.com/acme/api").tools, ["claude-code"]);
  const changed = (await get(tokens.admin, "/files?repo_is=github.com/acme/web")).body.files;
  assert.deepEqual(changed.find((f: any) => f.path === "src/app.ts").tools, ["claude-code", "cursor", "grok"]);
  assert.deepEqual(changed.find((f: any) => f.path === "src/gone.ts").tools, ["claude-code"]);

  // one agent at a time
  const ids = (r: any) => r.body.sessions.map((s: any) => s.session_id);
  assert.deepEqual(ids(await get(tokens.admin, "/sessions?tool=cursor")), ["cur-1"]);
  assert.equal((await get(tokens.admin, "/sessions?tool=cursor")).body.sessions[0].source, "cursor");
  assert.deepEqual(ids(await get(tokens.admin, "/sessions?tool=curs")), []);
  assert.equal((await get(tokens.admin, "/summary?by=repo&tool=grok")).body.total.sessions, 1);
  assert.deepEqual(
    (await get(tokens.admin, "/files?tool=grok")).body.files.map((f: any) => [f.path, f.sessions]),
    [["src/app.ts", 1]],
  );
  assert.deepEqual((await get(tokens.admin, "/filters")).body.tools, ["claude-code", "cursor", "grok"]);

  // one model at a time: a session counts under its main model, exactly
  assert.deepEqual(ids(await get(tokens.admin, "/sessions?model_is=grok-4.7-build")), ["grok-1"]);
  assert.deepEqual(ids(await get(tokens.admin, "/sessions?model_is=grok-4.7")), []);
  assert.deepEqual(ids(await get(tokens.admin, "/sessions?model_is=(unknown)")), ["cur-1"]);
  // s-bob-1 used opus too, but mainly haiku
  assert.ok(!ids(await get(tokens.admin, "/sessions?model_is=claude-opus-5-5")).includes("s-bob-1"));
  assert.deepEqual(
    (await get(tokens.admin, "/summary?by=model&model_is=claude-haiku-5-5")).body.groups.map((g: any) => g.key),
    ["claude-haiku-5-5"],
  );
  assert.deepEqual((await get(tokens.bob, "/filters")).body.tools, ["claude-code"]);
  assert.equal((await get(tokens.admin, "/sessions/machine-1/cursor/cur-1")).status, 200);
});

test("the embedded database creates its folder", async (t) => {
  const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const folder = mkdtempSync(join(tmpdir(), "sessionly-db-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const dir = join(folder, "not", "there", "yet");
  const fresh = await openDb(`file:${dir}`);
  await tokenFor(fresh, { email: "a@example.com", role: "member" });
  await fresh.close();
  assert.ok(existsSync(dir));
  // and the data is still there when it is opened again
  const again = await openDb(`file:${dir}`);
  assert.equal((await again.query(`SELECT email FROM tokens`)).length, 1);
  await again.close();
});

test("admins manage tokens; a revoked token stops working", async () => {
  const post = (token: string, body: unknown) =>
    app.request("/api/v1/tokens", {
      method: "POST",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await post(tokens.ann, { email: "x@example.com" })).status, 403);
  assert.equal((await post(tokens.admin, { email: "not-an-email" })).status, 400);
  assert.equal((await post(tokens.admin, { email: "c@example.com", role: "owner" })).status, 400);

  const created = await post(tokens.admin, { email: "Cat@Example.com", name: "Cat" });
  assert.equal(created.status, 201);
  const cat = (await created.json()) as any;
  assert.match(cat.token, /^sly_/);
  assert.equal(cat.role, "member");
  assert.equal((await get(cat.token, "/ping")).body.email, "cat@example.com");

  const listed = await get(tokens.admin, "/tokens");
  const row = listed.body.tokens.find((t: any) => t.id === cat.id);
  assert.ok(row.last_used_at, "use is recorded");
  assert.ok(!JSON.stringify(listed.body).includes(cat.token), "tokens are never listed in clear");

  const revoke = (id: string) =>
    app.request(`/api/v1/tokens/${id}`, { method: "DELETE", headers: auth(tokens.admin) });
  assert.equal((await revoke(cat.id)).status, 200);
  assert.equal((await revoke(cat.id)).status, 404);
  assert.equal((await get(cat.token, "/ping")).status, 401);
});

test("what was still there 1, 7 and 30 days after a session ended is kept, and summed over the sessions measured then", async () => {
  const repo = "github.com/acme/kept";
  const ended = "2026-11-10T10:30:00Z";
  const days = (n: number) => new Date(Date.parse(ended) + n * 86_400_000).toISOString();
  /** A checkpoint measured `age` days after the session ended, which it did `from` days after it first had. */
  const at = (checkpoint: string, surviving: number, age: number, from = 0, more: Record<string, unknown> = {}) => ({
    checkpoint,
    added: 20,
    surviving,
    measured_at: days(from + age),
    age_seconds: age * 86_400,
    ended_at: days(from),
    ...more,
  });
  const send = async (token: string, id: string, checkpoints: unknown[] | undefined, overrides: Record<string, unknown> = {}) => {
    const body = upload(id, { repo: { root: "~/src/kept", remote: repo }, collector_version: "0.14.0", ...overrides });
    const response = await put(token, { ...body, checkpoints } as Upload);
    assert.equal(response.status, 200);
  };
  const kept = async (id: string, source = "claude-code") =>
    ((await get(tokens.admin, `/sessions/machine-1/${source}/${id}`)).body.upload.checkpoints ?? []).map((c: any) => [
      c.checkpoint,
      c.surviving,
      c.age_seconds / 86_400,
    ]);
  const byTool = async () => (await get(tokens.admin, `/summary?by=tool&repo_is=${encodeURIComponent(repo)}`)).body;

  // As an older sessionly sends it, and a session not yet a day old: no checkpoint.
  await send(tokens.ann, "k1", undefined);
  assert.deepEqual(await kept("k1"), []);
  const none = (await byTool()).total;
  assert.deepEqual(none.kept_7d, { lines_added: 0, lines_surviving: 0, sessions_reached: 0, sessions_total: 1 });

  // Day 1 was missed and measured on day 3: kept with the age it really had.
  await send(tokens.ann, "k1", [at("1d", 19, 3)]);
  assert.deepEqual(await kept("k1"), [["1d", 19, 3]]);
  // A later upload brings the next age. What it says of an age already kept is not taken.
  await send(tokens.ann, "k1", [at("7d", 15, 8), at("1d", 5, 9)]);
  assert.deepEqual(await kept("k1"), [["1d", 19, 3], ["7d", 15, 8]]);
  // A machine whose ledger was lost sends none: the ones kept stay.
  await send(tokens.ann, "k1", undefined);
  assert.deepEqual(await kept("k1"), [["1d", 19, 3], ["7d", 15, 8]]);
  // Counts and times are kept, and nothing else sent with one; an age nobody knows is not one.
  await send(tokens.ann, "k1", [at("30d", 12, 31, 0, { path: "SECRET.rs", text: "SECRET line" }), at("2d", 1, 2), at("90d", 1, 90)]);
  assert.deepEqual(await kept("k1"), [["1d", 19, 3], ["7d", 15, 8], ["30d", 12, 31]]);
  const [stored] = await db.query<{ payload: unknown; checkpoints: unknown }>(
    `SELECT payload, checkpoints FROM sessions WHERE session_id = 'k1'`,
  );
  assert.doesNotMatch(JSON.stringify(stored), /SECRET|2d|90d/);

  // Two more sessions: another agent's, measured at 7 days, and one of the same agent that is not that old.
  await send(tokens.bob, "k2", [at("7d", 4, 7)], { source: "cursor", models: ["gpt-5"] });
  await send(tokens.ann, "k3", undefined);
  const summary = await byTool();
  const tool = (key: string) => summary.groups.find((g: any) => g.key === key);
  assert.deepEqual(tool("claude-code").kept_7d, { lines_added: 20, lines_surviving: 15, sessions_reached: 1, sessions_total: 2 });
  assert.deepEqual(tool("claude-code").kept_30d, { lines_added: 20, lines_surviving: 12, sessions_reached: 1, sessions_total: 2 });
  assert.deepEqual(tool("cursor").kept_7d, { lines_added: 20, lines_surviving: 4, sessions_reached: 1, sessions_total: 1 });
  // no session of it has reached 30 days
  assert.deepEqual(tool("cursor").kept_30d, { lines_added: 0, lines_surviving: 0, sessions_reached: 0, sessions_total: 1 });
  assert.deepEqual(summary.total.kept_7d, { lines_added: 40, lines_surviving: 19, sessions_reached: 2, sessions_total: 3 });
  assert.deepEqual(summary.total.kept_1d, { lines_added: 20, lines_surviving: 19, sessions_reached: 1, sessions_total: 3 });
  // the latest measurement is beside them, as before
  assert.deepEqual(summary.total.rewrite.lines_added, 60);
  const byModel = (await get(tokens.admin, `/summary?by=model&repo_is=${encodeURIComponent(repo)}`)).body.groups;
  assert.deepEqual(
    byModel.map((g: any) => [g.key, g.kept_7d.sessions_reached, g.kept_7d.sessions_total]).sort(),
    [["claude-opus-5-5", 1, 2], ["gpt-5", 1, 1]],
  );

  // The session went on until day 10: the checkpoints counted from its first end are of a session
  // that had not ended, and go, whenever they were measured. Its ages count from the new end.
  await send(tokens.ann, "k1", [at("1d", 18, 2, 10)], { ended_at: days(10) });
  assert.deepEqual(await kept("k1"), [["1d", 18, 2]]);
  // With the end unchanged, one taken late is kept as late as it was; one that says another end is not.
  await send(tokens.ann, "k1", [at("7d", 14, 9, 10), at("30d", 9, 31, 0)], { ended_at: days(10) });
  assert.deepEqual(await kept("k1"), [["1d", 18, 2], ["7d", 14, 9]]);
  // Nor is one measured before the session was as old as the age it is for.
  await send(tokens.ann, "k1", [at("30d", 9, 29, 10)], { ended_at: days(10) });
  assert.deepEqual(await kept("k1"), [["1d", 18, 2], ["7d", 14, 9]]);

  // A day's checkpoint taken late, on day 7, and then the end is read again as day 6. The measurement
  // is a day after that end too, and is still not its checkpoint: it was counted from the other. What
  // the machine measures next, from this end, is the one kept.
  await send(tokens.ann, "k-reread", [at("1d", 19, 7)]);
  assert.deepEqual(await kept("k-reread"), [["1d", 19, 7]]);
  await send(tokens.ann, "k-reread", [at("1d", 19, 7)], { ended_at: days(6) });
  assert.deepEqual(await kept("k-reread"), []);
  await send(tokens.ann, "k-reread", [at("1d", 17, 2, 6)], { ended_at: days(6) });
  assert.deepEqual(await kept("k-reread"), [["1d", 17, 2]]);
  // A session with no end has no age, and so no checkpoint: the ones it had go, and none is taken.
  await send(tokens.ann, "k-reread", [at("1d", 17, 2, 6)], { ended_at: null });
  assert.deepEqual(await kept("k-reread"), []);

  // Two first uploads of one session at once: each brings a checkpoint, and both are kept.
  const twice = (checkpoint: unknown) => put(tokens.ann, { ...upload("k-twice", { repo: { root: "~/src/kept", remote: repo }, collector_version: "0.14.0" }), checkpoints: [checkpoint] } as Upload);
  const both = await Promise.all([twice(at("1d", 19, 1)), twice(at("7d", 15, 7))]);
  assert.deepEqual(both.map((response) => response.status), [200, 200]);
  assert.deepEqual(await kept("k-twice"), [["1d", 19, 1], ["7d", 15, 7]]);
});

test("what later commits did 1, 7 and 30 days after a session ended is kept as checkpoints are, and summed", async () => {
  const repo = "github.com/acme/later";
  const ended = "2026-11-10T10:30:00Z";
  const days = (n: number) => new Date(Date.parse(ended) + n * 86_400_000).toISOString();
  /** An age's count taken `age` days after the session ended, which it did `from` days after it first had. */
  const at = (checkpoint: string, counts: Record<string, unknown>, age: number, from = 0) => ({
    checkpoint,
    lines_tracked: 40,
    fix_commits: 0,
    likely_fix_commits: 0,
    lines_fixed: 0,
    rework_commits: 0,
    lines_reworked: 0,
    revert_commits: 0,
    lines_reverted: 0,
    relanded: false,
    computed_at: days(from + age),
    age_seconds: age * 86_400,
    ended_at: days(from),
    late: false,
    scope: "head_and_default",
    ...counts,
  });
  const send = async (token: string, id: string, outcomes: unknown[] | undefined, overrides: Record<string, unknown> = {}) => {
    const body = upload(id, { repo: { root: "~/src/later", remote: repo }, ...overrides });
    assert.equal((await put(token, { ...body, outcomes } as Upload)).status, 200);
  };
  const kept = async (id: string, source = "claude-code") =>
    ((await get(tokens.admin, `/sessions/machine-1/${source}/${id}`)).body.upload.outcomes ?? []).map((o: any) => [
      o.checkpoint,
      o.fix_commits,
      o.age_seconds / 86_400,
    ]);
  const byTool = async () => (await get(tokens.admin, `/summary?by=tool&repo_is=${encodeURIComponent(repo)}`)).body;

  // As an older sessionly sends it: none.
  await send(tokens.ann, "o1", undefined);
  assert.deepEqual(await kept("o1"), []);
  assert.equal((await byTool()).total.outcomes_7d.sessions_reached, 0);

  const cursorFixed = { source: "cursor", fix_commits: 1, likely_fix_commits: 1, lines_fixed: 2, revert_commits: 0, lines_reverted: 0, rework_commits: 0, lines_reworked: 0 };
  await send(tokens.ann, "o1", [
    at("1d", {}, 1),
    at(
      "7d",
      {
        fix_commits: 2,
        likely_fix_commits: 5,
        lines_fixed: 3.5,
        // Another agent's commits: no more of them between them than of all, one entry for each agent, and an agent by a name only.
        by_agent: [{ ...cursorFixed, fix_commits: 3, likely_fix_commits: 9 }, { ...cursorFixed, fix_commits: 2 }, { ...cursorFixed, source: "SECRET name/" }, { ...cursorFixed, source: "codex", fix_commits: 1, lines_fixed: 1 }],
      },
      8,
    ),
  ]);
  assert.deepEqual(await kept("o1"), [["1d", 0, 1], ["7d", 2, 8]]);
  // One kept is not replaced; a lost ledger sends none and takes none away; one counted too early is not taken.
  await send(tokens.ann, "o1", [at("7d", { fix_commits: 9 }, 9), at("30d", {}, 29)]);
  await send(tokens.ann, "o1", undefined);
  assert.deepEqual(await kept("o1"), [["1d", 0, 1], ["7d", 2, 8]]);
  // Counts, times and the scope are kept, and nothing else sent with one.
  await send(tokens.ann, "o1", [{ ...at("30d", { revert_commits: 1, lines_reverted: 40, scope: "SECRET" }, 31), sha: "SECRETSHA", subject: "SECRET subject" }]);
  const [stored] = await db.query<{ payload: unknown; outcomes: unknown }>(`SELECT payload, outcomes FROM sessions WHERE session_id = 'o1'`);
  assert.doesNotMatch(JSON.stringify(stored), /SECRET/);

  // Another agent's session, reverted and relanded by day 30; and one not yet a week old.
  await send(tokens.bob, "o2", [at("7d", { rework_commits: 1, lines_reworked: 2, by_agent: [{ ...cursorFixed, fix_commits: 0, likely_fix_commits: 0, lines_fixed: 0, rework_commits: 1, lines_reworked: 2 }] }, 7), at("30d", { revert_commits: 1, relanded: true }, 30)], {
    source: "cursor",
  });
  await send(tokens.ann, "o3", [at("1d", {}, 1)]);
  const summary = await byTool();
  const tool = (key: string) => summary.groups.find((g: any) => g.key === key);
  assert.deepEqual(tool("claude-code").outcomes_7d, {
    sessions_reached: 1,
    sessions_total: 2,
    lines_tracked: 40,
    sessions_with_fix: 1,
    fix_commits: 2,
    // No more likely fixes than fixes.
    likely_fix_commits: 2,
    lines_fixed: 3.5,
    sessions_reverted: 0,
    revert_commits: 0,
    lines_reverted: 0,
    rework_commits: 0,
    lines_reworked: 0,
    by_agent: [
      { ...cursorFixed, source: "codex", fix_commits: 0, likely_fix_commits: 0, lines_fixed: 1 },
      { ...cursorFixed, fix_commits: 2, likely_fix_commits: 2 },
    ],
  });
  assert.equal(tool("claude-code").outcomes_30d.sessions_reverted, 1);
  // Relanded within the age: reverted, and not counted as a reverted session.
  assert.deepEqual([tool("cursor").outcomes_30d.revert_commits, tool("cursor").outcomes_30d.sessions_reverted], [1, 0]);
  assert.deepEqual(
    [summary.total.outcomes_7d.sessions_reached, summary.total.outcomes_7d.sessions_total, summary.total.outcomes_7d.rework_commits],
    [2, 3, 1],
  );
  // Summed over the groups, of the same agent.
  assert.deepEqual(
    summary.total.outcomes_7d.by_agent.map((b: any) => [b.source, b.fix_commits, b.rework_commits]),
    [["codex", 0, 0], ["cursor", 2, 1]],
  );

  // A count is a number, none below nothing, none past what can be summed; and no more agents than there are.
  await send(tokens.ann, "o4", [
    at("7d", { lines_tracked: 1.7e308, fix_commits: 2, lines_fixed: -5, by_agent: Array.from({ length: 40 }, (_, i) => ({ ...cursorFixed, source: `agent${i}` })) }, 8),
  ]);
  const [o4] = await db.query<{ outcomes: any }>(`SELECT outcomes FROM sessions WHERE session_id = 'o4'`);
  const week = (typeof o4!.outcomes === "string" ? JSON.parse(o4!.outcomes) : o4!.outcomes)["7d"];
  assert.deepEqual([week.lines_tracked, week.lines_fixed, week.by_agent.length], [1e12, 0, 16]);
  assert.equal(week.by_agent.reduce((n: number, b: any) => n + b.fix_commits, 0), 2);
  assert.ok(week.by_agent.every((b: any) => b.lines_fixed === 0));
  assert.equal((await get(tokens.admin, `/summary?by=tool&repo_is=${encodeURIComponent(repo)}`)).status, 200);
  // How many of its lines a commit landed, as a newer sessionly says: no more than it tracked, and none where it does not say.
  await send(tokens.ann, "o6", [at("1d", { lines_landed: 0 }, 1), at("7d", { lines_landed: 99 }, 8), at("30d", {}, 31)]);
  const landed = async (id: string) => ((await get(tokens.admin, `/sessions/machine-1/claude-code/${id}`)).body.upload.outcomes ?? []).map((o: any) => o.lines_landed);
  assert.deepEqual(await landed("o6"), [0, 40, null]);
  // A session with outcomes and no rewrite measurement is of those they are out of.
  const before = (await byTool()).total.outcomes_7d;
  const bare = { ...upload("o5", { repo: { root: "~/src/later", remote: repo } }), rewrite: null, outcomes: [at("7d", {}, 8)] } as Upload;
  assert.equal((await put(tokens.ann, bare)).status, 200);
  const after = (await byTool()).total.outcomes_7d;
  assert.deepEqual([after.sessions_reached - before.sessions_reached, after.sessions_total - before.sessions_total], [1, 1]);

  // The session went on: what was counted from its first end goes.
  await send(tokens.ann, "o1", [at("1d", {}, 2, 10)], { ended_at: days(10) });
  assert.deepEqual(await kept("o1"), [["1d", 0, 2]]);
});

test("outcomes a server from before them kept in the payload are kept from there after the upgrade", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { migrationAt, keepOutcomesFromPayloads } = await import("../src/db.ts");
  const { testDbUrl } = await import("./helpers.ts");
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-outcomes-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const old = await openDb(url, { migrations: migrationAt("ALTER TABLE sessions ADD COLUMN outcomes") });
  const ended = "2026-11-10T10:30:00Z";
  const at = (checkpoint: string, extra: Record<string, unknown> = {}) => ({
    checkpoint, lines_tracked: 40, fix_commits: 1, likely_fix_commits: 1, lines_fixed: 2, rework_commits: 0, lines_reworked: 0,
    revert_commits: 0, lines_reverted: 0, relanded: false, computed_at: "2026-11-18T10:30:00Z", age_seconds: 8 * 86_400,
    ended_at: ended, late: false, scope: "head_and_default", ...extra,
  });
  const payload = (outcomes: unknown) => JSON.stringify({ session: { ended_at: ended }, outcomes });
  await old.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, rw_lines_added, payload) VALUES
       ('default', 'm1', 'claude-code', 'with', 'ann@example.com', 'metadata', 20, $1::jsonb),
       ('default', 'm1', 'claude-code', 'early', 'ann@example.com', 'metadata', 20, $2::jsonb),
       ('default', 'm1', 'claude-code', 'odd', 'ann@example.com', 'metadata', 20, '{"session":{},"outcomes":"none"}'),
       ('default', 'm1', 'claude-code', 'nulls', 'ann@example.com', 'metadata', 20, $3::jsonb)`,
    [payload([at("7d", { sha: "SECRET" }), at("1d"), at("90d")]), payload([at("30d")]), payload([null, 5, at("7d", { by_agent: [null, { source: "cursor", fix_commits: 1 }] })])],
  );
  await old.close();
  const now = await openDb(url);
  t.after(() => now.close());
  // An entry that is no count, or a list that is none, is none: and the rest are kept.
  assert.deepEqual(await keepOutcomesFromPayloads(now, 1), { kept: 4, failed: 0 });
  // Once kept, not looked at again.
  assert.deepEqual(await keepOutcomesFromPayloads(now), { kept: 0, failed: 0 });
  const rows = await now.query<{ session_id: string; outcomes: any; payload: any }>(`SELECT session_id, outcomes, payload FROM sessions ORDER BY session_id`);
  const of = (id: string) => rows.find((r) => r.session_id === id)!;
  const json = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);
  assert.deepEqual(Object.keys(json(of("with").outcomes)).sort(), ["1d", "7d"]);
  assert.deepEqual(json(of("with").payload).outcomes.map((o: any) => o.checkpoint), ["1d", "7d"]);
  assert.doesNotMatch(JSON.stringify(json(of("with").payload)), /SECRET/);
  // Counted before the session was 30 days old: not taken, and not looked at again.
  assert.deepEqual([json(of("early").outcomes), json(of("early").payload).outcomes], [{}, []]);
  assert.deepEqual([json(of("odd").outcomes), json(of("odd").payload).outcomes], [{}, []]);
  assert.deepEqual(Object.keys(json(of("nulls").outcomes)), ["7d"]);
  assert.deepEqual(json(of("nulls").outcomes)["7d"].by_agent.map((b: any) => b.source), ["cursor"]);
  const upgraded = createApp(now, {});
  const token = await tokenFor(now, { email: "boss@example.com", role: "admin" });
  const total = ((await (await upgraded.request("/api/v1/summary?by=tool", { headers: auth(token) })).json()) as any).total;
  assert.deepEqual([total.outcomes_7d.sessions_reached, total.outcomes_7d.fix_commits], [2, 2]);
});

test("outcomes a server from before them kept in the payload stay when the session is uploaded without them before they are kept", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { migrationAt, keepOutcomesFromPayloads } = await import("../src/db.ts");
  const { testDbUrl } = await import("./helpers.ts");
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-outcomes-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const old = await openDb(url, { migrations: migrationAt("ALTER TABLE sessions ADD COLUMN outcomes") });
  const ended = "2026-11-10T10:30:00Z";
  const at = (checkpoint: string) => ({
    checkpoint, lines_tracked: 40, fix_commits: 1, likely_fix_commits: 1, lines_fixed: 2, rework_commits: 0, lines_reworked: 0,
    revert_commits: 0, lines_reverted: 0, relanded: false, computed_at: "2026-11-18T10:30:00Z", age_seconds: 8 * 86_400,
    ended_at: ended, late: false, scope: "head_and_default",
  });
  const sessions = ["again", "went-on", "meanwhile"];
  for (const id of sessions) {
    await old.query(
      `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, rw_lines_added, payload)
       VALUES ('default', 'machine-1', 'claude-code', $1, 'ann@example.com', 'metadata', 20, $2::jsonb)`,
      [id, JSON.stringify({ ...upload(id), outcomes: [at("7d")] })],
    );
  }
  await old.close();
  const now = await openDb(url);
  t.after(() => now.close());
  const upgraded = createApp(now, {});
  const ann = await tokenFor(now, { email: "ann@example.com", role: "member" });
  const send = async (body: Upload) => {
    const s = body.session!;
    const response = await upgraded.request(`/api/v1/sessions/${s.machine_id}/${s.source}/${s.session_id}`, {
      method: "PUT",
      headers: { ...auth(ann), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
  };
  const kept = async (id: string) => {
    const [row] = await now.query<{ outcomes: any; payload: any }>(`SELECT outcomes, payload FROM sessions WHERE session_id = $1`, [id]);
    const json = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);
    return [Object.keys(json(row!.outcomes)), (json(row!.payload).outcomes ?? []).map((o: any) => o.checkpoint)];
  };

  // Uploaded again before the server got to it, with no outcomes (switched off since, or a ledger lost): what it has stays.
  await send(upload("again"));
  assert.deepEqual(await kept("again"), [["7d"], ["7d"]]);
  // The session went on: those counted from its first end go, as they would have once kept.
  await send(upload("went-on", { ended_at: "2026-11-12T10:30:00Z" }));
  assert.deepEqual(await kept("went-on"), [[], []]);
  // Uploaded between being read and being kept: the upload kept them, and the server, finding it changed, counts it as none it kept.
  let raced = false;
  const racing = {
    query: async (sql: string, params?: unknown[]) => {
      if (!raced && sql.trimStart().startsWith("UPDATE sessions SET outcomes")) {
        raced = true;
        await send(upload("meanwhile"));
      }
      return now.query(sql, params);
    },
  } as unknown as Db;
  assert.deepEqual(await keepOutcomesFromPayloads(racing), { kept: 0, failed: 0 });
  assert.ok(raced);
  assert.deepEqual(await kept("meanwhile"), [["7d"], ["7d"]]);
  const admin = await tokenFor(now, { email: "boss@example.com", role: "admin" });
  const total = ((await (await upgraded.request("/api/v1/summary?by=tool", { headers: auth(admin) })).json()) as any).total;
  assert.deepEqual([total.outcomes_7d.sessions_reached, total.outcomes_7d.fix_commits], [2, 2]);
});

test("outcomes a server from before them kept in the payload beside those kept already are kept too", async (t) => {
  const { keepOutcomesFromPayloads } = await import("../src/db.ts");
  const now = await testDb();
  t.after(() => now.close());
  const upgraded = createApp(now, {});
  const ann = await tokenFor(now, { email: "ann@example.com", role: "member" });
  const admin = await tokenFor(now, { email: "boss@example.com", role: "admin" });
  const ended = "2026-11-10T10:30:00Z";
  const later = "2026-11-12T10:30:00Z";
  const at = (checkpoint: string, extra: Record<string, unknown> = {}) => ({
    checkpoint, lines_tracked: 40, fix_commits: 1, likely_fix_commits: 1, lines_fixed: 2, rework_commits: 0, lines_reworked: 0,
    revert_commits: 0, lines_reverted: 0, relanded: false, computed_at: "2026-12-14T10:30:00Z", age_seconds: 34 * 86_400,
    ended_at: ended, late: false, scope: "head_and_default", ...extra,
  });
  const send = async (body: Upload) => {
    const s = body.session!;
    const response = await upgraded.request(`/api/v1/sessions/${s.machine_id}/${s.source}/${s.session_id}`, {
      method: "PUT",
      headers: { ...auth(ann), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
  };
  // A server from before outcomes, still running beside this one (a rolling
  // upgrade) or rolled back to: it stores the upload as it came, in the
  // payload, and leaves the column it does not know of as it was.
  const olderStores = async (body: Upload) => {
    await now.query(`UPDATE sessions SET payload = $2::jsonb, ended_at = $3 WHERE session_id = $1`, [
      body.session!.session_id,
      JSON.stringify(body),
      body.session!.ended_at,
    ]);
  };
  const json = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);
  const kept = async (id: string) => {
    const [row] = await now.query<{ outcomes: any; payload: any }>(`SELECT outcomes, payload FROM sessions WHERE session_id = $1`, [id]);
    return [Object.keys(json(row!.outcomes)), (json(row!.payload).outcomes ?? []).map((o: any) => o.checkpoint)];
  };
  const counted = async (id: string, age: string) => {
    const [row] = await now.query<{ outcomes: any }>(`SELECT outcomes FROM sessions WHERE session_id = $1`, [id]);
    return json(row!.outcomes)[age];
  };

  // 7 days kept here; 30 days, when the session was that old, went to the older server.
  for (const id of ["beside", "uploaded", "first", "raced"]) {
    await send({ ...upload(id), outcomes: [at("7d")] } as Upload);
    await olderStores({ ...upload(id), outcomes: [at("7d", { fix_commits: 5 }), at("30d")] } as Upload);
  }
  // Uploaded here again, with none (switched off since), before the server got to it: those of the payload stay too.
  await send(upload("uploaded", { counts: { prompts: 3 } }));
  assert.deepEqual(await kept("uploaded"), [["7d", "30d"], ["7d", "30d"]]);
  // It went on while the older server had it: those counted from its first end go.
  await send({ ...upload("went-on"), outcomes: [at("7d")] } as Upload);
  await olderStores(upload("went-on", { ended_at: later }));
  await send({ ...upload("went-on-counted"), outcomes: [at("7d")] } as Upload);
  await olderStores({ ...upload("went-on-counted", { ended_at: later }), outcomes: [at("7d", { ended_at: later, fix_commits: 3 })] } as Upload);
  // Uploaded between being read and being kept: what the upload kept stays, and the server counts it as none it kept.
  let raced = false;
  const racing = {
    query: async (sql: string, params?: unknown[]) => {
      if (!raced && sql.trimStart().startsWith("UPDATE sessions SET outcomes") && params?.[3] === "raced") {
        raced = true;
        await send(upload("raced", { counts: { prompts: 3 } }));
      }
      return now.query(sql, params);
    },
  } as unknown as Db;
  assert.deepEqual(await keepOutcomesFromPayloads(racing), { kept: 4, failed: 0 });
  assert.ok(raced);
  // Once kept, not looked at again.
  assert.deepEqual(await keepOutcomesFromPayloads(now), { kept: 0, failed: 0 });
  for (const id of ["beside", "uploaded", "first", "raced"]) assert.deepEqual(await kept(id), [["7d", "30d"], ["7d", "30d"]], id);
  // The first kept is the one that stays.
  assert.equal((await counted("beside", "7d")).fix_commits, 1);
  assert.deepEqual(await kept("went-on"), [[], []]);
  assert.deepEqual(await kept("went-on-counted"), [["7d"], ["7d"]]);
  assert.equal((await counted("went-on-counted", "7d")).fix_commits, 3);
  // Uploaded here again: nothing of it is lost.
  await send(upload("first", { counts: { prompts: 4 } }));
  assert.deepEqual(await kept("first"), [["7d", "30d"], ["7d", "30d"]]);
  const total = ((await (await upgraded.request("/api/v1/summary?by=tool", { headers: auth(admin) })).json()) as any).total;
  assert.deepEqual([total.outcomes_7d.sessions_reached, total.outcomes_7d.fix_commits], [5, 7]);
  assert.deepEqual([total.outcomes_30d.sessions_reached, total.outcomes_30d.fix_commits], [4, 4]);
});

test("an outcome's scope is one of those the binary sends, and any other is unknown", async () => {
  const { mergeOutcomes } = await import("../src/sessions.ts");
  const ended = "2026-11-10T10:30:00Z";
  const at = (checkpoint: string, scope: unknown) => ({ checkpoint, computed_at: "2026-12-18T10:30:00Z", ended_at: ended, scope });
  const kept = mergeOutcomes({}, {
    session: { ended_at: ended },
    outcomes: [at("1d", "head_and_default"), at("7d", "head_only"), at("30d", "every_branch")],
  } as Upload);
  assert.deepEqual(["1d", "7d", "30d"].map((age) => kept[age]!.scope), ["head_and_default", "head_only", "unknown"]);
  // None at all is not known either.
  const none = mergeOutcomes({}, { session: { ended_at: ended }, outcomes: [{ checkpoint: "7d", computed_at: "2026-11-18T10:30:00Z", ended_at: ended }] } as Upload);
  assert.equal(none["7d"]!.scope, "unknown");
});

test("an agent's likely fixes are no more than its fixes, and what it is not left takes nothing from the next", async () => {
  const { mergeOutcomes } = await import("../src/sessions.ts");
  const ended = "2026-11-10T10:30:00Z";
  const by = [
    { source: "aaa", fix_commits: 0, likely_fix_commits: 1 },
    { source: "bbb", fix_commits: 2, likely_fix_commits: 1 },
  ];
  const kept = mergeOutcomes({}, {
    session: { ended_at: ended },
    outcomes: [{ checkpoint: "7d", fix_commits: 2, likely_fix_commits: 1, computed_at: "2026-11-18T10:30:00Z", ended_at: ended, by_agent: by }],
  } as Upload);
  assert.deepEqual(kept["7d"]!.by_agent.map((b) => [b.source, b.fix_commits, b.likely_fix_commits]), [["aaa", 0, 0], ["bbb", 2, 1]]);
});

test("a name or a time an older server kept as anything but a string is none, and fails no upload", async () => {
  const { mergeOutcomes } = await import("../src/sessions.ts");
  const ended = "2026-11-10T10:30:00Z";
  const age = { checkpoint: "7d", fix_commits: 1, computed_at: "2026-11-18T10:30:00Z", ended_at: ended };
  const odd = { toString: 1 };
  const kept = mergeOutcomes({}, {
    session: { ended_at: ended },
    outcomes: [{ ...age, by_agent: [{ source: odd, fix_commits: 1 }, { source: ["cursor"], fix_commits: 1 }] }],
  } as unknown as Upload);
  assert.deepEqual([kept["7d"]!.fix_commits, kept["7d"]!.by_agent], [1, []]);
  // An age with such a time is none, kept before or brought.
  for (const at of [{ ended_at: odd }, { computed_at: odd }, { ended_at: ["2026-11-10T10:30:00Z"] }]) {
    assert.deepEqual(mergeOutcomes({}, { session: { ended_at: ended }, outcomes: [{ ...age, ...at }] } as unknown as Upload), {});
    assert.deepEqual(mergeOutcomes({ "7d": { ...age, ...at } }, { session: { ended_at: ended } } as Upload), {});
  }
  assert.deepEqual(mergeOutcomes({}, { session: { ended_at: odd }, outcomes: [age] } as unknown as Upload), {});
});

test("of the sessions charged before the way they were charged was kept, only those that name a branch are charged again", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { migrationAt } = await import("../src/db.ts");
  const { testDbUrl } = await import("./helpers.ts");
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-charged-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const old = await openDb(url, { migrations: migrationAt("ALTER TABLE pull_sessions ADD COLUMN charged_as") });
  let closed = false;
  t.after(() => closed || old.close());
  const spent = (byBranch: unknown) => JSON.stringify({ session: { cost: { total_usd: 1, by_branch: byBranch } } });
  await old.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload) VALUES
       ('default', 'm1', 'claude-code', 'named', 'ann@example.com', 'metadata', $1::jsonb),
       ('default', 'm1', 'claude-code', 'unnamed', 'ann@example.com', 'metadata', $2::jsonb),
       ('default', 'm1', 'claude-code', 'odd', 'ann@example.com', 'metadata', $3::jsonb),
       ('default', 'm1', 'codex', 'whole', 'ann@example.com', 'metadata', '{"session":{"cost":{"total_usd":1}}}')`,
    [spent([{ branch: "feat", usd: 1 }]), spent([{ branch: null, usd: 1 }]), spent("none")],
  );
  await old.query(
    `INSERT INTO pull_requests (org_id, repo, number, author, state, first_event, last_event, first_files, last_files, attribution)
     VALUES ('default', 'github.com/acme/web', 1, 'ann', 'open', 'opened', 'opened', '[]', '[]',
             '{"first":{"lines":0,"agent_lines":0},"now":{"lines":0,"agent_lines":0,"by":[]},"by":[]}')`,
  );
  // (and one whose session is gone)
  await old.query(
    `INSERT INTO pull_sessions (org_id, repo, number, machine_id, source, session_id, lines, weight)
     SELECT 'default', 'github.com/acme/web', 1, machine_id, source, session_id, 1, 1 FROM sessions
     UNION ALL SELECT 'default', 'github.com/acme/web', 1, 'm1', 'claude-code', 'gone', 1, 1`,
  );
  await old.query(`UPDATE pull_sessions SET charged_usd = 0.5 WHERE session_id = 'whole'`);
  await old.close();
  closed = true;
  const now = await openDb(url);
  t.after(() => now.close());
  const rows = await now.query<{ session_id: string; charged_as: unknown; charged_as_usd: unknown }>(
    `SELECT session_id, charged_as, charged_as_usd FROM pull_sessions ORDER BY session_id`,
  );
  const n = (value: unknown) => (value == null ? null : Number(value));
  assert.deepEqual(
    rows.map((row) => [row.session_id, n(row.charged_as), n(row.charged_as_usd)]),
    [["gone", 2, null], ["named", null, null], ["odd", 2, null], ["unnamed", 2, null], ["whole", 2, 0.5]],
  );
});

test("a checkpoint measured before only the repository's files were is never kept, nor comes back", async () => {
  const repo = { root: "~/src/basis", remote: "github.com/acme/basis", branch: "main" };
  const ended = "2026-11-10T10:30:00Z";
  // As a collector before 0.14 measured it: of a scratch file in /tmp too.
  const old = { checkpoint: "7d", added: 2854, surviving: 8, measured_at: "2026-11-17T10:30:00Z", age_seconds: 7 * 86_400, ended_at: ended };
  const now = { checkpoint: "1d", added: 10, surviving: 8, measured_at: "2026-11-11T10:30:00Z", age_seconds: 86_400, ended_at: ended };
  const send = async (collector_version: string, checkpoints?: unknown[]) =>
    assert.equal((await put(tokens.ann, { ...upload("basis", { repo, ended_at: ended, collector_version }), ...(checkpoints ? { checkpoints } : {}) } as Upload)).status, 200);
  const kept = async () => {
    const [row] = await db.query<{ checkpoints: any; payload: any }>(`SELECT checkpoints, payload FROM sessions WHERE session_id = 'basis'`);
    const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
    return [Object.keys(json(row!.checkpoints)), (json(row!.payload).checkpoints ?? []).map((c: any) => c.checkpoint)];
  };

  await send("0.13.2", [old]);
  assert.deepEqual(await kept(), [[], []]);
  await send("0.14.0", [now]);
  assert.deepEqual(await kept(), [["1d"], ["1d"]]);
  const [row] = await db.query<{ checkpoints: any }>(`SELECT checkpoints FROM sessions WHERE session_id = 'basis'`);
  assert.deepEqual((typeof row!.checkpoints === "string" ? JSON.parse(row!.checkpoints) : row!.checkpoints)["1d"], {
    added: 10, surviving: 8, measured_at: "2026-11-11T10:30:00.000Z", age_seconds: 86_400, ended_at: "2026-11-10T10:30:00.000Z", basis: 2,
  });

  // A server from before this, beside it while it is replaced, keeps one as it was sent, with the payload of the
  // collector that sent it: the next upload does not merge it back.
  const { checkpoint: _, ...unmarked } = old;
  await db.query(
    `UPDATE sessions SET checkpoints = checkpoints || $1::jsonb,
                         payload = jsonb_set(jsonb_set(payload, '{checkpoints}', (payload->'checkpoints') || $2::jsonb), '{session,collector_version}', '"0.13.2"')
     WHERE session_id = 'basis'`,
    [JSON.stringify({ "7d": unmarked }), JSON.stringify([old])],
  );
  await send("0.14.0");
  assert.deepEqual(await kept(), [["1d"], ["1d"]]);
  // Nor does a collector before 0.14 bring one back.
  await send("0.13.2", [old]);
  assert.deepEqual(await kept(), [["1d"], ["1d"]]);
  assert.equal((await get(tokens.admin, "/summary?by=tool&repo_is=github.com/acme/basis")).body.total.kept_7d.sessions_reached, 0);
});

test("checkpoints a server from before them kept in the payload are summed after the upgrade", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { migrationAt } = await import("../src/db.ts");
  const { testDbUrl } = await import("./helpers.ts");
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-kept-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const old = await openDb(url, { migrations: migrationAt("ALTER TABLE sessions ADD COLUMN checkpoints") });
  const ended = "2026-11-10T10:30:00Z";
  const at = (checkpoint: string, surviving: number, end = ended) => ({ checkpoint, added: 20, surviving, measured_at: "2026-12-11T10:30:00Z", age_seconds: 31 * 86_400, ended_at: end });
  const payload = (checkpoints: unknown) => JSON.stringify({ session: { ended_at: ended }, checkpoints });
  await old.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, rw_lines_added, payload) VALUES
       ('default', 'm1', 'claude-code', 'with', 'ann@example.com', 'metadata', 20, $1::jsonb),
       ('default', 'm1', 'claude-code', 'other-end', 'ann@example.com', 'metadata', 20, $2::jsonb),
       ('default', 'm1', 'claude-code', 'none', 'ann@example.com', 'metadata', 20, '{"session":{}}'),
       ('default', 'm1', 'claude-code', 'odd', 'ann@example.com', 'metadata', 20, '{"session":{},"checkpoints":"none"}')`,
    [payload([at("7d", 15), at("30d", 12), at("90d", 1)]), payload([at("7d", 9, "2026-11-01T00:00:00Z")])],
  );
  await old.close();
  // Up to the server before checkpoints were measured on the repository's files alone.
  const then = await openDb(url, { migrations: migrationAt("UPDATE sessions SET checkpoints = '{}'::jsonb, paths_checked = NULL") });
  try {
    // This historical snapshot predates the retry columns read by today's
    // summary. Leave them pending while checking the old checkpoints.
    await then.query("ALTER TABLE sessions ADD COLUMN unchanged_retries integer, ADD COLUMN retry_calls integer, ADD COLUMN retry_reasons jsonb");
    const upgraded = createApp(then, {});
    const token = await tokenFor(then, { email: "boss@example.com", role: "admin" });
    const response = await upgraded.request("/api/v1/summary?by=tool", { headers: auth(token) });
    const total = ((await response.json()) as any).total;
    assert.deepEqual(total.kept_7d, { lines_added: 20, lines_surviving: 15, sessions_reached: 1, sessions_total: 4 });
    assert.deepEqual(total.kept_30d, { lines_added: 20, lines_surviving: 12, sessions_reached: 1, sessions_total: 4 });
    await then.query("ALTER TABLE sessions DROP COLUMN unchanged_retries, DROP COLUMN retry_calls, DROP COLUMN retry_reasons");
    const [row] = await then.query<{ checkpoints: any }>(`SELECT checkpoints FROM sessions WHERE session_id = 'with'`);
    const kept = typeof row!.checkpoints === "string" ? JSON.parse(row!.checkpoints) : row!.checkpoints;
    assert.deepEqual(Object.keys(kept).sort(), ["30d", "7d"]);
    assert.deepEqual(kept["7d"], { added: 20, surviving: 15, measured_at: "2026-12-11T10:30:00Z", age_seconds: 31 * 86_400, ended_at: ended });
  } finally {
    await then.close();
  }
  // Then: they were measured on every file a session touched, and none is kept.
  const now = await openDb(url);
  t.after(() => now.close());
  const rows = await now.query<{ session_id: string; checkpoints: any; paths_checked: boolean | null }>(
    `SELECT session_id, checkpoints, paths_checked FROM sessions ORDER BY session_id`,
  );
  assert.deepEqual(
    rows.map((r) => [r.session_id, typeof r.checkpoints === "string" ? JSON.parse(r.checkpoints) : r.checkpoints, r.paths_checked]),
    [["none", {}, null], ["odd", {}, null], ["other-end", {}, null], ["with", {}, null]],
  );
});

test("a cost that priced nothing is none, and one that leaves requests out is a floor", async () => {
  const cat = await tokenFor(db, { email: "cat@example.com", role: "member" });
  const opus = { model: "claude-opus-5-5", requests: 3, input_tokens: 10, output_tokens: 500, estimated_cost_usd: 6.52 };
  const fable = { model: "claude-fable-5-2", requests: 4, input_tokens: 10, output_tokens: 20, estimated_cost_usd: null };
  // As a collector before this sent a session all on models without a known price: a partial estimate of nothing.
  const none = upload("cat-none", { cost: { total_usd: 0, source: "partial_estimate", unpriced_requests: 4 }, usage: [fable] });
  // And Codex's, which priced a response that used no tokens, at nothing.
  const codex = upload("cat-codex", {
    source: "codex",
    cost: { total_usd: 0, source: "partial_estimate", unpriced_requests: 1 },
    usage: [{ model: "gpt-6.3-astra", requests: 2, input_tokens: 10, output_tokens: 20, estimated_cost_usd: 0 }],
  });
  const part = upload("cat-part", { cost: { total_usd: 6.52, source: "partial_estimate", unpriced_requests: 4 }, usage: [opus, fable] });
  for (const body of [none, codex, part, upload("cat-whole")]) assert.equal((await put(cat, body)).status, 200);

  const list = await get(cat, "/sessions");
  const row = (id: string) => list.body.sessions.find((s: any) => s.session_id === id);
  assert.deepEqual([row("cat-none").cost_usd, row("cat-none").unpriced_requests], [null, 4]);
  assert.equal(row("cat-codex").cost_usd, null);
  assert.deepEqual([row("cat-part").cost_usd, row("cat-part").unpriced_requests], [6.52, 4]);
  assert.deepEqual([row("cat-whole").cost_usd, row("cat-whole").unpriced_requests], [2, 0]);

  const total = (await get(cat, "/summary?by=user")).body.total;
  assert.deepEqual([total.cost_usd, total.sessions_without_cost, total.sessions_with_cost_partial], [8.52, 2, 1]);
});

test("a partial estimate that priced nothing, kept before, is no cost after the upgrade", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { migrationAt } = await import("../src/db.ts");
  const { testDbUrl } = await import("./helpers.ts");
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-unpriced-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const old = await openDb(url, { migrations: migrationAt("UPDATE sessions SET cost_usd = NULL") });
  const payload = (usage: unknown) => JSON.stringify({ session: { usage } });
  await old.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, cost_usd, cost_source, unpriced_requests, payload) VALUES
       ('default', 'm1', 'claude-code', 'none', 'ann@example.com', 'metadata', 0, 'partial_estimate', 4, $1::jsonb),
       ('default', 'm1', 'codex', 'zero', 'ann@example.com', 'metadata', 0, 'partial_estimate', 1, $2::jsonb),
       ('default', 'm1', 'claude-code', 'part', 'ann@example.com', 'metadata', 6.52, 'partial_estimate', 4, $3::jsonb),
       ('default', 'm1', 'claude-code', 'free', 'ann@example.com', 'metadata', 0, 'estimated', 0, $4::jsonb),
       ('default', 'm1', 'claude-code', 'odd', 'ann@example.com', 'metadata', 0, 'partial_estimate', 2, $5::jsonb)`,
    [
      payload([{ model: "claude-fable-5-2", requests: 4, estimated_cost_usd: null }]),
      payload([{ model: "gpt-6.3-astra", requests: 2, estimated_cost_usd: 0 }]),
      payload([{ model: "claude-opus-5-5", requests: 3, estimated_cost_usd: 6.52 }, { model: "claude-fable-5-2", requests: 4, estimated_cost_usd: null }]),
      payload([]),
      // A price that is no number, as only a payload stored otherwise than as an upload holds: not read as one.
      payload([{ model: "claude-fable-5-2", requests: 2, estimated_cost_usd: "a lot" }]),
    ],
  );
  await old.close();
  const now = await openDb(url);
  t.after(() => now.close());
  const rows = await now.query<{ session_id: string; cost_usd: unknown }>(`SELECT session_id, cost_usd FROM sessions ORDER BY session_id`);
  assert.deepEqual(
    rows.map((row) => [row.session_id, row.cost_usd == null ? null : Number(row.cost_usd)]),
    [["free", 0], ["none", null], ["odd", null], ["part", 6.52], ["zero", null]],
  );
});

test("what needs attention: models with no price, and sessions and days far above the usual, of what each may see", async () => {
  const repo = { root: "~/src/attention", remote: "github.com/acme/attention", branch: "main" };
  const on = (day: number) => `2026-10-0${day}T10:00:00Z`;
  const priced = { model: "claude-opus-5-5", requests: 3, input_tokens: 10, output_tokens: 500, estimated_cost_usd: 1 };
  // A few dollars a day, then a session of $923 with 1,324 requests on a model with no price.
  for (const [day, cost] of [[1, 2], [2, 3], [3, 3], [4, 4], [5, 5]] as const) {
    const one = upload(`att-${day}`, { repo, started_at: on(day), ended_at: on(day), cost: { total_usd: cost, source: "recorded" }, usage: [priced] });
    assert.equal((await put(tokens.ann, one)).status, 200);
  }
  const big = upload("att-big", {
    repo,
    started_at: on(6),
    ended_at: "2026-10-06T10:30:00Z",
    cost: { total_usd: 923, source: "partial_estimate", unpriced_requests: 1324 },
    counts: { prompts: 2, tool_calls: 10, tool_failures: 1, files_changed: 1, lines_added: 30, lines_removed: 5 },
    usage: [
      priced,
      { model: "claude-fable-5-2", requests: 1324, input_tokens: 10, output_tokens: 500, estimated_cost_usd: null },
      // No requests, or a price not said to be missing: nothing to tell.
      { model: "no-requests", requests: 0, estimated_cost_usd: null },
      { model: "not-said", requests: 4 },
    ],
  });
  assert.equal((await put(tokens.ann, big)).status, 200);
  // Bob's: nothing priced, so no cost figure, and never far above anything.
  const bobs = upload("att-bob", {
    repo,
    machine_id: "machine-2",
    started_at: on(7),
    ended_at: on(7),
    cost: null,
    usage: [{ model: "gpt-6.3-astra", requests: 7, estimated_cost_usd: null }],
  });
  assert.equal((await put(tokens.bob, bobs)).status, 200);

  const ask = (token: string, more = "") => get(token, `/attention?repo_is=github.com/acme/attention${more}`);
  const admin = await ask(tokens.admin);
  assert.equal(admin.status, 200);
  assert.deepEqual(admin.body.unpriced_models, [
    { model: "claude-fable-5-2", requests: 1324, sessions: 1, people: 1, last_seen: "2026-10-06T10:30:00.000Z" },
    { model: "gpt-6.3-astra", requests: 7, sessions: 1, people: 1, last_seen: "2026-10-07T10:00:00.000Z" },
  ]);
  // Sessions 2 3 3 4 5 923: the median is 3.5, so the threshold is max(25, 35).
  assert.deepEqual(admin.body.sessions, {
    floor_usd: 25,
    times_median: 10,
    median_usd: 3.5,
    threshold_usd: 35,
    over: 1,
    top: [{
      machine_id: "machine-1", source: "claude-code", session_id: "att-big", owner_email: "ann@example.com",
      title: null, repo: "github.com/acme/attention", day: "2026-10-06", cost_usd: 923,
      estimated: true, partial: true, files_changed: 1, times_median: 263.71,
    }],
  });
  // So are the days, one session each: the threshold is the floor, $100.
  assert.deepEqual(admin.body.days, {
    floor_usd: 100,
    times_median: 3,
    median_usd: 3.5,
    threshold_usd: 100,
    over: 1,
    top: [{
      day: "2026-10-06", cost_usd: 923, sessions: 1, started: 1,
      top_session: { machine_id: "machine-1", source: "claude-code", session_id: "att-big", cost: 923 },
      estimated: true, partial: true, times_median: 263.71,
    }],
  });

  // A member sees their own: Ann does not see Bob's model, and how many people is not hers to count.
  const ann = await ask(tokens.ann);
  assert.deepEqual(ann.body.unpriced_models.map((m: any) => [m.model, m.people]), [["claude-fable-5-2", null]]);
  assert.equal(ann.body.sessions.over, 1);
  const bob = await ask(tokens.bob);
  assert.deepEqual(bob.body.unpriced_models.map((m: any) => m.model), ["gpt-6.3-astra"]);
  assert.deepEqual([bob.body.sessions.median_usd, bob.body.sessions.over, bob.body.days.over], [null, 0, 0]);

  // The filters narrow it: before the big session there is nothing to say.
  const before = await ask(tokens.admin, "&until=2026-10-06T00:00:00Z");
  assert.deepEqual([before.body.unpriced_models, before.body.sessions.over, before.body.days.over], [[], 0, 0]);
  assert.equal((await ask(tokens.admin, "&since=soon")).status, 400);
});

test("a costly day is what the cost chart has spent on it, not all of a long session on the day it started", async () => {
  const repo = { root: "~/src/spread", remote: "github.com/acme/spread", branch: "main" };
  const cost = (total_usd: number, by_day?: unknown) => ({ cost: { total_usd, source: "recorded", ...(by_day ? { by_day } : {}) } });
  for (const day of [1, 2, 3, 4]) {
    const at = `2026-08-0${day}T10:00:00Z`;
    assert.equal((await put(tokens.ann, upload(`spread-${day}`, { repo, started_at: at, ended_at: at, ...cost(40) }))).status, 200);
  }
  // $300 over three days, started on the 5th.
  const long = upload("spread-long", { repo, started_at: "2026-08-05T22:00:00Z", ended_at: "2026-08-07T09:00:00Z", ...cost(300, [
    { day: "2026-08-05", usd: 100 }, { day: "2026-08-06", usd: 100 }, { day: "2026-08-07", usd: 100 },
  ]) });
  assert.equal((await put(tokens.ann, long)).status, 200);

  const chart = (await get(tokens.admin, "/summary?by=day&repo_is=github.com/acme/spread")).body.groups;
  assert.deepEqual(chart.map((g: any) => [g.key, g.cost_usd]), [
    ["2026-08-01", 40], ["2026-08-02", 40], ["2026-08-03", 40], ["2026-08-04", 40], ["2026-08-05", 100], ["2026-08-06", 100], ["2026-08-07", 100],
  ]);
  // Days 40 40 40 40 100 100 100: the median is 40, the threshold max(100, 120), and no day is over it.
  const { days } = (await get(tokens.admin, "/attention?repo_is=github.com/acme/spread")).body;
  assert.deepEqual([days.median_usd, days.threshold_usd, days.over], [40, 120, 0]);
});

test("a costly day says how many sessions started on it, and which session spent the most on it", async () => {
  const repo = { root: "~/src/started", remote: "github.com/acme/started", branch: "main" };
  const recorded = (total_usd: number, by_day?: unknown) => ({ cost: { total_usd, source: "recorded", ...(by_day ? { by_day } : {}) } });
  const at = (day: string) => ({ started_at: `2026-07-${day}T10:00:00Z`, ended_at: `2026-07-${day}T10:00:00Z` });
  const sessions = [
    // Started on the 1st; most of it spent on the 2nd, which no session started on.
    upload("st-long", { repo, started_at: "2026-07-01T22:00:00Z", ended_at: "2026-07-02T09:00:00Z", ...recorded(610, [{ day: "2026-07-01", usd: 10 }, { day: "2026-07-02", usd: 600 }]) }),
    upload("st-mid", { repo, ...at("03"), ...recorded(300) }),
    upload("st-small", { repo, ...at("03"), ...recorded(20) }),
    // No cost figure, but a session started on the day all the same.
    upload("st-nocost", { repo, ...at("03"), cost: null }),
    upload("st-4", { repo, ...at("04"), ...recorded(5) }),
    upload("st-5", { repo, ...at("05"), ...recorded(5) }),
    upload("st-6", { repo, ...at("06"), ...recorded(5) }),
  ];
  for (const s of sessions) assert.equal((await put(tokens.ann, s)).status, 200);
  // Days 10 600 320 5 5 5: the median is 7.5, the threshold the floor.
  const { days } = (await get(tokens.admin, "/attention?repo_is=github.com/acme/started")).body;
  const key = { machine_id: "machine-1", source: "claude-code" };
  assert.deepEqual(days.top, [
    { day: "2026-07-02", cost_usd: 600, sessions: 1, started: 0, top_session: { ...key, session_id: "st-long", cost: 600 }, estimated: false, partial: false, times_median: 80 },
    { day: "2026-07-03", cost_usd: 320, sessions: 2, started: 3, top_session: { ...key, session_id: "st-mid", cost: 300 }, estimated: false, partial: false, times_median: 42.67 },
  ]);
});

test("what needs attention, its sessions, days and models, is read as of one moment", async () => {
  const asked: (boolean | undefined)[] = [];
  const watched: Db = { ...db, asOrg: (org, fn, options) => (asked.push(options?.snapshot), db.asOrg(org, fn, options)) };
  const token = await tokenFor(db, { email: "boss@example.com", role: "admin" });
  const response = await createApp(watched).request("/api/v1/attention", { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.deepEqual(asked, [true]);
});

test("a model with no price is one a session priced nothing on, and not one a recorded total covers or a request of no tokens", async () => {
  const repo = { root: "~/src/unpriced", remote: "github.com/acme/unpriced", branch: "main" };
  const at = "2026-10-20T10:00:00Z";
  const sessions = [
    // An older Codex collector priced each response of a model it had no price for at nothing.
    upload("unp-legacy", {
      repo, source: "codex", started_at: at, ended_at: at,
      cost: { total_usd: 0, source: "partial_estimate", unpriced_requests: 0 },
      usage: [{ model: "gpt-6.3-astra", requests: 5, input_tokens: 100, output_tokens: 10, estimated_cost_usd: 0 }],
    }),
    // The agent recorded what it all cost: its requests are in that total.
    upload("unp-recorded", {
      repo, started_at: at, ended_at: at,
      cost: { total_usd: 4, source: "recorded", unpriced_requests: 0 },
      usage: [{ model: "claude-fable-5-2", requests: 3, input_tokens: 10, output_tokens: 50, estimated_cost_usd: null }],
    }),
    // A response that used no tokens cost nothing, priced or not.
    upload("unp-empty", {
      repo, source: "codex", started_at: at, ended_at: at,
      cost: { total_usd: 2, source: "estimated", unpriced_requests: 0 },
      usage: [
        { model: "gpt-6.4", requests: 1, input_tokens: 100, output_tokens: 10, estimated_cost_usd: 2 },
        { model: "gpt-6.4-spark", requests: 2, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, estimated_cost_usd: null },
      ],
    }),
    // A recorded total with an estimate beside it of what ran outside it: the recorded total covers a model with no
    // estimate of its own where the session left no request out.
    upload("unp-covered", {
      repo, started_at: at, ended_at: at,
      cost: { total_usd: 10, source: "recorded_and_estimated", unpriced_requests: 0 },
      usage: [
        { model: "claude-fable-5-2", requests: 6, input_tokens: 10, output_tokens: 50, estimated_cost_usd: null },
        { model: "claude-opus-5-5", requests: 1, input_tokens: 10, output_tokens: 50, estimated_cost_usd: 1 },
      ],
    }),
    // And where it did leave requests out, its model with no price is one.
    upload("unp-outside", {
      repo, started_at: at, ended_at: at,
      cost: { total_usd: 10, source: "recorded_and_estimated", unpriced_requests: 4 },
      usage: [
        { model: "claude-opus-5-5", requests: 1, input_tokens: 10, output_tokens: 50, estimated_cost_usd: 1 },
        { model: "grok-9", requests: 4, input_tokens: 10, output_tokens: 50, estimated_cost_usd: null },
      ],
    }),
  ];
  for (const s of sessions) assert.equal((await put(tokens.ann, s)).status, 200);
  const { body } = await get(tokens.admin, "/attention?repo_is=github.com/acme/unpriced");
  assert.deepEqual(body.unpriced_models, [
    { model: "gpt-6.3-astra", requests: 5, sessions: 1, people: 1, last_seen: "2026-10-20T10:00:00.000Z" },
    { model: "grok-9", requests: 4, sessions: 1, people: 1, last_seen: "2026-10-20T10:00:00.000Z" },
  ]);
});

test("a day a session names but spent nothing on is none of its days", async () => {
  const repo = { root: "~/src/zero", remote: "github.com/acme/zero", branch: "main" };
  const floor = { total_usd: 50, source: "partial_estimate", unpriced_requests: 1, by_day: [{ day: "2026-08-10", usd: 50 }, { day: "2026-08-11", usd: 0 }] };
  assert.equal((await put(tokens.ann, upload("zero-a", { repo, started_at: "2026-08-10T10:00:00Z", ended_at: "2026-08-11T10:00:00Z", cost: floor }))).status, 200);
  assert.equal((await put(tokens.ann, upload("zero-b", { repo, started_at: "2026-08-12T10:00:00Z", ended_at: "2026-08-12T10:00:00Z", cost: { total_usd: 10, source: "recorded" } }))).status, 200);
  const [kept] = await db.query<{ cost_by_day: unknown }>(`SELECT cost_by_day FROM sessions WHERE session_id = 'zero-a'`);
  assert.deepEqual(kept!.cost_by_day, { "2026-08-10": 50 });
  const look = async () => {
    const chart = (await get(tokens.admin, "/summary?by=day&repo_is=github.com/acme/zero")).body.groups;
    const { days } = (await get(tokens.admin, "/attention?repo_is=github.com/acme/zero")).body;
    return [chart.map((g: any) => [g.key, g.cost_usd, g.sessions, g.sessions_with_cost_partial]), days.median_usd];
  };
  const expected = [[["2026-08-10", 50, 1, 1], ["2026-08-12", 10, 1, 0]], 30];
  assert.deepEqual(await look(), expected);
  // As a server that kept the day of nothing stored it: the same.
  await db.query(`UPDATE sessions SET cost_by_day = '{"2026-08-10": 50, "2026-08-11": 0}' WHERE session_id = 'zero-a'`);
  assert.deepEqual(await look(), expected);
});
