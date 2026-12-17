// Files outside a session's repository, as an older collector sent them:
// none of the repository's, whether stored before or after this server.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REWRITTEN_BELOW } from "@sessionly/schema";
import { createApp } from "../src/app.ts";
import { checkedRow, keepWithinRepository, migrationAt, openDb, type Db, type Queryable } from "../src/db.ts";
import { outsideRepo, withinRepository } from "../src/within-repo.ts";
import { testDb, testDbUrl, tokenFor } from "./helpers.ts";

test("a path from the home directory, the root of the file system or above the repository is outside it", () => {
  for (const path of ["/tmp/attr.kggm/github.diff", "~/notes.md", "~", "C:\\Users\\ann\\a.rs", "c:/a.rs", "\\\\server\\share\\a", "..", "../client/x.ts", "..\\client\\x.ts"]) {
    assert.equal(outsideRepo(path), true, path);
  }
  for (const path of ["src/a.rs", ".", "CLAUDE.md", ".claude/worktrees/x/a.rs", "a~b", "..rc", "...", "a/../b.rs", null, undefined, 4]) {
    assert.equal(outsideRepo(path), false, String(path));
  }
});

test("a path that goes above the repository partway is outside it, read without the disk", () => {
  for (const path of ["a/../../secret.txt", "./../x", "src/./../../x", "a\\..\\..\\x", "a/b/../../../x", "./..", "a/../.."]) {
    assert.equal(outsideRepo(path), true, path);
  }
  for (const path of ["a/../b.rs", "./src/a.rs", "a/b/../../c.rs", "a/..", "./."]) {
    assert.equal(outsideRepo(path), false, path);
  }
  const ran = (cwd: string, root: string | null) =>
    withinRepository({ schema_version: 1, session: { cwd, repo: root === null ? null : { root, remote: null, branch: null } } } as any).session!.cwd;
  assert.equal(ran("/srv/web/../private", "/srv/web"), null);
  assert.equal(ran("/srv/web/./../web-old", "/srv/web"), null);
  assert.equal(ran("/srv/web/a/../b", "/srv/web"), "/srv/web/a/../b");
  assert.equal(ran("~/..", null), null);
  assert.equal(ran("~/../bob/web", "~/src/web"), null);
  assert.equal(ran("~/src/../notes", null), "~/src/../notes");
  const lines = (...paths: string[]) => paths.map((path) => ({ path, model: null, hashes: ["0102030405060708"] }));
  const sent = { schema_version: 1, session: { repo: { root: "~/src/web", remote: null, branch: null } }, lines: lines("src/a.ts", "src/../../x.ts", "~/src/web-wt/../../../etc/a.ts") } as any;
  assert.deepEqual(withinRepository(sent).lines, lines("src/a.ts"));
});

test("a session in no repository has no file of one, whatever its paths are", () => {
  const sent = {
    schema_version: 1,
    session: {
      repo: null,
      cwd: "~/notes",
      counts: { files_read: 1, files_changed: 1, lines_added: 3, lines_removed: 0 },
      files: [{ path: "hello.py", reads: 1, writes: 1, lines_added: 3 }],
      tool_calls: [{ tool_use_id: "t1", tool: "Write", file_path: "hello.py" }],
      instruction_files: ["AGENTS.md"],
    },
    rewrite: { files_measured: 1, files_rewritten: 0, lines_added: 3, lines_surviving: 3, files: [{ path: "hello.py", lines_added: 3, lines_surviving: 3, exists: true }] },
    checkpoints: [{ checkpoint: "1d", added: 3, surviving: 3 }],
    lines: [{ path: "hello.py", model: null, hashes: ["0102030405060708"] }],
  } as any;
  const kept = withinRepository(sent);
  assert.deepEqual(kept.session!.files, []);
  assert.deepEqual(kept.session!.counts, { files_read: 0, files_changed: 0, lines_added: 0, lines_removed: 0 });
  assert.deepEqual(kept.session!.tool_calls, [{ tool_use_id: "t1", tool: "Write", file_path: null }]);
  assert.deepEqual(kept.session!.instruction_files, []);
  assert.deepEqual([kept.rewrite!.files, kept.rewrite!.files_measured, kept.rewrite!.lines_added], [[], 0, 0]);
  assert.equal(kept.checkpoints, undefined);
  assert.deepEqual(kept.lines, []);
  // Where it ran keeps its own rule.
  assert.equal(kept.session!.cwd, "~/notes");
});

