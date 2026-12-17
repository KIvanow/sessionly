import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../src/app.ts";
import { migrationAt, openDb, readCostByDay, type Db } from "../src/db.ts";
import { testDb, testDbUrl, tokenFor } from "./helpers.ts";

let db: Db;

before(async () => {
  db = await testDb();
});
after(() => db.close());

const days = (of: Db, where = "") =>
  of
    .query<{ session_id: string; cost_by_day: unknown }>(`SELECT session_id, cost_by_day FROM sessions ${where} ORDER BY session_id`)
    .then((rows) => Object.fromEntries(rows.map((row) => [row.session_id, row.cost_by_day])));

// What a payload holds as its cost by day, whoever stored it, and what is kept of it.
const ODD: [id: string, sent: unknown, kept: unknown][] = [
  ["two", [{ day: "2026-11-20", usd: 1.5 }, { day: "2026-11-21", usd: 3 }], { "2026-11-20": 1.5, "2026-11-21": 3 }],
  ["twice", [{ day: "2026-11-20", usd: 1 }, { day: "2026-11-20", usd: 0.5 }], { "2026-11-20": 1.5 }],
  // A day nothing was spent on is none of its days.
  ["nothing-spent", [{ day: "2026-11-20", usd: 0 }], {}],
  ["nothing-spent-on-one", [{ day: "2026-11-20", usd: 2 }, { day: "2026-11-21", usd: 0 }], { "2026-11-20": 2 }],
  ["leap-day", [{ day: "2028-02-29", usd: 1 }], { "2028-02-29": 1 }],
  ["no-such-day", [{ day: "2026-02-31", usd: 1 }], {}],
  ["not-a-leap-year", [{ day: "2026-02-29", usd: 1 }], {}],
  ["thirty-days", [{ day: "2026-11-30", usd: 1 }, { day: "2026-11-31", usd: 1 }], {}],
  ["none", [], {}],
  ["not-a-list", { "2026-11-20": 1 }, {}],
  ["no-amount", [{ day: "2026-11-20" }], {}],
  ["amount-as-text", [{ day: "2026-11-20", usd: "1" }], {}],
  ["below-nothing", [{ day: "2026-11-20", usd: -1 }], {}],
  ["too-much", [{ day: "2026-11-20", usd: 1e300 }], {}],
  ["not-a-day", [{ day: "Nov 20", usd: 1 }], {}],
  ["no-such-month", [{ day: "2026-13-01", usd: 1 }], {}],
  // There was no year 0, and a date of it is none.
  ["year-nought", [{ day: "0000-01-01", usd: 1 }], {}],
  ["year-one", [{ day: "0001-01-01", usd: 1 }], { "0001-01-01": 1 }],
  ["one-of-them-wrong", [{ day: "2026-11-20", usd: 1 }, { day: 20, usd: 1 }], {}],
];

test("what a session spent on each day is kept beside its payload, and nothing where it is not days and amounts", async () => {
  for (const [id, sent] of ODD) {
    await db.query(
      `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload)
       VALUES ('default', 'm1', 'claude-code', $1, 'ann@example.com', 'metadata', $2::jsonb)`,
      [id, JSON.stringify({ session: { cost: { total_usd: 1, by_day: sent } } })],
    );
  }
  await db.query(
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload) VALUES
       ('default', 'm1', 'claude-code', 'no-cost', 'ann@example.com', 'metadata', '{"session":{}}'),
       ('default', 'm1', 'claude-code', 'no-session', 'ann@example.com', 'metadata', '{}')`,
  );
  const kept = { ...Object.fromEntries(ODD.map(([id, , kept]) => [id, kept])), "no-cost": {}, "no-session": {} };
  assert.deepEqual(await days(db, `WHERE machine_id = 'm1'`), kept);

  // Read later from the payload, it is the same as kept when stored.
  await db.query(`UPDATE sessions SET cost_by_day = NULL WHERE machine_id = 'm1'`);
  assert.deepEqual(await readCostByDay(db, 2), { read: ODD.length + 2, failed: 0 });
  assert.deepEqual(await days(db, `WHERE machine_id = 'm1'`), kept);
  assert.deepEqual(await readCostByDay(db), { read: 0, failed: 0 });
});

test("a summary's groups, the days they were spent on and its total are read as of one moment", async () => {
  const asked: (boolean | undefined)[] = [];
  const watched: Db = { ...db, asOrg: (org, fn, options) => (asked.push(options?.snapshot), db.asOrg(org, fn, options)) };
  const token = await tokenFor(db, { email: "boss@example.com", role: "admin" });
  const response = await createApp(watched).request("/api/v1/summary?by=day", { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.deepEqual(asked, [true]);
});

test("sessions from before what they spent on each day was kept are of the day they started until it is read", async (t) => {
  const fresh = await testDbUrl();
  const folder = fresh === "memory://" ? mkdtempSync(join(tmpdir(), "sessionly-days-")) : undefined;
  t.after(() => folder && rmSync(folder, { recursive: true, force: true }));
  const url = folder ? `file:${join(folder, "db")}` : fresh;
  const insert = (id: string, payload: unknown): [string, unknown[]] => [
    `INSERT INTO sessions (org_id, machine_id, source, session_id, owner_email, content, payload, started_at, cost_usd)
     VALUES ('default', 'm1', 'claude-code', $1, 'boss@example.com', 'metadata', $2::jsonb, '2026-11-20T22:00:00Z', 10)`,
    [id, JSON.stringify(payload)],
  ];
  const old = await openDb(url, { migrations: migrationAt("ALTER TABLE sessions ADD COLUMN cost_by_day") });
  try {
    await old.query(...insert("s1", { session: { cost: { total_usd: 10, by_day: [{ day: "2026-11-20", usd: 1 }, { day: "2026-11-21", usd: 4 }] } } }));
  } finally {
    await old.close();
  }

  const upgraded = await openDb(url);
  try {
    const token = await tokenFor(upgraded, { email: "boss@example.com", role: "admin" });
    const upgradedApp = createApp(upgraded);
    const byDay = async () => {
      const response = await upgradedApp.request("/api/v1/summary?by=day", { headers: { authorization: `Bearer ${token}` } });
      return ((await response.json()) as any).groups.map((g: any) => [g.key, g.cost_usd]);
    };
    // not read by the upgrade itself, which would open every payload at once, but once the server is up
    assert.deepEqual(await days(upgraded), { s1: null });
    assert.deepEqual(await byDay(), [["2026-11-20", 10]]);
    assert.deepEqual(await readCostByDay(upgraded), { read: 1, failed: 0 });
    assert.deepEqual(await byDay(), [["2026-11-20", 2], ["2026-11-21", 8]]);
    // a server from before this, still running beside the new one, names no such column: the database keeps it
    await upgraded.query(...insert("s2", { session: { cost: { total_usd: 10, by_day: [{ day: "2026-11-21", usd: 1 }] } } }));
    assert.deepEqual(await byDay(), [["2026-11-20", 2], ["2026-11-21", 18]]);
  } finally {
    await upgraded.close();
  }
});
