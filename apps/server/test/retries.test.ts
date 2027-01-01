import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { MIN_N, type Compare, type SessionDetail, type SessionList, type Summary, type ToolCall } from "@sessionly/schema";
import { createApp } from "../src/app.ts";
import { migrationAt, openDb, readRetries, type Db } from "../src/db.ts";
import { countRetries, retriesPer100 } from "../src/retries.ts";
import { testDb, testDbUrl, tokenFor } from "./helpers.ts";

const key = "a".repeat(64);
const other = "b".repeat(64);
const call = (status: ToolCall["status"], more: ToolCall = {}): ToolCall => ({
  tool: "Bash", prompt_id: "one", status, retry_key: key, ...more,
});
const failed = call("failed");
const ok = call("ok");

test("success counts once, closes the chain and leaves a later failure to start another", () => {
  const calls = [ok, ok, failed, ok, ok, failed, failed, ok];
  assert.equal(countRetries("codex", calls).unchanged, 3);
  assert.equal(countRetries("codex", [failed, call("ok", { retry_key: other })]).unchanged, 0);
});

test("parallel attempts only see finished failures, successes and edits", () => {
  const timed = (base: ToolCall, start: number, duration: number): ToolCall => ({
    ...base, at: new Date(start * 1000).toISOString(), duration_ms: duration * 1000,
  });
  const slow = timed(failed, 0, 10);
  const overlap = timed(ok, 1, 1);
  const edit = timed(call("ok", { tool: "Edit", retry_key: other }), 3, 5);
  assert.equal(countRetries("codex", [slow, overlap]).unchanged, 0);
  const untimed = call("denied", { tool: "Read", agent_id: "child", at: null });
  assert.equal(countRetries("codex", [slow, untimed, overlap]).unchanged, 0);
  assert.equal(countRetries("codex", [slow, untimed, timed(ok, 10, 1)]).unchanged, 1);
  assert.equal(countRetries("codex", [slow, overlap, timed(ok, 10, 1)]).unchanged, 1);
  assert.equal(countRetries("codex", [slow, edit, timed(ok, 11, 1)]).unchanged, 1);
  assert.equal(countRetries("codex", [timed(failed, 0, 2), edit, timed(ok, 5, 5)]).unchanged, 1);
  assert.equal(countRetries("codex", [timed(failed, 0, 2), edit, timed(ok, 8, 1)]).after_change, 1);
  assert.equal(countRetries("codex", [slow, ok]).unchanged, 1);
  const precise = { ...failed, at: "2026-12-31T10:00:00.000900Z", duration_ms: 1000 };
  const during = { ...ok, at: "2026-12-31T10:00:01.000100Z" };
  const later = { ...ok, at: "2026-12-31T10:00:01.000900Z" };
  assert.equal(countRetries("claude-code", [precise, during]).unchanged, 0);
  assert.equal(countRetries("claude-code", [precise, later]).unchanged, 1);
});

test("one patch attempt can have multiple file edits, with or without a duration", () => {
  const edit = (status: ToolCall["status"], id: string, start: number, duration_ms = 0) =>
    call(status, { tool: "Write", tool_use_id: id, at: new Date(start).toISOString(), duration_ms });
  for (const duration of [0, 10]) {
    const patch = [
      edit("failed", "a", 0, duration), edit("failed", "a#2", 0, duration),
      edit("ok", "b", 20, duration), edit("ok", "b#2", 20, duration),
    ];
    const result = countRetries("codex", patch);
    assert.deepEqual([result.unchanged, result.after_change], [1, 0]);
    assert.equal(result.by_tool.Write!.unchanged, 1);
    const open = countRetries("opencode", [
      call("failed", { tool: "apply_patch" }),
      edit("ok", "b:0", 20, duration), edit("ok", "b:1", 20 + duration),
    ]);
    assert.deepEqual([open.unchanged, open.after_change], [1, 0]);
    for (const counts of [result, open]) {
      assert.equal(counts.calls, 2);
      assert.equal(retriesPer100({ retry_calls: counts.calls, unchanged_retries: counts.unchanged }), 50);
    }
    const mixed = countRetries("codex", [patch[0]!, { ...patch[1]!, tool: "Edit" }]);
    assert.deepEqual(mixed.by_tool.Edit, { calls: 0, unchanged: null, after_change: null, reasons: ["patch_part"] });
    assert.equal(mixed.by_tool.Write!.calls, 1);
    assert.deepEqual(mixed.reasons, []);
  }
  // An ID suffix on its own does not make two calls one patch.
  assert.equal(countRetries("codex", [edit("failed", "a", 0), edit("ok", "a#2", 1)]).unchanged, 1);
});