test("a session in no repository counts no file and no rewrite, though it lists none, and one in a repository keeps what it said", async (t) => {
  const measured_at = "2026-11-17T10:30:00Z";
  const figures = {
    session: { cwd: "~/notes", counts: { prompts: 2, files_read: 1, files_changed: 2, lines_added: 30, lines_removed: 4 } },
    rewrite: { measured_at, files_measured: 2, files_rewritten: 1, lines_added: 30, lines_surviving: 10 },
    checkpoints: [{ checkpoint: "1d", added: 30, surviving: 10 }],
  };
  for (const files of [undefined, []]) {
    const sent = {
      schema_version: 1,
      session: { ...figures.session, repo: null, ...(files ? { files } : {}) },
      rewrite: { ...figures.rewrite, ...(files ? { files } : {}) },
      checkpoints: figures.checkpoints,
    } as any;
    const kept = withinRepository(sent);
    assert.deepEqual(kept.session!.counts, { prompts: 2, files_read: 0, files_changed: 0, lines_added: 0, lines_removed: 0 }, String(files));
    assert.deepEqual(kept.rewrite, { measured_at, files: [], files_measured: 0, files_rewritten: 0, lines_added: 0, lines_surviving: 0 }, String(files));
    assert.equal(kept.checkpoints, undefined);
  }
  // An older collector's figures with no files listed, of a repository: what it said.
  const inRepo = { schema_version: 1, session: { ...figures.session, repo: { root: "~/src/web", remote: null, branch: null } }, rewrite: figures.rewrite, checkpoints: figures.checkpoints } as any;
  assert.deepEqual(withinRepository(inRepo), inRepo);

  // Stored before: the database finds it has something to take out, and its columns are counted again.
  const db = await testDb();
  t.after(() => db.close());
  await db.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, files_changed, lines_added, lines_removed,
                           rw_files_measured, rw_files_rewritten, rw_lines_added, rw_lines_surviving, payload)
     VALUES ('default', 'm1', 'claude-code', 'counted', 'ann@example.com', 'metadata', 2, 30, 4, 2, 1, 30, 10, $1::jsonb),
            ('default', 'm1', 'claude-code', 'in-repo', 'ann@example.com', 'metadata', 2, 30, 4, 2, 1, 30, 10, $2::jsonb)`,
    [JSON.stringify({ session: figures.session, rewrite: figures.rewrite }), JSON.stringify({ session: inRepo.session, rewrite: figures.rewrite })],
  );
  assert.deepEqual(await keepWithinRepository(db), { read: 2, failed: 0 });
  const rows = await db.query<any>(
    `SELECT session_id, files_changed, lines_added, lines_removed, rw_files_measured, rw_files_rewritten, rw_lines_added, rw_lines_surviving
     FROM sessions ORDER BY session_id`,
  );
  assert.deepEqual(
    rows.map((r) => [r.session_id, ...Object.values(r).slice(1).map(Number)]),
    [
      ["counted", 0, 0, 0, 0, 0, 0, 0],
      ["in-repo", 2, 30, 4, 2, 1, 30, 10],
    ],
  );
});

test("a cloud sandbox whose home directory is its checkout is a repository, and a person's home directory kept in git none", () => {
  const at = (more: object) =>
    ({ schema_version: 1, session: { repo: { root: "~", remote: "github.com/acme/web", branch: "work" }, files: [{ path: "src/a.ts", writes: 1 }], ...more } }) as any;
  for (const cloud of [{ runtime: { kind: "cloud", id: "cse_1" } }, { machine_id: "cloud" }]) {
    const kept = withinRepository(at(cloud)).session!;
    assert.deepEqual([kept.repo?.root, kept.files!.map((f) => f.path)], ["~", ["src/a.ts"]], JSON.stringify(cloud));
  }
  const person = withinRepository(at({ machine_id: "m1", runtime: null })).session!;
  assert.deepEqual([person.repo, person.files], [null, []]);
});

test("sessions stored before with nothing to take out are told so without their payloads read, and the rest one at a time", async (t) => {
  const db = await testDb();
  t.after(() => db.close());
  const repo = { root: "~/src/web", remote: "github.com/acme/web", branch: "main" };
  const rows: [string, unknown][] = [
    ["clean", { session: { repo, cwd: "~/src/web", files: [{ path: "src/a.ts", writes: 1 }], tool_calls: [{ tool: "Edit", file_path: "src/a.ts" }, { tool: "Bash" }], instruction_files: ["CLAUDE.md"] }, lines: [{ path: "~/src/web-wt/src/a.ts", hashes: [] }] }],
    ["nowhere", { session: { cwd: "~/Downloads", files: [] } }],
    ["sandbox", { session: { runtime: { kind: "cloud" }, repo: { root: "~", remote: "github.com/acme/web" }, files: [{ path: "src/a.ts", writes: 1 }] } }],
    ["on-basis", { session: { repo }, checkpoints: [{ checkpoint: "1d", added: 1, surviving: 1, basis: 2 }] }],
    ["scratch", { session: { repo, files: [{ path: "/tmp/x.md", writes: 1 }] } }],
    ["up", { session: { repo, files: [{ path: "src/../../x.md", writes: 1 }] } }],
    ["home", { session: { repo: { root: "~" }, files: [] } }],
    ["no-repo-file", { session: { files: [{ path: "hello.py", writes: 1 }] } }],
    ["old-checkpoint", { session: { repo }, checkpoints: [{ checkpoint: "1d", added: 1, surviving: 1 }] }],
    ["ran-in-tmp", { session: { repo, cwd: "/tmp/scratch" } }],
  ];
  for (const [id, payload] of rows) {
    await db.query(
      `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload)
       VALUES ('default', 'm1', 'claude-code', $1, 'ann@example.com', 'metadata', $2::jsonb)`,
      [id, JSON.stringify(payload)],
    );
  }
  // Each payload read, as how many came at once.
  const read: [string, number][] = [];
  const watch = (q: Queryable): Queryable => ({
    query: async <T,>(text: string, params?: unknown[]) => {
      const got = await q.query<T>(text, params);
      const first = got[0] as Record<string, unknown> | undefined;
      if (first && "payload" in first) read.push([String((first as any).session_id ?? params?.[3]), got.length]);
      return got;
    },
  });
  const watched: Db = { ...db, query: watch(db).query, transaction: (fn, options) => db.transaction((tx) => fn(watch(tx)), options) };
  assert.deepEqual(await keepWithinRepository(watched), { read: rows.length, failed: 0 });
  assert.deepEqual(read, [["home", 1], ["no-repo-file", 1], ["old-checkpoint", 1], ["ran-in-tmp", 1], ["scratch", 1], ["up", 1]]);
  const [left] = await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM sessions WHERE paths_checked IS NOT TRUE`);
  assert.equal(Number(left!.n), 0);
  const same = await db.query<{ session_id: string; payload: unknown }>(`SELECT session_id, payload FROM sessions ORDER BY session_id`);
  const now = Object.fromEntries(same.map((r) => [r.session_id, typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload]));
  for (const id of ["clean", "nowhere", "sandbox", "on-basis"]) assert.deepEqual(now[id], Object.fromEntries(rows)[id], id);
  for (const id of ["scratch", "up", "home", "no-repo-file", "old-checkpoint", "ran-in-tmp"]) assert.notDeepEqual(now[id], Object.fromEntries(rows)[id], id);
});

