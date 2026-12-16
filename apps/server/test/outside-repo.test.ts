// Files outside a session's repository, as an older collector sent them:
// none of the repository's, whether stored before or after this server.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REWRITTEN_BELOW } from "@sessionly/schema";
import { migrationAt, openDb } from "../src/db.ts";
import { outsideRepo, withinRepository } from "../src/within-repo.ts";
import { testDbUrl } from "./helpers.ts";

test("a path from the home directory, the root of the file system or above the repository is outside it", () => {
  for (const path of ["/tmp/attr.kggm/github.diff", "~/notes.md", "~", "C:\\Users\\ann\\a.rs", "c:/a.rs", "\\\\server\\share\\a", "..", "../client/x.ts", "..\\client\\x.ts"]) {
    assert.equal(outsideRepo(path), true, path);
  }
  for (const path of ["src/a.rs", ".", "CLAUDE.md", ".claude/worktrees/x/a.rs", "a~b", "..rc", "...", "a/../b.rs", null, undefined, 4]) {
    assert.equal(outsideRepo(path), false, String(path));
  }
});

test("a file is rewritten below the share the collector counts it so at", () => {
  const rust = readFileSync(new URL("../../../crates/sessionly/src/rewrite.rs", import.meta.url), "utf8");
  assert.match(rust, new RegExp(`pub const REWRITTEN_BELOW: f64 = ${REWRITTEN_BELOW};`));
});

test("an upload with nothing outside its repository is stored as it was sent", () => {
  const upload = {
    schema_version: 1,
    session: {
      repo: { root: "~/src/web", remote: null, branch: null },
      counts: { files_changed: 7, lines_added: 70 },
      files: [{ path: "src/a.rs", writes: 1, lines_added: 3 }],
    },
    // An older collector's measurement with no files listed: its totals are what it said.
    rewrite: { files_measured: 2, files_rewritten: 1, lines_added: 20, lines_surviving: 12, files: [] },
    checkpoints: [{ checkpoint: "7d", added: 20, surviving: 12 }],
  } as any;
  assert.deepEqual(withinRepository(upload), upload);
});

