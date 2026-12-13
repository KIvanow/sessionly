import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Upload } from "@sessionly/schema";
import { createApp } from "../src/app.ts";
import { migrationAt, openDb, readAgentVersions, readSessionContext, type Db } from "../src/db.ts";
import { testDb, testDbUrl, tokenFor } from "./helpers.ts";

let db: Db;
let app: ReturnType<typeof createApp>;
let ann = "";

before(async () => {
  db = await testDb();
  app = createApp(db);
  ann = await tokenFor(db, { email: "ann@example.com", role: "member" });
});
after(() => db.close());

function upload(source: string, id: string, version?: string | null): Upload {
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
      ...(version === undefined ? {} : { agent_version: version }),
    },
  } as Upload;
}

async function put(body: Upload): Promise<number> {
  const s = body.session!;
  const response = await app.request(`/api/v1/sessions/${s.machine_id}/${s.source}/${s.session_id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${ann}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.status;
}

const versions = (of: Db, where = "") =>
  of
    .query<{ session_id: string; agent_version: string | null }>(`SELECT session_id, agent_version FROM sessions ${where} ORDER BY session_id`)
    .then((rows) => Object.fromEntries(rows.map((row) => [row.session_id, row.agent_version])));

test("a session's agent version is kept beside its payload as it is stored", async () => {
  assert.equal(await put(upload("claude-code", "c1", "2.1.302")), 200);
  assert.equal(await put(upload("grok", "g-none")), 200);
  assert.equal(await put(upload("cursor", "u-null", null)), 200);
  assert.deepEqual(await versions(db, `WHERE machine_id = 'm1'`), { c1: "2.1.302", "g-none": "", "u-null": "" });
  // sent again with another: the session has one version, the one it was last sent with
  assert.equal(await put(upload("claude-code", "c1", "2.1.310")), 200);
  assert.equal(await put(upload("grok", "g-none", "1.0.77")), 200);
  assert.deepEqual(await versions(db, `WHERE machine_id = 'm1'`), { c1: "2.1.310", "g-none": "1.0.77", "u-null": "" });
});

// What a payload holds as a version, whoever stored it, and what is kept of it.
const ODD: [id: string, sent: unknown, kept: string][] = [
  ["blanks", "  0.169.0 ", "0.169.0"],
  ["line-end", "2.1.302\r\n", "2.1.302"],
  ["tabs", "\t\n 1.0.77\t", "1.0.77"],
  ["only-blanks", " \t\n", ""],
  // a letter at either end is the version's own, whatever the database takes for a blank
  ["v-first", "v1.4.0", "v1.4.0"],
  ["v-last", " 0.0.0-dev\n", "0.0.0-dev"],
  ["only-v", "v", "v"],
  ["letters", "tnrfvx0b", "tnrfvx0b"],
  ["other-blanks", "\u000b\f1.0\f\u000b", "1.0"],
  ["cut-at-blanks", "1.2.3" + " ".repeat(70) + "x", "1.2.3"],
  ["blank-within", "0.2.5 (abc1234)", "0.2.5 (abc1234)"],
  ["empty", "", ""],
  ["long", "9".repeat(200), "9".repeat(64)],
  ["number", 3, ""],
  ["object", { major: 3 }, ""],
  ["list", ["1.0.77"], ""],
  ["null", null, ""],
];

test("what is kept of a version is trimmed and short, and nothing where it is not text", async () => {
  for (const [id, sent] of ODD) {
    await db.query(
      `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload)
       VALUES ('default', 'm2', 'codex', $1, 'ann@example.com', 'metadata', $2::jsonb)`,
      [id, JSON.stringify({ session: { agent_version: sent } })],
    );
  }
  await db.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload) VALUES
       ('default', 'm2', 'codex', 'no-session', 'ann@example.com', 'metadata', '{}'),
       ('default', 'm2', 'codex', 'odd-session', 'ann@example.com', 'metadata', '{"session":"none"}')`,
  );
  const kept = { ...Object.fromEntries(ODD.map(([id, , kept]) => [id, kept])), "no-session": "", "odd-session": "" };
  assert.deepEqual(await versions(db, `WHERE machine_id = 'm2'`), kept);
  // A change to anything but the payload leaves it as it is; a change to the payload is followed.
  await db.query(`UPDATE sessions SET agent_version = 'set by hand', title = 't' WHERE machine_id = 'm2' AND session_id = 'empty'`);
  assert.equal((await versions(db, `WHERE machine_id = 'm2'`)).empty, "set by hand");
  await db.query(`UPDATE sessions SET payload = '{"session":{"agent_version":"1.19.6"}}' WHERE machine_id = 'm2' AND session_id = 'empty'`);
  assert.equal((await versions(db, `WHERE machine_id = 'm2'`)).empty, "1.19.6");
  await db.query(`UPDATE sessions SET payload = '{"session":{"agent_version":""}}' WHERE machine_id = 'm2' AND session_id = 'empty'`);

  // Read later from the payload, it is the same as kept when stored.
  await db.query(`UPDATE sessions SET agent_version = NULL WHERE machine_id = 'm2'`);
  assert.deepEqual(await readAgentVersions(db, 2), { read: ODD.length + 2, failed: 0 });
  assert.deepEqual(await versions(db, `WHERE machine_id = 'm2'`), kept);
  assert.deepEqual(await readAgentVersions(db), { read: 0, failed: 0 });
});

