import assert from "node:assert/strict";
import { test } from "node:test";
import type { Inventory, InventoryInstall, InventoryMachine, VersionTimeline } from "@sessionly/schema";
import * as v from "../src/versions.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");

const on = (agent: string, version: string | null, status: InventoryInstall["status"], behind_by: number | null = 0): InventoryInstall => ({
  agent,
  version,
  status,
  behind_by,
  first_seen: "2026-11-01T10:00:00.000Z",
  last_seen: "2026-12-01T10:00:00.000Z",
  sessions: 3,
  previous_version: null,
  upgraded_at: null,
});

const machine = (owner_email: string, machine_id: string, agents: InventoryInstall[], name: string | null = null): InventoryMachine => ({
  owner_email,
  machine_id,
  name,
  runtime: machine_id === "cloud" ? "cloud" : null,
  last_active: "2026-12-01T10:00:00.000Z",
  agents,
});

const version = (name: string, sessions: number) => ({
  version: name,
  sessions,
  people: 1,
  machines: 1,
  first_seen: "2026-11-01T10:00:00.000Z",
  last_seen: "2026-12-01T10:00:00.000Z",
});

const INVENTORY: Inventory = {
  generated_at: "2026-12-04T12:00:00.000Z",
  grace_days: 7,
  inactive_days: 30,
  pending_sessions: 0,
  agents: [
    { agent: "cursor", newest: "3.27.22", newest_first_seen: "2026-11-01T10:00:00.000Z", newest_seen_by: 1, versions: [version("3.27.22", 2)], unversioned_sessions: 1 },
    { agent: "claude-code", newest: "2.1.302", newest_first_seen: "2026-11-20T10:00:00.000Z", newest_seen_by: 1, versions: [version("2.1.302", 5), version("2.1.298", 4)], unversioned_sessions: 0 },
    { agent: "grok", newest: null, newest_first_seen: null, newest_seen_by: 0, versions: [], unversioned_sessions: 3 },
  ],
  machines: [
    machine("ann@acme.dev", "0123456789abcdef", [on("claude-code", "2.1.298", "behind", 1), on("grok", null, "unrecorded", null)]),
    machine("ann@acme.dev", "cloud", [on("claude-code", "2.1.302", "cloud", null)]),
    machine("bo@acme.dev", "fedcba9876543210", [on("claude-code", "2.1.302", "current"), on("cursor", "3.27.22", "current")]),
  ],
  events: [],
};

test("the periods offered are a week, 30 days by default, 90 days and all time, and the shorter two are told by the day", () => {
  assert.deepEqual(v.PERIODS, ["7", "30", "90", "all"]);
  assert.equal(v.DEFAULT_PERIOD, "30");
  assert.deepEqual(v.PERIODS.map(v.byDay), [true, true, false, false]);
  assert.equal(v.periodSince("7", NOW), "2026-11-27T12:00:00.000Z");
});

test("a period asks for sessions since so many days back, the same within an hour", () => {
  assert.equal(v.periodSince("all", NOW), undefined);
  assert.equal(v.periodSince("30", NOW), "2026-11-04T12:00:00.000Z");
  assert.equal(v.periodSince("90", NOW + 59 * 60_000), "2026-09-05T12:00:00.000Z");
});

test("a machine is named by its token's name, else by the start of its id, and cloud sessions as the cloud", () => {
  assert.equal(v.shortMachine(INVENTORY.machines[0]!), "01234567");
  assert.equal(v.shortMachine(INVENTORY.machines[1]!), "Cloud");
  assert.equal(v.shortMachine({ machine_id: "abc", runtime: null, name: null }), "abc");
  assert.equal(v.shortMachine({ machine_id: "bacc60ec12", runtime: null, name: "Monstrosity" }), "Monstrosity");
});

test("a version change is said of the machine named as the table names it", () => {
  const machines = [machine("ann@acme.dev", "bacc60ec12", [], "Monstrosity"), machine("ann@acme.dev", "cloud", [])];
  assert.equal(v.changeMachine({ owner_email: "ann@acme.dev", machine_id: "bacc60ec12" }, machines), "Monstrosity");
  // one no longer listed: the start of its id
  assert.equal(v.changeMachine({ owner_email: "bo@acme.dev", machine_id: "fedcba9876" }, machines), "fedcba98");
});