test("a chain belongs to one turn and agent even when calls interleave", () => {
  const child = { agent_id: "child" };
  const later = { prompt_id: "two" };
  const calls = [failed, call("ok", child), call("ok", later), call("failed", child), ok, call("ok", child)];
  assert.equal(countRetries("claude-code", calls).unchanged, 2);
  assert.equal(countRetries("claude-code", [call("failed", { prompt_id: null }), call("ok", { prompt_id: null })]).unchanged, null);
});

test("calls without an outcome neither open, count in, nor close a retry chain", () => {
  for (const status of ["denied", "interrupted", "rejected", "no_result", "unknown"] as const) {
    assert.equal(countRetries("codex", [call(status), ok]).unchanged, 0);
    assert.equal(countRetries("codex", [failed, call(status), ok]).unchanged, 1);
    // Nor in the calls a rate is taken over, which they could only lower.
    const counted = countRetries("codex", [failed, call(status), call(status), ok]);
    assert.deepEqual([counted.calls, counted.by_tool.Bash!.calls, counted.reasons], [2, 2, []]);
    // Nor as a call that could not be checked.
    for (const unsettled of [call(status), call(status, { retry_key: undefined }), call(status, { prompt_id: undefined })]) {
      const none = countRetries("codex", [unsettled]);
      assert.deepEqual([none.unchanged, none.after_change, none.calls, none.reasons], [null, null, 0, []]);
      assert.equal(none.by_tool.Bash, undefined);
    }
  }
});

test("OpenCode's stand-ins for changes no tool claimed count as changes, not as calls", () => {
  const standIn = (id: string): ToolCall => ({ tool: "Edit", tool_use_id: id, prompt_id: "one", status: "ok", input_sha256: "", lines_added: 1 });
  for (const id of ["diff:msg_1:0", "agent-1:diff:msg_1:2"]) {
    const counted = countRetries("opencode", [failed, standIn(id), ok]);
    assert.deepEqual([counted.unchanged, counted.after_change, counted.calls, counted.reasons], [0, 1, 2, []]);
    assert.equal(counted.by_tool.Edit, undefined);
  }
  // Elsewhere an edit without an input hash is still one that could not be checked.
  assert.deepEqual(countRetries("claude-code", [failed, standIn("diff:msg_1:0"), ok]).reasons, ["missing_input"]);
});

test("only changes between attempts count, and each failure resets the reference point", () => {
  for (const change of [
    call("ok", { tool: "apply_patch", retry_key: other }),
    call("ok", { tool: "patch", retry_key: other }),
    call("ok", { tool: "NotebookEdit", retry_key: other }),
    call("ok", { tool: "Write", retry_key: undefined }),
    call("failed", { retry_key: other, lines_added: 1, agent_id: "child" }),
    call("ok", { retry_key: other, lines_removed: 1 }),
  ]) {
    const result = countRetries("codex", [failed, change, call("failed", { lines_added: 1 }), ok]);
    assert.deepEqual([result.unchanged, result.after_change], [1, 1]);
  }
  assert.equal(countRetries("codex", [failed, call("failed", { tool: "Edit", retry_key: other }), ok]).unchanged, 1);
});

test("missing identities are unknown, including Grok edits and older shell calls with identical previews and input hashes", () => {
  for (const tool of ["Bash", "Shell", "Edit", "Write"]) {
    const legacy = { tool, retry_key: undefined, input_sha256: key, input_summary: "same" };
    const result = countRetries("grok", [call("failed", legacy), call("ok", legacy)]);
    assert.equal(result.unchanged, null);
    assert.equal(result.by_tool[tool]!.after_change, null);
  }
  const missing = { tool: "Read", retry_key: undefined, input_sha256: createHash("sha256").update("null").digest("hex") };
  const unknown = countRetries("codex", [call("failed", missing), call("ok", missing)]);
  assert.equal(unknown.unchanged, null);
  assert.deepEqual(unknown.reasons, ["missing_input"]);
  assert.equal(countRetries("cursor", [failed, ok]).unchanged, null);
  assert.equal(countRetries("codex", [{ tool: "Read", input_sha256: "" }]).unchanged, null);
});

let db: Db;
let app: ReturnType<typeof createApp>;
const admin = "test-admin";
before(async () => {
  db = await testDb();
  app = createApp(db, { bootstrap: { token: admin, email: "admin@example.com" } });
});
after(() => db.close());