test("where a cloud session ran is kept as it was sent, and a checkout outside the home directory named by its folder is a repository", () => {
  const ran = (session: object) => withinRepository({ schema_version: 1, session } as any).session!;
  // A sandbox holds nothing of anyone's, and a folder rule stops a session by where it ran.
  for (const cloud of [{ runtime: { kind: "cloud" } }, { machine_id: "cloud" }]) {
    assert.equal(ran({ ...cloud, cwd: "/tmp/notes", repo: null }).cwd, "/tmp/notes", JSON.stringify(cloud));
    assert.equal(ran({ ...cloud, cwd: "/workspace/../srv", repo: { root: "/workspace", remote: null } }).cwd, "/workspace/../srv");
  }
  assert.equal(ran({ machine_id: "m1", cwd: "/tmp/notes", repo: null }).cwd, null);
  // A collector from 0.14.0 sends a checkout outside the home directory by its folder's last name, and no cwd.
  const named = {
    machine_id: "m1", cwd: null, repo: { root: "wt", remote: "github.com/acme/web", branch: "main" },
    counts: { files_changed: 1 }, files: [{ path: "src/a.ts", writes: 1 }], tool_calls: [{ tool: "Edit", file_path: "src/a.ts" }],
  };
  assert.deepEqual(ran(named), named);
  const alone = { ...named, repo: { root: "web", remote: null, branch: null } };
  assert.deepEqual(ran(alone), alone);
});