test("two machines that would be named the same have the start of their ids too", () => {
  const machines = [
    machine("ann@acme.dev", "bacc60ec12", [], "laptop"),
    machine("bo@acme.dev", "fedcba9876", [], "laptop"),
    machine("bo@acme.dev", "0011223344", [], "desk"),
    machine("ann@acme.dev", "cloud", []),
    machine("bo@acme.dev", "cloud", []),
  ];
  assert.equal(v.shortMachine(machines[0]!, machines), "laptop (bacc60ec)");
  assert.equal(v.shortMachine(machines[1]!, machines), "laptop (fedcba98)");
  assert.equal(v.shortMachine(machines[2]!, machines), "desk");
  // each person's cloud sessions are one row of their own, named as the cloud
  assert.equal(v.shortMachine(machines[3]!, machines), "Cloud");
  assert.equal(v.changeMachine({ owner_email: "bo@acme.dev", machine_id: "fedcba9876" }, machines), "laptop (fedcba98)");
  // the same machine listed for two people is one name
  const shared = [machine("ann@acme.dev", "bacc60ec12", [], "laptop"), machine("bo@acme.dev", "bacc60ec12", [], "laptop")];
  assert.equal(v.shortMachine(shared[0]!, shared), "laptop");
});

test("how long ago is said in days", () => {
  assert.equal(v.relative("2026-12-04T11:00:00Z", NOW), "today");
  assert.equal(v.relative("2026-12-03T11:00:00Z", NOW), "yesterday");
  assert.equal(v.relative("2026-12-01T12:00:00Z", NOW), "3 days ago");
  // a clock ahead of this one
  assert.equal(v.relative("2026-12-09T12:00:00Z", NOW), "today");
  assert.equal(v.relative("never", NOW), "–");
});

test("a standing is said in words, and never as a number alone", () => {
  assert.equal(v.statusText({ status: "behind", behind_by: 1 }), "behind by 1");
  assert.equal(v.statusText({ status: "behind", behind_by: 3 }), "behind by 3");
  assert.equal(v.statusText({ status: "behind", behind_by: null }), "behind");
  assert.deepEqual(
    (["current", "inactive", "unknown_order", "unrecorded", "cloud"] as const).map((status) => v.statusText({ status, behind_by: null })),
    ["current", "inactive", "not comparable", "not recorded", "cloud"],
  );
  assert.match(v.statusWhy({ status: "behind", behind_by: 1 }, INVENTORY), /^A newer version has been seen here for 7 days/);
  assert.match(v.statusWhy({ status: "behind", behind_by: 2 }, INVENTORY), /^Newer versions have/);
  assert.match(v.statusWhy({ status: "inactive", behind_by: null }, INVENTORY), /30 days/);
});

test("the figures at the top count people once and no cloud as a machine", () => {
  assert.deepEqual(v.headline(INVENTORY), { agents: 3, people: 2, machines: 2, behind: 1, unrecorded: 4 });
});

test("the table has a column for each agent, the most used first, and a cell where one is missing", () => {
  assert.deepEqual(v.agentColumns(INVENTORY), ["claude-code", "cursor", "grok"]);
  assert.equal(v.installOf(INVENTORY.machines[0]!, "cursor"), null);
  assert.equal(v.installOf(INVENTORY.machines[2]!, "cursor")!.version, "3.27.22");
  // the server's order is kept: those behind first
  assert.deepEqual(v.machinesOn(INVENTORY.machines, null).map((m) => m.machine_id), ["0123456789abcdef", "cloud", "fedcba9876543210"]);
  assert.deepEqual(
    v.machinesOn(INVENTORY.machines, { agent: "claude-code", version: "2.1.302" }).map((m) => m.owner_email),
    ["ann@acme.dev", "bo@acme.dev"],
  );
  assert.deepEqual(v.machinesOn(INVENTORY.machines, { agent: "cursor", version: "2.1.302" }), []);
});