async function get<T>(path: string, token = admin): Promise<T> {
  const response = await app.request(`/api/v1/${path}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  return await response.json() as T;
}

async function put(id: string, calls: ToolCall[], repo: string, source = "codex", token = admin, model = "alpha") {
  const path = `sessions/m/${source}/${id}`;
  const response = await app.request(`/api/v1/${path}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      schema_version: 1,
      session: {
        schema_version: 1, machine_id: "m", source, session_id: id, models: [model],
        repo: { root: `~/${repo}` }, content: "metadata", tool_calls: calls, unchanged_retries: 999,
        counts: { tool_calls: 999, prompts: 1 },
      },
    }),
  });
  assert.equal(response.status, 200, await response.text());
  return path;
}

test("uploads, replacements, session detail, sorting and export use the server's own counts", async () => {
  const test = { labels: ["test", "build", "test"], model: "model", confidence: 0.9 };
  const calls = [failed, call("failed", { activity: test }), call("ok", { tool: "Edit", retry_key: other }), call("ok", { activity: test })];
  const path = await put("retry", calls, "project");
  const detail = await get<SessionDetail>(path);
  const counts = { unchanged: 1, after_change: 1, calls: 2, reasons: [] };
  assert.deepEqual(detail.retries?.by_activity, { test: counts, build: counts });
  assert.deepEqual(detail.retries?.by_tool.Bash, { ...counts, calls: 3 });
  assert.equal(detail.retries?.by_tool.Edit?.unchanged, 0);
  assert.equal(detail.retries?.unchanged, 1);
  assert.equal(detail.retries?.after_change, 1);

  const cursor = await put("unknown", [ok], "project", "cursor");
  assert.deepEqual((await get<SessionDetail>(cursor)).retries?.reasons, ["cursor"]);
  await put("none", [ok], "project");
  const list = await get<SessionList>("sessions?repo=project&sort=retries");
  assert.deepEqual(list.sessions.map(s => [s.session_id, s.unchanged_retries]), [["retry", 1], ["none", 0], ["unknown", null]]);
  const response = await app.request("/api/v1/export", { headers: { authorization: `Bearer ${admin}` } });
  assert.equal(response.status, 200);
  const exported = (await response.text()).trim().split("\n").map(line => JSON.parse(line)).find(r => r.type === "session" && r.session_id === "retry");
  assert.deepEqual([exported.unchanged_retries, exported.retries_after_change], [1, 1]);

  await put("retry", [failed, ok, ok], "project");
  assert.equal((await get<SessionDetail>(path)).retries?.after_change, 0);
  await put("retry", [ok], "project");
  assert.equal((await get<SessionDetail>(path)).retries?.unchanged, 0);
});

test("backfill distinguishes pending from unavailable and counts only eligible calls on older collectors", async () => {
  const mcp = { tool: "mcp__test__fetch", retry_key: undefined, input_sha256: key };
  const shell = { tool: "Bash", retry_key: undefined, input_sha256: other };
  const calls = [call("failed", mcp), call("ok", mcp), call("failed", shell), call("ok", shell)];
  const path = await put("old", [failed, ok], "legacy");
  // An older server replaced the payload after the new server started.
  await db.query("UPDATE sessions SET payload = jsonb_set(payload, '{session,tool_calls}', $1::jsonb) WHERE session_id = 'old'", [JSON.stringify(calls)]);
  assert.equal((await get<SessionDetail>(path)).retries, null);
  const [pending] = (await get<SessionList>("sessions?repo=legacy")).sessions;
  assert.equal(pending!.unchanged_retries, null);
  assert.equal(pending!.retry_reasons, null);
  const summary = async () => (await get<Summary>("summary?repo=legacy")).total;
  assert.equal((await summary()).unchanged_retries_per_100, null);
  assert.deepEqual((await summary()).retry_coverage, { pending: 1, uncounted: 1, partial: 0 });
  assert.deepEqual(await readRetries(db, 1), { read: 1, failed: 0 });
  assert.deepEqual(await readRetries(db), { read: 0, failed: 0 });
  const result = (await get<SessionDetail>(path)).retries!;
  assert.equal(result.by_tool.Bash!.unchanged, null);
  assert.equal(result.by_tool[mcp.tool]!.unchanged, 1);
  assert.deepEqual(result.reasons, ["missing_command_key"]);
  assert.deepEqual((await summary()).retry_coverage, { pending: 0, uncounted: 0, partial: 1 });
  assert.equal((await summary()).unchanged_retries_per_100, 50);
});