test("sessions stored before are made what they would be stored as now", async (t) => {
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-outside-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const old = await openDb(url, { migrations: migrationAt("UPDATE sessions SET repo = NULL WHERE repo_root IS NULL") });
  const scratch = "/tmp/claude-1000/-home-ann-src-web/s1/scratchpad/review-837.md";
  const checkpoint = { added: 2854, surviving: 8, measured_at: "2026-11-17T10:30:00Z", age_seconds: 7 * 86_400, ended_at: "2026-11-10T10:30:00Z" };
  const outside = {
    session: {
      repo: { root: "~/src/web", remote: "github.com/acme/web", branch: "main" },
      cwd: "~/src/web",
      counts: { prompts: 2, files_read: 2, files_changed: 3, lines_added: 2894, lines_removed: 2 },
      files: [
        { path: "src/a.ts", reads: 1, writes: 1, lines_added: 10, lines_removed: 2 },
        { path: "/tmp/attr.kggm/github.diff", writes: 1, lines_added: 2844, created: true },
        { path: scratch, reads: 1, writes: 1, lines_added: 40 },
      ],
      tool_calls: [
        { tool_use_id: "t1", tool: "Edit", file_path: "src/a.ts" },
        { tool_use_id: "t2", tool: "Write", file_path: scratch },
        { tool_use_id: "t3", tool: "Bash" },
      ],
      instruction_files: ["CLAUDE.md", "~/.claude/CLAUDE.md"],
    },
    rewrite: {
      measured_at: "2026-11-17T10:30:00Z",
      files_measured: 2,
      files_rewritten: 1,
      lines_added: 2854,
      lines_surviving: 8,
      files: [
        { path: "src/a.ts", lines_added: 10, lines_surviving: 8, exists: true },
        { path: "/tmp/attr.kggm/github.diff", lines_added: 2844, lines_surviving: 0, exists: false },
      ],
    },
    // A worktree's copy, as an older collector named it: a pull request's file is matched by it.
    lines: [
      { path: "src/a.ts", model: null, hashes: ["0102030405060708"] },
      { path: "~/src/web-wt/src/a.ts", model: null, hashes: ["0807060504030201", "0807060504030202"] },
    ],
    checkpoints: [{ checkpoint: "7d", ...checkpoint }],
  };
  const clean = {
    session: {
      repo: { root: "~/src/web", remote: "github.com/acme/web", branch: "main" },
      counts: { files_changed: 1, lines_added: 5 },
      files: [{ path: "src/b.ts", writes: 1, lines_added: 5 }],
      tool_calls: [{ tool_use_id: "t1", tool: "Edit", file_path: "src/b.ts" }],
    },
    rewrite: { files_measured: 1, files_rewritten: 0, lines_added: 5, lines_surviving: 5, files: [{ path: "src/b.ts", lines_added: 5, lines_surviving: 5, exists: true }] },
    checkpoints: [{ checkpoint: "7d", ...checkpoint, added: 5, surviving: 5 }],
  };
  const loose = { session: { cwd: "~/Downloads/x", counts: { files_changed: 1, lines_added: 3 }, files: [{ path: "~/Downloads/x/a.txt", writes: 1, lines_added: 3 }] } };
  const home = { session: { repo: { root: "~", remote: null, branch: null }, cwd: "~/projects", counts: { files_changed: 1, lines_added: 4 }, files: [{ path: "projects/a.md", writes: 1, lines_added: 4 }] } };
  await old.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, repo, repo_root, cwd,
                           files_changed, lines_added, lines_removed, rw_files_measured, rw_files_rewritten, rw_lines_added, rw_lines_surviving,
                           checkpoints, payload) VALUES
       ('default', 'm1', 'claude-code', 'outside', 'ann@example.com', 'metadata', 'github.com/acme/web', '~/src/web', '~/src/web',
        3, 2894, 2, 2, 1, 2854, 8, $1::jsonb, $2::jsonb),
       ('default', 'm1', 'claude-code', 'clean', 'ann@example.com', 'metadata', 'github.com/acme/web', '~/src/web', '~/src/web',
        1, 5, 0, 1, 0, 5, 5, $3::jsonb, $4::jsonb),
       ('default', 'm1', 'claude-code', 'loose', 'ann@example.com', 'metadata', '~/Downloads/x', NULL, '~/Downloads/x',
        1, 3, 0, NULL, NULL, NULL, NULL, '{}', $5::jsonb),
       ('default', 'm1', 'claude-code', 'home', 'ann@example.com', 'metadata', '~', '~', '~/projects',
        1, 4, 0, NULL, NULL, NULL, NULL, '{}', $6::jsonb)`,
    [
      JSON.stringify({ "7d": checkpoint }),
      JSON.stringify(outside),
      JSON.stringify({ "7d": { ...checkpoint, added: 5, surviving: 5 } }),
      JSON.stringify(clean),
      JSON.stringify(loose),
      JSON.stringify(home),
    ],
  );
  await old.close();
  const now = await openDb(url);
  t.after(() => now.close());
  const rows = await now.query<any>(
    `SELECT session_id, repo, repo_root, files_changed, lines_added, lines_removed, rw_files_measured, rw_files_rewritten,
            rw_lines_added, rw_lines_surviving, checkpoints, hashed_lines, payload
     FROM sessions ORDER BY session_id`,
  );
  const json = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);
  const by = Object.fromEntries(rows.map((row) => [row.session_id, { ...row, payload: json(row.payload), checkpoints: json(row.checkpoints) }]));

  const o = by.outside;
  assert.deepEqual(
    [o.repo, o.files_changed, Number(o.lines_added), Number(o.lines_removed), o.rw_files_measured, o.rw_files_rewritten, Number(o.rw_lines_added), Number(o.rw_lines_surviving)],
    ["github.com/acme/web", 1, 10, 2, 1, 0, 10, 8],
  );
  // What it kept at 7 days was of the file outside it too: not known of the repository's alone.
  assert.deepEqual(o.checkpoints, {});
  assert.equal(o.payload.checkpoints, undefined);
  const text = JSON.stringify(o.payload);
  assert.ok(!text.includes("/tmp") && !text.includes("~/.claude"), text);
  assert.deepEqual(o.payload.session.files.map((f: any) => f.path), ["src/a.ts"]);
  assert.deepEqual(o.payload.session.counts, { prompts: 2, files_read: 1, files_changed: 1, lines_added: 10, lines_removed: 2 });
  assert.deepEqual(o.payload.session.tool_calls, [
    { tool_use_id: "t1", tool: "Edit", file_path: "src/a.ts" },
    { tool_use_id: "t2", tool: "Write", file_path: null },
    { tool_use_id: "t3", tool: "Bash" },
  ]);
  assert.deepEqual(o.payload.session.instruction_files, ["CLAUDE.md"]);
  assert.deepEqual(o.payload.rewrite, withinRepository(outside as any).rewrite);
  assert.deepEqual([o.payload.lines, o.hashed_lines], [outside.lines, 3]);

  // Nothing outside: as it was.
  const c = by.clean;
  assert.deepEqual(c.payload, clean);
  assert.deepEqual([c.files_changed, c.rw_files_measured, Object.keys(c.checkpoints)], [1, 1, ["7d"]]);

  // In no repository: filed under none, with no file of one.
  const l = by.loose;
  assert.deepEqual([l.repo, l.repo_root, l.files_changed, Number(l.lines_added)], [null, null, 0, 0]);
  assert.deepEqual(l.payload.session.files, []);
  // A home directory kept in git is none either.
  const h = by.home;
  assert.deepEqual([h.repo, h.repo_root, h.files_changed, Number(h.lines_added)], [null, null, 0, 0]);
  assert.equal(h.payload.session.repo, null);
  assert.deepEqual(h.payload.session.files, []);
});