test("a timeline keeps a column for a week with nothing, and its layers in the versions' order", () => {
  const weekly: VersionTimeline = {
    bucket: "week",
    buckets: [
      { start: "2026-11-02", versions: [{ agent: "claude-code", version: "2.1.298", sessions: 4, people: 2 }, { agent: "cursor", version: "3.27.22", sessions: 9, people: 9 }] },
      { start: "2026-11-16", versions: [
        { agent: "claude-code", version: "2.1.302", sessions: 5, people: 1 },
        { agent: "claude-code", version: "2.1.298", sessions: 1, people: 1 },
        { agent: "claude-code", version: null, sessions: 2, people: 1 },
      ] },
    ],
  };
  const people = v.timelineColumns(weekly, "claude-code", ["2.1.302", "2.1.298"], "people");
  assert.deepEqual(people.layers.map((l) => [l.name, l.kind]), [["2.1.302", "version"], ["2.1.298", "version"], ["not recorded", "unrecorded"]]);
  assert.deepEqual(people.columns, [
    { start: "2026-11-02", values: [0, 2, 0], total: 2 },
    { start: "2026-11-09", values: [0, 0, 0], total: 0 },
    { start: "2026-11-16", values: [1, 1, 1], total: 3 },
  ]);
  assert.deepEqual(v.timelineColumns(weekly, "claude-code", ["2.1.302", "2.1.298"], "sessions").columns.map((c) => c.total), [4, 0, 8]);
  // an agent with nothing has no chart, not an empty one
  assert.deepEqual(v.timelineColumns(weekly, "grok", [], "people"), { layers: [], columns: [], left: 0 });
});

test("a timeline by day steps a day, and versions past the newest few are one layer", () => {
  const ladder = ["1.6", "1.5", "1.4", "1.3", "1.2", "1.1"];
  const daily: VersionTimeline = {
    bucket: "day",
    buckets: [
      { start: "2026-11-30", versions: ladder.map((version) => ({ agent: "codex", version, sessions: 1, people: 1 })) },
      { start: "2026-12-02", versions: [{ agent: "codex", version: "latest", sessions: 2, people: 1 }] },
    ],
  };
  // of people, the rest left out and not added up: one who ran 1.2 and 1.1 in a day would be two in a layer of both
  const people = v.timelineColumns(daily, "codex", ladder, "people");
  assert.deepEqual(people.layers.map((l) => l.name), ["1.6", "1.5", "1.4", "1.3"]);
  assert.deepEqual([people.left, people.columns.map((c) => c.total)], [3, [4, 0, 0]]);
  // and with room for them, every one apart
  assert.deepEqual(v.timelineColumns(daily, "codex", ladder, "people", Infinity).layers.map((l) => l.name), [...ladder, "latest"]);
  const { layers, columns } = v.timelineColumns(daily, "codex", ladder, "sessions");
  assert.deepEqual(layers.map((l) => l.name), ["1.6", "1.5", "1.4", "1.3", "other versions"]);
  assert.deepEqual(columns.map((c) => [c.start, c.values]), [
    ["2026-11-30", [1, 1, 1, 1, 2]],
    ["2026-12-01", [0, 0, 0, 0, 0]],
    // one that cannot be put in order is among the others: it is not one of the newest
    ["2026-12-02", [0, 0, 0, 0, 2]],
  ]);
});

test("an axis of counts has whole steps", () => {
  assert.deepEqual(v.countTicks(0), [0, 1]);
  assert.deepEqual(v.countTicks(1), [0, 1]);
  assert.deepEqual(v.countTicks(2), [0, 1, 2]);
  assert.deepEqual(v.countTicks(3), [0, 1, 2, 3]);
  assert.deepEqual(v.countTicks(7), [0, 2, 4, 6, 8]);
  assert.deepEqual(v.countTicks(10), [0, 5, 10]);
  assert.deepEqual(v.countTicks(43), [0, 20, 40, 60]);
  assert.deepEqual(v.countTicks(180), [0, 50, 100, 150, 200]);
  for (let max = 1; max < 300; max += 1) {
    const ticks = v.countTicks(max);
    assert.ok(ticks.every(Number.isInteger) && ticks.at(-1)! >= max && ticks.length <= 6, `${max}: ${ticks}`);
  }
});