test("a file is rewritten below the share the collector counts it so at", () => {
  const rust = readFileSync(new URL("../../../crates/sessionly/src/rewrite.rs", import.meta.url), "utf8");
  assert.match(rust, new RegExp(`pub const REWRITTEN_BELOW: f64 = ${REWRITTEN_BELOW};`));
});

test("where a session ran is kept in its repository or under the home directory, and line hashes anywhere but outside it", () => {
  const ran = (cwd: string | null, root: string | null) =>
    withinRepository({ schema_version: 1, session: { cwd, repo: root === null ? null : { root, remote: null, branch: null } } } as any).session!.cwd;
  assert.equal(ran("/tmp/claude-1000/-home-ann-src-web/s1/scratchpad", "~/src/web"), null);
  assert.equal(ran("/srv/web-old", "/srv/web"), null);
  assert.equal(ran("C:\\scratch", null), null);
  assert.equal(ran("/srv/web", "/srv/web"), "/srv/web");
  assert.equal(ran("/srv/web/sub", "/srv/web"), "/srv/web/sub");
  assert.equal(ran("~/src/other", "~/src/web"), "~/src/other");
  assert.equal(ran("~", null), "~");
  assert.equal(ran(null, null), null);

  const lines = (...paths: string[]) => paths.map((path) => ({ path, model: null, hashes: ["0102030405060708"] }));
  const sent = { schema_version: 1, session: { repo: { root: "~/src/web", remote: null, branch: null } }, lines: lines("src/a.ts", "~/src/web-wt/src/a.ts", "/tmp/wt/src/a.ts", "../wt/a.ts", "D:\\wt\\a.ts", "\\\\host\\a.ts") } as any;
  assert.deepEqual(withinRepository(sent).lines, lines("src/a.ts", "~/src/web-wt/src/a.ts"));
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

test("sessions stored before are made what they would be stored as now, after the server has started", async (t) => {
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
      // Where an agent's scratch work ran: it names the user and the repository's folder.
      cwd: "/tmp/claude-1000/-home-ann-src-web/s1/scratchpad",
      counts: { prompts: 2, files_read: 2, files_changed: 3, lines_added: 2894, lines_removed: 2 },
      files: [
        { path: "src/a.ts", reads: 1, writes: 1, lines_added: 10, lines_removed: 2 },
        { path: "/tmp/attr.kggm/github.diff", writes: 1, lines_added: 2844, created: true },
        { path: scratch, reads: 1, writes: 1, lines_added: 40 },
        { path: "src/../../secret.txt", writes: 1 },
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
    // A worktree's copy, as an older collector named it: a pull request's file is matched by it. One outside
    // the home directory is a path of the machine's that says what the home directory's never does.
    lines: [
      { path: "src/a.ts", model: null, hashes: ["0102030405060708"] },
      { path: "~/src/web-wt/src/a.ts", model: null, hashes: ["0807060504030201", "0807060504030202"] },
      { path: "/tmp/claude-1000/-home-ann-src-web/wt/src/a.ts", model: null, hashes: ["0a0b0c0d0e0f0001", "0a0b0c0d0e0f0002"] },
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
  // A relative path of a session in no repository is of wherever it ran.
  const loose = { session: { cwd: "~/Downloads/x", counts: { files_changed: 2, lines_added: 4 }, files: [{ path: "~/Downloads/x/a.txt", writes: 1, lines_added: 3 }, { path: "hello.py", writes: 1, lines_added: 1 }] } };
  const home = { session: { repo: { root: "~", remote: null, branch: null }, cwd: "~/projects", counts: { files_changed: 1, lines_added: 4 }, files: [{ path: "projects/a.md", writes: 1, lines_added: 4 }] } };
  await old.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, repo, repo_root, cwd,
                           files_changed, lines_added, lines_removed, rw_files_measured, rw_files_rewritten, rw_lines_added, rw_lines_surviving,
                           checkpoints, payload) VALUES
       ('default', 'm1', 'claude-code', 'outside', 'ann@example.com', 'metadata', 'github.com/acme/web', '~/src/web', '/tmp/claude-1000/-home-ann-src-web/s1/scratchpad',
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
  // A cloud sandbox whose home directory is the checkout: the collector sends its root as `~`, and it is a repository.
  const sandbox = {
    session: { runtime: { kind: "cloud" }, repo: { root: "~", remote: "github.com/acme/web", branch: "work" }, cwd: "~", counts: { files_changed: 1, lines_added: 1 }, files: [{ path: "src/c.ts", writes: 1, lines_added: 1 }] },
  };
  await old.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, runtime, repo, repo_root, cwd, files_changed, lines_added, payload)
     VALUES ('default', 'cloud', 'claude-code', 'sandbox', 'ann@example.com', 'metadata', 'cloud', 'github.com/acme/web', '~', '~', 1, 1, $1::jsonb)`,
    [JSON.stringify(sandbox)],
  );
  await old.close();
  const now = await openDb(url);
  t.after(() => now.close());
  const json = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);

  // Not by the upgrade itself, which would open every payload at once: only what needs no payload opened.
  const upgraded = await now.query<any>(`SELECT session_id, repo, repo_root, files_changed, paths_checked, payload FROM sessions ORDER BY session_id`);
  assert.deepEqual(
    upgraded.map((r) => [r.session_id, r.repo, r.repo_root, r.files_changed, r.paths_checked, json(r.payload).session.files.length]),
    [
      ["clean", "github.com/acme/web", "~/src/web", 1, null, 1],
      ["home", null, null, 1, null, 1],
      ["loose", null, null, 1, null, 2],
      ["outside", "github.com/acme/web", "~/src/web", 3, null, 4],
      ["sandbox", "github.com/acme/web", "~", 1, null, 1],
    ],
  );
  // Until it is made so, what is read of one leaves out what will be taken out.
  const app = createApp(now);
  const token = await tokenFor(now, { email: "boss@example.com", role: "admin" });
  const read = async (path: string) => (await (await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  const shown = (await read("/sessions/m1/claude-code/outside")).upload;
  assert.deepEqual(shown.session.files.map((f: any) => f.path), ["src/a.ts"]);
  assert.deepEqual(shown.session.tool_calls.map((c: any) => c.file_path ?? null), ["src/a.ts", null, null]);
  assert.deepEqual(shown.rewrite.files.map((f: any) => f.path), ["src/a.ts"]);
  assert.deepEqual((await read("/sessions/m1/claude-code/home")).upload.session.files, []);
  assert.deepEqual((await read("/files")).files.map((f: any) => f.path), ["src/a.ts", "src/b.ts", "src/c.ts"]);

  // Some at a time; then none is left, and none is looked at again.
  assert.deepEqual(await keepWithinRepository(now, 1), { read: 5, failed: 0 });
  assert.deepEqual(await keepWithinRepository(now), { read: 0, failed: 0 });
  const rows = await now.query<any>(
    `SELECT session_id, repo, repo_root, cwd, files_changed, lines_added, lines_removed, rw_files_measured, rw_files_rewritten,
            rw_lines_added, rw_lines_surviving, checkpoints, hashed_lines, payload
     FROM sessions ORDER BY session_id`,
  );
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
  assert.deepEqual([o.payload.lines, o.hashed_lines], [outside.lines.slice(0, 2), 3]);
  assert.deepEqual([o.cwd, o.payload.session.cwd], [null, null]);

  // Nothing outside: as it was, but for its checkpoint, measured as a collector before 0.14 did, on every file.
  const c = by.clean;
  const { checkpoints: _, ...cleanNow } = clean;
  assert.deepEqual(c.payload, cleanNow);
  assert.deepEqual([c.files_changed, c.rw_files_measured, Object.keys(c.checkpoints), c.cwd], [1, 1, [], "~/src/web"]);

  // In no repository: filed under none, with no file of one.
  const l = by.loose;
  assert.deepEqual([l.repo, l.repo_root, l.files_changed, Number(l.lines_added)], [null, null, 0, 0]);
  assert.deepEqual(l.payload.session.files, []);
  // A home directory kept in git is none either.
  // A cloud sandbox's is its checkout: as it was.
  const sb = by.sandbox;
  assert.deepEqual([sb.repo, sb.repo_root, sb.files_changed, sb.payload], ["github.com/acme/web", "~", 1, sandbox]);
  const h = by.home;
  assert.deepEqual([h.repo, h.repo_root, h.files_changed, Number(h.lines_added)], [null, null, 0, 0]);
  assert.equal(h.payload.session.repo, null);
  assert.deepEqual(h.payload.session.files, []);
  // What is read of them is as before.
  assert.deepEqual((await read("/sessions/m1/claude-code/outside")).upload, o.payload);

  // One an older server stores meanwhile is looked at the next time; one this server stores is so already.
  await now.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, files_changed, payload)
     VALUES ('default', 'm1', 'claude-code', 'later', 'ann@example.com', 'metadata', 1, $1::jsonb)`,
    [JSON.stringify({ session: { counts: { files_changed: 1 }, files: [{ path: "../client/a.ts", writes: 1 }] } })],
  );
  // And what it keeps of a checkpoint as a collector before 0.14 measured it, beside one this server kept.
  const onBasis = { added: 5, surviving: 5, measured_at: "2026-11-11T10:30:00Z", age_seconds: 86_400, ended_at: checkpoint.ended_at, basis: 2 };
  const repo = { root: "~/src/web", remote: "github.com/acme/web", branch: "main" };
  await now.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, checkpoints, payload) VALUES
       ('default', 'm1', 'claude-code', 'both', 'ann@example.com', 'metadata', $1::jsonb, $2::jsonb),
       ('default', 'm1', 'claude-code', 'beside', 'ann@example.com', 'metadata', $1::jsonb, $3::jsonb)`,
    [
      JSON.stringify({ "1d": onBasis, "7d": checkpoint }),
      JSON.stringify({ session: { repo }, checkpoints: [{ checkpoint: "1d", ...onBasis }, { checkpoint: "7d", ...checkpoint }] }),
      // the payload as this server left it, and the old checkpoint beside it alone
      JSON.stringify({ session: { repo }, checkpoints: [{ checkpoint: "1d", ...onBasis }] }),
    ],
  );
  assert.deepEqual(await keepWithinRepository(now), { read: 3, failed: 0 });
  const [later] = await now.query<any>(`SELECT files_changed, payload FROM sessions WHERE session_id = 'later'`);
  assert.deepEqual([later.files_changed, json(later.payload).session.files], [0, []]);
  const kept = await now.query<any>(`SELECT session_id, checkpoints, payload FROM sessions WHERE session_id IN ('both', 'beside') ORDER BY session_id`);
  assert.deepEqual(
    kept.map((r) => [r.session_id, json(r.checkpoints), json(r.payload).checkpoints]),
    [
      ["beside", { "1d": onBasis }, [{ checkpoint: "1d", ...onBasis }]],
      ["both", { "1d": onBasis }, [{ checkpoint: "1d", ...onBasis }]],
    ],
  );
  const sent = {
    schema_version: 1,
    session: {
      schema_version: 1, source: "claude-code", machine_id: "m1", session_id: "uploaded", content: "metadata",
      started_at: "2026-11-10T10:00:00Z", repo: { root: "~/src/web", remote: "github.com/acme/web", branch: "main" },
      counts: { files_changed: 2 }, files: [{ path: "src/a.ts", writes: 1 }, { path: "/tmp/x.md", writes: 1 }],
    },
  };
  const put = await app.request("/api/v1/sessions/m1/claude-code/uploaded", {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(sent),
  });
  assert.equal(put.status, 200);
  const [uploaded] = await now.query<any>(`SELECT files_changed, paths_checked FROM sessions WHERE session_id = 'uploaded'`);
  assert.deepEqual([uploaded.files_changed, uploaded.paths_checked], [1, true]);
  assert.deepEqual(await keepWithinRepository(now), { read: 0, failed: 0 });
});

test("what a server from before this writes beside it is looked at again, and filed as this one files it", async (t) => {
  const db = await testDb();
  t.after(() => db.close());
  const app = createApp(db);
  const token = await tokenFor(db, { email: "ann@example.com", role: "member" });
  const upload = (id: string, more: object = {}) => ({
    schema_version: 1,
    session: {
      schema_version: 1, source: "claude-code", machine_id: "m1", session_id: id, content: "metadata", collector_version: "0.14.0",
      started_at: "2026-11-10T10:00:00Z", repo: { root: "~/src/web", remote: "github.com/acme/web", branch: "main" },
      counts: { files_changed: 1 }, files: [{ path: "src/a.ts", writes: 1 }], ...more,
    },
  });
  const put = async (body: object) => {
    const s = (body as any).session;
    const response = await app.request(`/api/v1/sessions/${s.machine_id}/${s.source}/${s.session_id}`, {
      method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
  };
  const row = async (id: string) =>
    (await db.query<any>(`SELECT repo, cwd, cost_usd, paths_checked FROM sessions WHERE session_id = $1`, [id]))[0];

  // Stored by this server, first and again: so already.
  await put(upload("s1"));
  assert.equal((await row("s1")).paths_checked, true);
  await put(upload("s1", { files: [{ path: "src/b.ts", writes: 1 }, { path: "/tmp/x.md", writes: 1 }] }));
  assert.equal((await row("s1")).paths_checked, true);
  // An older server stores it again, as it was sent: to be looked at again.
  await db.query(`UPDATE sessions SET payload = $1::jsonb WHERE session_id = 's1'`, [JSON.stringify(upload("s1", { files: [{ path: "/tmp/x.md", writes: 1 }] }))]);
  assert.equal((await row("s1")).paths_checked, null);
  assert.deepEqual(await keepWithinRepository(db), { read: 1, failed: 0 });
  assert.equal((await row("s1")).paths_checked, true);
  // What else changes of the row leaves it as it was.
  await db.query(`UPDATE sessions SET title = 'later' WHERE session_id = 's1'`);
  assert.equal((await row("s1")).paths_checked, true);

  // An older server filed a session in no repository under where it ran, and a partial estimate that priced nothing as $0.00.
  await db.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, repo, repo_root, cwd, cost_usd, cost_source, payload)
     VALUES ('default', 'm1', 'claude-code', 'old', 'ann@example.com', 'metadata', '~/Downloads', NULL, '~/Downloads', 0, 'partial_estimate', $1::jsonb)`,
    [JSON.stringify({ session: { cwd: "~/Downloads", cost: { total_usd: 0, source: "partial_estimate" }, usage: [{ model: "x", requests: 2, estimated_cost_usd: 0 }] } })],
  );
  assert.deepEqual(await row("old"), { repo: null, cwd: "~/Downloads", cost_usd: null, paths_checked: null });
  // A partial estimate that priced something is what it was.
  await db.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, repo, cwd, cost_usd, cost_source, payload)
     VALUES ('default', 'm1', 'claude-code', 'priced', 'ann@example.com', 'metadata', 'github.com/acme/web', '~/src/web', 0, 'partial_estimate', $1::jsonb)`,
    [JSON.stringify({ session: { cost: { total_usd: 0, source: "partial_estimate" }, usage: [{ model: "y", requests: 1, estimated_cost_usd: 0.5 }] } })],
  );
  assert.deepEqual(await row("priced"), { repo: "github.com/acme/web", cwd: "~/src/web", cost_usd: 0, paths_checked: null });
});

test("an export of a session not looked at yet keeps the checkpoints it would keep, as text or as an object", () => {
  const checkpoint = { added: 2854, surviving: 8, measured_at: "2026-11-17T10:30:00Z", age_seconds: 7 * 86_400, ended_at: "2026-11-10T10:30:00Z" };
  const onBasis = { added: 5, surviving: 5, measured_at: "2026-11-11T10:30:00Z", age_seconds: 86_400, ended_at: checkpoint.ended_at, basis: 2 };
  const repo = { root: "~/src/web", remote: "github.com/acme/web", branch: "main" };
  const column = { "1d": onBasis, "7d": checkpoint };
  // The payload as this server left it, and the old checkpoint beside it alone; and one that has both.
  const beside = { session: { repo }, checkpoints: [{ checkpoint: "1d", ...onBasis }] };
  const both = { session: { repo }, checkpoints: [{ checkpoint: "1d", ...onBasis }, { checkpoint: "7d", ...checkpoint }] };
  const json = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);
  for (const asText of [true, false]) {
    const row = (payload: object) => ({
      session_id: "s", paths_checked: null,
      checkpoints: asText ? JSON.stringify(column) : column,
      payload: asText ? JSON.stringify(payload) : payload,
    });
    const b = checkedRow(row(beside));
    assert.deepEqual([typeof b.checkpoints, json(b.checkpoints), json(b.payload)], [asText ? "string" : "object", { "1d": onBasis }, beside], `beside ${asText}`);
    const o = checkedRow(row(both));
    assert.deepEqual([typeof o.checkpoints, json(o.checkpoints), json(o.payload).checkpoints], [asText ? "string" : "object", { "1d": onBasis }, beside.checkpoints], `both ${asText}`);
  }
});

test("a checkpoint a server from before kept without what it was measured on is kept where a collector from 0.14.0 measured it", async (t) => {
  const db = await testDb();
  t.after(() => db.close());
  const app = createApp(db);
  const token = await tokenFor(db, { email: "ann@example.com", role: "member" });
  const json = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);
  const repo = { root: "~/src/web", remote: "github.com/acme/web", branch: "main" };
  // As a server from before kept it: in the column and the payload, with no `basis`.
  const checkpoint = { added: 12, surviving: 9, measured_at: "2026-11-11T10:30:00Z", age_seconds: 86_400, ended_at: "2026-11-10T10:30:00Z" };
  const session = (id: string, version: string, more: object = {}) => ({
    schema_version: 1, source: "claude-code", machine_id: "m1", session_id: id, content: "metadata", collector_version: version,
    started_at: "2026-11-10T10:00:00Z", ended_at: "2026-11-10T10:30:00Z", repo, files: [{ path: "src/a.ts", writes: 1 }], ...more,
  });
  const rows: [string, string, object][] = [
    ["new", "0.14.0", {}],
    ["new-outside", "0.14.0", { files: [{ path: "src/a.ts", writes: 1 }, { path: "/tmp/x.md", writes: 1 }] }],
    ["old", "0.13.1", {}],
  ];
  for (const [id, version, more] of rows) {
    await db.query(
      `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, collector_version, checkpoints, payload)
       VALUES ('default', 'm1', 'claude-code', $1, 'ann@example.com', 'metadata', $2, $3::jsonb, $4::jsonb)`,
      [id, version, JSON.stringify({ "1d": checkpoint }), JSON.stringify({ schema_version: 1, session: session(id, version, more), checkpoints: [{ checkpoint: "1d", ...checkpoint }] })],
    );
  }
  // What is read of them before the pass.
  const shown = async (id: string) =>
    (await (await app.request(`/api/v1/sessions/m1/claude-code/${id}`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  assert.deepEqual((await shown("new")).upload.checkpoints, [{ checkpoint: "1d", ...checkpoint }]);
  assert.equal((await shown("old")).upload.checkpoints, undefined);

  assert.deepEqual(await keepWithinRepository(db), { read: 3, failed: 0 });
  const kept = await db.query<any>(`SELECT session_id, checkpoints, payload FROM sessions ORDER BY session_id`);
  assert.deepEqual(
    kept.map((r) => [r.session_id, json(r.checkpoints), json(r.payload).checkpoints]),
    [
      ["new", { "1d": checkpoint }, [{ checkpoint: "1d", ...checkpoint }]],
      ["new-outside", { "1d": checkpoint }, [{ checkpoint: "1d", ...checkpoint }]],
      ["old", {}, undefined],
    ],
  );

  // Uploaded again by a collector that sends none: the one kept stays, as of `CHECKPOINT_BASIS`.
  const put = await app.request("/api/v1/sessions/m1/claude-code/new", {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ schema_version: 1, session: session("new", "0.14.0") }),
  });
  assert.equal(put.status, 200);
  const [again] = await db.query<any>(`SELECT checkpoints FROM sessions WHERE session_id = 'new'`);
  assert.deepEqual(json(again.checkpoints), { "1d": { ...checkpoint, measured_at: "2026-11-11T10:30:00.000Z", ended_at: "2026-11-10T10:30:00.000Z", basis: 2 } });
});

test("where review runs' findings point: places in the repository's files only, a session in none keeps none", () => {
  const at = (path: string, line = 3) => ({ path, line });
  const sent = (root: string | null) =>
    ({
      schema_version: 1,
      session: {
        repo: root === null ? null : { root, remote: "github.com/acme/web", branch: null },
        reviews: [
          { id: "r1", findings: 9, locations: [at("src/a.ts"), at("/tmp/x.ts"), at("~/notes.md"), at("..\\client\\x.ts"), at("src/../../x.ts"), at("file:///etc/x"), at("\\\\server\\x"), at("src/b.ts", 0), at("x".repeat(1001))] },
          { id: "r2", findings: 2 },
        ],
      },
    }) as any;
  const kept = withinRepository(sent("~/src/web")).session!.reviews!;
  assert.deepEqual(kept.map((r: any) => r.locations), [[at("src/a.ts")], undefined]);
  assert.deepEqual(withinRepository(sent(null)).session!.reviews![0]!.locations, []);
  // all in the repository: the run as it was sent
  const clean = sent("~/src/web");
  clean.session.reviews[0].locations = [at("src/a.ts")];
  assert.equal(withinRepository(clean).session!.reviews![0], clean.session.reviews[0]);
});