test("sessions from before the version was kept beside the payload have it after the upgrade", async (t) => {
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-versions-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const insert = (id: string, payload: unknown): [string, unknown[]] => [
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload)
     VALUES ('old-versions', 'm1', 'claude-code', $1, 'ann@example.com', 'metadata', $2::jsonb)`,
    [id, JSON.stringify(payload)],
  ];
  const old = await openDb(url, { migrations: migrationAt("ALTER TABLE sessions ADD COLUMN agent_version") });
  try {
    await old.query(`INSERT INTO orgs (id, name) VALUES ('old-versions', 'Old')`);
    await old.query(...insert("s1", { session: { agent_version: "2.1.302" } }));
    await old.query(...insert("s2", { session: {} }));
    await old.query(...insert("s3", { session: {
      agent_version: "0.169.0", starting_context: { input_tokens: 123 },
      tool_calls: [{ tool: "mcp__test__move", status: "failed" }],
    } }));
  } finally {
    await old.close();
  }

  const upgraded = await openDb(url);
  // closed before its folder goes: what `after` is told runs in the order it was told
  try {
    const mine = `WHERE org_id = 'old-versions'`;
    // not read by the upgrade itself, which would open every payload at once, but once the server is up
    assert.deepEqual(await versions(upgraded, mine), { s1: null, s2: null, s3: null });
    // a server from before this, still running beside the new one, names no such column: the database keeps it
    await upgraded.query(...insert("s4", { session: { agent_version: "3.27.22" } }));
    await upgraded.query(`UPDATE sessions SET payload = '{"session":{"agent_version":"2.1.310"}}' ${mine} AND session_id = 's1'`);
    assert.deepEqual(await versions(upgraded, mine), { s1: "2.1.310", s2: null, s3: null, s4: "3.27.22" });
    assert.deepEqual(await readSessionContext(upgraded, 1), { read: 2, failed: 0 });
    assert.deepEqual(await readSessionContext(upgraded), { read: 0, failed: 0 });
    assert.deepEqual(await upgraded.query(
      `SELECT starting_context, mcp #>> '{test,tools,move,failed}' AS failed FROM sessions ${mine} AND session_id = 's3'`,
    ), [{ starting_context: 123, failed: "1" }]);
    assert.deepEqual(await readAgentVersions(upgraded, 1), { read: 2, failed: 0 });
    assert.deepEqual(await versions(upgraded, mine), { s1: "2.1.310", s2: "", s3: "0.169.0", s4: "3.27.22" });
    assert.deepEqual(await readAgentVersions(upgraded), { read: 0, failed: 0 });
  } finally {
    await upgraded.close();
  }
});