test("backfill cannot overwrite a concurrent replacement or lose counts when only outcomes change", async () => {
  const path = await put("race", [ok], "race");
  const change = async (calls: ToolCall[]) => db.query(
    "UPDATE sessions SET payload = jsonb_set(payload, '{session,tool_calls}', $1::jsonb) WHERE session_id = 'race'",
    [JSON.stringify(calls)],
  );
  await change([failed, ok]);
  // Pause just after the read, while an older server replaces the calls.
  let replaced = false;
  const racing: Db = {
    ...db,
    async query<T>(sql: string, params?: unknown[]) {
      const rows = await db.query<T>(sql, params);
      if (!replaced && rows.some(row => row && typeof row === "object" && "calls" in row)) {
        replaced = true;
        await change([failed, failed, ok]);
      }
      return rows;
    },
  };
  assert.deepEqual(await readRetries(racing), { read: 0, failed: 1 });
  assert.equal((await get<SessionDetail>(path)).retries, null);
  assert.deepEqual(await readRetries(db), { read: 1, failed: 0 });
  await db.query("UPDATE sessions SET payload = jsonb_set(payload, '{outcomes}', '[]'::jsonb) WHERE session_id = 'race'");
  assert.equal((await get<SessionDetail>(path)).retries?.unchanged, 2);
});

test("summary and Compare pool calls within the selected people, repositories, agents and models", async () => {
  const ann = await tokenFor(db, { email: "ann@example.com", role: "member" });
  for (let i = 0; i < MIN_N; i++) await put("sample-" + i, i ? [ok] : [failed, failed, ok], "sample", "codex", ann);
  await put("different-model", [ok], "sample", "codex", ann, "beta");
  await put("different-person", [ok], "sample");
  await put("different-repo", [ok], "another", "codex", ann);
  await put("cursor", [ok], "sample", "cursor", ann);
  const filters = "repo=sample&user=ann";
  const { total } = await get<Summary>("summary?by=model&" + filters);
  assert.equal(total.unchanged_retries_per_100, 200 / (MIN_N + 3));
  assert.equal(total.retry_calls, MIN_N + 3);
  assert.equal(total.retry_coverage.uncounted, 1);
  const byAgent = await get<Compare>("compare?" + filters);
  assert.equal(byAgent.groups[0]!.sessions.unchanged_retries_per_100.value, total.unchanged_retries_per_100);
  assert.equal(byAgent.groups[1]!.sessions.unchanged_retries_per_100.value, null);
  const byModel = await get<Compare>("compare?by=tool_model&repo=sample", ann);
  const alpha = byModel.groups.find(g => g.model === "alpha" && g.tool === "codex")!;
  assert.equal(alpha.sessions.unchanged_retries_per_100.value, 200 / (MIN_N + 2));
  assert.equal(alpha.sessions.unchanged_retries_per_100.n, MIN_N);
  assert.equal(byModel.groups.find(g => g.model === "beta")!.sessions.unchanged_retries_per_100.status, "insufficient");
});

test("the upgrade leaves old sessions pending and the background job reads one batch at a time", async (t) => {
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-retries-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const old = await openDb(url, { migrations: migrationAt("ALTER TABLE sessions ADD COLUMN unchanged_retries") });
  try {
    const read = { tool: "Read", retry_key: undefined, input_sha256: key };
    const calls = [call("failed", read), call("ok", read)];
    await old.query(
      `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload) VALUES
         ('default', 'm', 'codex', 'legacy', 'ann@example.com', 'previews', $1::jsonb),
         ('default', 'm', 'cursor', 'unknown', 'ann@example.com', 'metadata', '{"session":{}}')`,
      [JSON.stringify({ session: { tool_calls: calls } })],
    );
  } finally {
    await old.close();
  }
  const upgraded = await openDb(url);
  t.after(() => upgraded.close());
  const server = createApp(upgraded, { bootstrap: { token: admin, email: "ann@example.com" } });
  const detail = async () => {
    const response = await server.request("/api/v1/sessions/m/codex/legacy", { headers: { authorization: `Bearer ${admin}` } });
    assert.equal(response.status, 200);
    return (await response.json() as SessionDetail).retries;
  };
  assert.equal(await detail(), null);
  assert.deepEqual(await readRetries(upgraded, 1), { read: 2, failed: 0 });
  assert.equal((await detail())?.unchanged, 1);
  assert.deepEqual(await readRetries(upgraded), { read: 0, failed: 0 });
});
