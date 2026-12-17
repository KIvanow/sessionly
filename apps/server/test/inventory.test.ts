// Which agents and versions people and machines run: what is newest, who is
// behind it, what changed, and who may see whose.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Inventory, InventoryInstall, Upload, VersionTimeline } from "@sessionly/schema";
import { createApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { createToken } from "../src/auth.ts";
import { newOrg, testDb, tokenFor } from "./helpers.ts";

let db: Db;
let app: ReturnType<typeof createApp>;
after(() => db.close());
before(async () => {
  db = await testDb();
  app = createApp(db, {});
});

const DAY = 86_400_000;
/** Now, to the second, as the tests began: every time in them is told from it, so that one asked for twice is the same. */
const NOW = Math.floor(Date.now() / 1000) * 1000;
/** The time `days` days ago, and `minutes` after that. */
const ago = (days: number, minutes = 0) => new Date(NOW - days * DAY + minutes * 60_000).toISOString();

interface Shape {
  machine?: string;
  /** Days ago it started. */
  days?: number;
  minutes?: number;
  cloud?: boolean;
  /** Says no start, as some agents' sessions do. */
  noStart?: boolean;
}

function upload(source: string, id: string, version: string | null | undefined, shape: Shape = {}): Upload {
  const started = ago(shape.days ?? 1, shape.minutes);
  return {
    schema_version: 1,
    session: {
      schema_version: 1,
      source,
      collector_version: "0.10.2",
      machine_id: shape.cloud ? "cloud" : (shape.machine ?? "m1"),
      captured_by: "hooks",
      content: "metadata",
      session_id: id,
      title: "SECRET title",
      repo: { root: "~/src/SECRET", remote: "github.com/acme/SECRET" },
      branch: "SECRET-branch",
      files: [{ path: "src/SECRET.ts", writes: 1 }],
      runtime: shape.cloud ? { kind: "cloud", id: `cse_${id}` } : null,
      ...(shape.noStart ? {} : { started_at: started, ended_at: new Date(Date.parse(started) + 30 * 60_000).toISOString() }),
      ...(version === undefined ? {} : { agent_version: version }),
    },
  } as Upload;
}

/** A new organisation with an admin, two members and a viewer in it. */
async function team(org: string) {
  await newOrg(db, org);
  const token = (email: string, role: "admin" | "member" | "viewer" | "ci" | "env") => tokenFor(db, { email, role }, org);
  return {
    admin: await token("boss@example.com", "admin"),
    ann: await token("ann@example.com", "member"),
    bob: await token("bob@example.com", "member"),
    viewer: await token("guest@example.com", "viewer"),
    token,
  };
}

async function call(token: string, method: string, path: string, body?: unknown) {
  const response = await app.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

async function put(token: string, body: Upload): Promise<void> {
  const s = body.session!;
  const stored = await call(token, "PUT", `/sessions/${s.machine_id}/${s.source}/${s.session_id}`, body);
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
}

const inventory = async (token: string, more = ""): Promise<Inventory> => {
  const got = await call(token, "GET", `/inventory${more}`);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  return got.body;
};
/** An agent on a machine, as `person/machine` has it. */
const install = (of: Inventory, where: string, agent: string): InventoryInstall => {
  const machine = of.machines.find((m) => `${m.owner_email.split("@")[0]}/${m.machine_id}` === where);
  const found = machine?.agents.find((a) => a.agent === agent);
  assert.ok(found, `${agent} on ${where}`);
  return found;
};
/** Each agent on each machine with where it stands: `ann/m1 claude-code` to `[version, status, behind_by]`. */
const standings = (of: Inventory) =>
  Object.fromEntries(
    of.machines.flatMap((m) =>
      m.agents.map((a) => [`${m.owner_email.split("@")[0]}/${m.machine_id} ${a.agent}`, [a.version, a.status, a.behind_by]]),
    ),
  );

test("each agent has its newest version and every version seen, and each machine what it is on", async () => {
  const t = await team("inv-basic");
  // ann went from 2.1.298 to 2.1.302 twenty days ago; bob is on 2.1.298 still, on two machines
  await put(t.ann, upload("claude-code", "a1", "2.1.298", { days: 40 }));
  await put(t.ann, upload("claude-code", "a2", "2.1.298", { days: 30 }));
  await put(t.ann, upload("claude-code", "a3", "2.1.302", { days: 20 }));
  await put(t.ann, upload("claude-code", "a4", "2.1.302", { days: 2 }));
  await put(t.bob, upload("claude-code", "b1", "2.1.298", { days: 3, machine: "m2" }));
  await put(t.bob, upload("claude-code", "b2", "2.1.31", { days: 4, machine: "m3" }));
  await put(t.bob, upload("codex", "b3", "0.169.0", { days: 5, machine: "m2" }));
  await put(t.ann, upload("grok", "a5", undefined, { days: 6 }));
  await put(t.ann, upload("grok", "a6", null, { days: 5 }));

  const all = await inventory(t.admin);
  assert.deepEqual([all.grace_days, all.inactive_days, all.pending_sessions], [7, 30, 0]);
  assert.ok(Math.abs(Date.parse(all.generated_at) - Date.now()) < 60_000);
  assert.deepEqual(all.agents.map((a) => a.agent), ["claude-code", "codex", "grok"]);

  const [claude, codex, grok] = all.agents;
  assert.deepEqual(
    [claude!.newest, claude!.newest_first_seen, claude!.newest_seen_by, claude!.unversioned_sessions],
    ["2.1.302", ago(20), 1, 0],
  );
  // newest first: by size, not by letters
  assert.deepEqual(claude!.versions, [
    { version: "2.1.302", sessions: 2, people: 1, machines: 1, first_seen: ago(20), last_seen: ago(2) },
    { version: "2.1.298", sessions: 3, people: 2, machines: 2, first_seen: ago(40), last_seen: ago(3) },
    { version: "2.1.31", sessions: 1, people: 1, machines: 1, first_seen: ago(4), last_seen: ago(4) },
  ]);
  assert.deepEqual([codex!.newest, codex!.newest_seen_by, codex!.versions.length], ["0.169.0", 1, 1]);
  assert.deepEqual([grok!.newest, grok!.newest_first_seen, grok!.newest_seen_by, grok!.versions, grok!.unversioned_sessions], [null, null, 0, [], 2]);

  // those behind first, then by person and machine
  assert.deepEqual(all.machines.map((m) => `${m.owner_email}/${m.machine_id}`), [
    "bob@example.com/m2",
    "bob@example.com/m3",
    "ann@example.com/m1",
  ]);
  assert.deepEqual(standings(all), {
    "ann/m1 claude-code": ["2.1.302", "current", 0],
    "ann/m1 grok": [null, "unrecorded", null],
    "bob/m2 claude-code": ["2.1.298", "behind", 1],
    "bob/m2 codex": ["0.169.0", "current", 0],
    "bob/m3 claude-code": ["2.1.31", "behind", 2],
  });
  assert.deepEqual(install(all, "ann/m1", "claude-code"), {
    agent: "claude-code",
    version: "2.1.302",
    status: "current",
    behind_by: 0,
    first_seen: ago(20),
    last_seen: ago(2),
    sessions: 2,
    previous_version: "2.1.298",
    upgraded_at: ago(20),
  });
  assert.deepEqual(
    [install(all, "bob/m2", "claude-code").previous_version, install(all, "bob/m2", "claude-code").upgraded_at],
    [null, null],
  );
  const ann = all.machines.find((m) => m.owner_email === "ann@example.com")!;
  // when its last session ended, not when it started
  assert.deepEqual([ann.runtime, ann.last_active], [null, new Date(Date.parse(ago(2)) + 30 * 60_000).toISOString()]);

  // the filters every list of sessions takes
  assert.deepEqual(Object.keys(standings(await inventory(t.admin, "?tool=codex"))), ["bob/m2 codex"]);
  assert.deepEqual(Object.keys(standings(await inventory(t.admin, "?user_is=ann@example.com"))), ["ann/m1 claude-code", "ann/m1 grok"]);
  const lately = await inventory(t.admin, `?tool=claude-code&since=${ago(10)}`);
  assert.deepEqual(lately.agents[0]!.versions.map((v) => [v.version, v.sessions]), [["2.1.302", 1], ["2.1.298", 1], ["2.1.31", 1]]);
});

test("nobody is behind a version that has only just been seen, nor on a machine no longer used", async () => {
  const t = await team("inv-grace");
  await put(t.ann, upload("claude-code", "old", "2.1.298", { days: 3 }));
  await put(t.bob, upload("claude-code", "new", "2.1.302", { days: 2, machine: "m2" }));
  // long unused: not a machine anyone is on, whatever it had
  await put(t.bob, upload("claude-code", "left", "2.0.0", { days: 45, machine: "m9" }));

  assert.deepEqual(standings(await inventory(t.admin)), {
    "ann/m1 claude-code": ["2.1.298", "current", 1],
    "bob/m2 claude-code": ["2.1.302", "current", 0],
    "bob/m9 claude-code": ["2.0.0", "inactive", 2],
  });
  const strict = await inventory(t.admin, "?grace_days=0&inactive_days=60");
  assert.deepEqual([strict.grace_days, strict.inactive_days], [0, 60]);
  assert.deepEqual(standings(strict), {
    "ann/m1 claude-code": ["2.1.298", "behind", 1],
    "bob/m2 claude-code": ["2.1.302", "current", 0],
    "bob/m9 claude-code": ["2.0.0", "behind", 2],
  });
  assert.deepEqual(strict.machines.map((m) => m.machine_id), ["m1", "m9", "m2"]);
  // two days is the grace, to the day
  assert.equal(install(await inventory(t.admin, "?grace_days=2"), "ann/m1", "claude-code").status, "behind");
  assert.equal(install(await inventory(t.admin, "?grace_days=3"), "ann/m1", "claude-code").status, "current");
  assert.equal(install(await inventory(t.admin, "?inactive_days=2"), "ann/m1", "claude-code").status, "inactive");

  // a blank is not 0, which would have everyone behind
  for (const bad of ["grace_days=-1", "grace_days=soon", "inactive_days=1.5", "events_limit=x", "grace_days=%20", "inactive_days=+", "grace_days=1e1"]) {
    assert.equal((await call(t.admin, "GET", `/inventory?${bad}`)).status, 400, bad);
  }
});

test("over a period of 7 days, a version seen before it has been there to take since it was first seen", async () => {
  const t = await team("inv-week");
  await put(t.bob, upload("claude-code", "first", "2.1.302", { days: 20, machine: "m2" }));
  await put(t.bob, upload("claude-code", "again", "2.1.302", { days: 1, machine: "m2" }));
  await put(t.ann, upload("claude-code", "older", "2.1.298", { days: 2 }));
  // Behind whatever the period: 2.1.302 was first seen 20 days ago.
  for (const period of ["", `?since=${ago(7)}`]) {
    const of = await inventory(t.admin, period);
    assert.deepEqual(standings(of), { "ann/m1 claude-code": ["2.1.298", "behind", 1], "bob/m2 claude-code": ["2.1.302", "current", 0] }, period);
    const agent = of.agents.find((a) => a.agent === "claude-code")!;
    assert.deepEqual([agent.newest, agent.newest_first_seen], ["2.1.302", ago(20)], period);
  }
  // The period still says which sessions are listed.
  const week = await inventory(t.admin, `?since=${ago(7)}`);
  assert.deepEqual(install(week, "bob/m2", "claude-code").sessions, 1);
});

test("a machine is behind once any newer version has been there to take, and in use while a session of it goes on", async () => {
  const t = await team("inv-often");
  // a release every few days: the newest is always new
  await put(t.ann, upload("claude-code", "o1", "2.1.100", { days: 2 }));
  await put(t.bob, upload("claude-code", "o2", "2.1.200", { days: 90, machine: "m2" }));
  await put(t.bob, upload("claude-code", "o3", "2.1.302", { days: 1, machine: "m2" }));
  await put(t.bob, upload("claude-code", "o4", "2.1.301", { days: 3, machine: "m3" }));
  assert.deepEqual(standings(await inventory(t.admin)), {
    "ann/m1 claude-code": ["2.1.100", "behind", 3],
    "bob/m2 claude-code": ["2.1.302", "current", 0],
    // the one newer than it came yesterday
    "bob/m3 claude-code": ["2.1.301", "current", 1],
  });
  assert.equal(install(await inventory(t.admin, "?grace_days=91"), "ann/m1", "claude-code").status, "current");

  // started long ago and gone on with an hour ago: in use, and behind like any
  const long = upload("codex", "o5", "0.160.0", { days: 40 });
  long.session!.ended_at = ago(0, -60);
  await put(t.ann, long);
  await put(t.bob, upload("codex", "o6", "0.169.0", { days: 20, machine: "m2" }));
  const all = await inventory(t.admin);
  assert.deepEqual([install(all, "ann/m1", "codex").status, install(all, "ann/m1", "codex").last_seen], ["behind", ago(40)]);
  assert.equal(install(await inventory(t.admin, "?inactive_days=0"), "ann/m1", "codex").status, "inactive");

  // one that says no end was last going as it started, however lately it is sent again with what became of its lines
  const open = upload("opencode", "o9", "1.19.6", { days: 40, machine: "m7" });
  delete (open.session as { ended_at?: string }).ended_at;
  await put(t.bob, open);
  await put(t.bob, open);
  const going = await inventory(t.admin, "?tool=opencode");
  assert.deepEqual([install(going, "bob/m7", "opencode").status, going.machines[0]!.last_active], ["inactive", ago(40)]);

  // a runtime that is no platform known is a person's machine, in all of it
  const odd = (id: string, version: string, days: number) => {
    const body = upload("grok", id, version, { days, machine: "m8" });
    Object.assign(body.session!, { runtime: { kind: "unknown", id: null } });
    return body;
  };
  await put(t.ann, odd("o7", "1.0.70", 12));
  await put(t.ann, odd("o8", "1.0.77", 11));
  const odds = await inventory(t.admin, "?tool=grok");
  assert.deepEqual([odds.machines[0]!.runtime, odds.agents[0]!.newest, install(odds, "ann/m8", "grok").previous_version], [null, "1.0.77", "1.0.70"]);
  assert.deepEqual(odds.events.map((e) => [e.from, e.to]), [["1.0.70", "1.0.77"]]);
});

test("a cloud session's version is its platform's: shown, never behind, and among the newest", async () => {
  const t = await team("inv-cloud");
  await put(t.ann, upload("claude-code", "local", "2.1.298", { days: 20 }));
  await put(t.ann, upload("claude-code", "c-old", "2.0.1", { days: 15, cloud: true }));
  await put(t.ann, upload("claude-code", "c-new", "2.9.0", { days: 10, cloud: true }));
  await put(t.bob, upload("claude-code", "c-bob", "2.0.1", { days: 12, cloud: true }));

  const all = await inventory(t.admin, "?grace_days=0");
  assert.deepEqual(standings(all), {
    "ann/cloud claude-code": ["2.9.0", "cloud", null],
    // a version a cloud session ran is one there is to take
    "ann/m1 claude-code": ["2.1.298", "behind", 1],
    "bob/cloud claude-code": ["2.0.1", "cloud", null],
  });
  assert.deepEqual(all.machines.map((m) => m.runtime), [null, "cloud", "cloud"]);
  const [claude] = all.agents;
  assert.deepEqual([claude!.newest, claude!.newest_first_seen, claude!.newest_seen_by], ["2.9.0", ago(10), 1]);
  // seen all the same
  assert.deepEqual(claude!.versions.map((v) => [v.version, v.sessions, v.people, v.machines]), [
    ["2.9.0", 1, 1, 1],
    ["2.1.298", 1, 1, 1],
    ["2.0.1", 2, 2, 2],
  ]);
  // and no change of anyone's
  assert.deepEqual(all.events, []);
  assert.deepEqual(install(all, "ann/cloud", "claude-code").previous_version, null);
  // an agent seen in the cloud alone has its newest there
  await put(t.bob, upload("codex", "c-codex", "0.169.0", { days: 1, cloud: true }));
  const codex = (await inventory(t.admin)).agents.find((a) => a.agent === "codex")!;
  assert.deepEqual([codex.newest, codex.versions.length], ["0.169.0", 1]);
});

test("a version from before a release is not the newest, and one that cannot be put in order is said to be so", async () => {
  const t = await team("inv-order");
  await put(t.ann, upload("grok", "release", "1.0.77", { days: 20 }));
  await put(t.bob, upload("grok", "nightly", "1.1.0-nightly.3", { days: 10, machine: "m2" }));
  await put(t.bob, upload("grok", "early", "1.0.77-rc.1", { days: 9, machine: "m3" }));
  await put(t.bob, upload("grok", "odd", "latest", { days: 8, machine: "m4" }));
  await put(t.bob, upload("grok", "built", "1.0.77 (abc1234)", { days: 7, machine: "m5" }));
  await put(t.bob, upload("grok", "older", "1.0.8", { days: 6, machine: "m6" }));

  const all = await inventory(t.admin, "?grace_days=0");
  const [grok] = all.agents;
  // as it was first written, and by everyone on it however it is written
  assert.deepEqual([grok!.newest, grok!.newest_first_seen, grok!.newest_seen_by], ["1.0.77", ago(20), 2]);
  assert.deepEqual(grok!.versions.map((v) => v.version), ["1.1.0-nightly.3", "1.0.77", "1.0.77 (abc1234)", "1.0.77-rc.1", "1.0.8", "latest"]);
  assert.deepEqual(standings(all), {
    "ann/m1 grok": ["1.0.77", "current", 0],
    // ahead of the release
    "bob/m2 grok": ["1.1.0-nightly.3", "current", 0],
    // behind its own release, and the one like it that came after
    "bob/m3 grok": ["1.0.77-rc.1", "behind", 2],
    "bob/m4 grok": ["latest", "unknown_order", null],
    "bob/m5 grok": ["1.0.77 (abc1234)", "current", 0],
    "bob/m6 grok": ["1.0.8", "behind", 1],
  });

  // with no release seen, the newest of those before one is what there is
  const pre = await team("inv-pre");
  await put(pre.ann, upload("grok", "p1", "0.1.220-alpha.2", { days: 20 }));
  await put(pre.bob, upload("grok", "p2", "0.1.220-alpha.10", { days: 10, machine: "m2" }));
  await put(pre.bob, upload("codex", "p3", "nightly", { days: 10, machine: "m2" }));
  const early = await inventory(pre.admin, "?grace_days=0");
  assert.deepEqual(early.agents.map((a) => [a.agent, a.newest]), [["codex", null], ["grok", "0.1.220-alpha.10"]]);
  assert.deepEqual(standings(early), {
    "ann/m1 grok": ["0.1.220-alpha.2", "behind", 1],
    "bob/m2 codex": ["nightly", "unknown_order", null],
    "bob/m2 grok": ["0.1.220-alpha.10", "current", 0],
  });
});

test("one old release is no measure for those on what came after it", async () => {
  const t = await team("inv-ahead");
  await put(t.ann, upload("grok", "h1", "0.1.220-alpha.2", { days: 25 }));
  await put(t.bob, upload("grok", "h2", "0.1.220-alpha.10", { days: 20, machine: "m2" }));
  await put(t.bob, upload("grok", "h3", "0.1.100", { days: 5, machine: "m3" }));
  const all = await inventory(t.admin);
  // the newest is of releases, and those past it are measured among themselves
  assert.equal(all.agents[0]!.newest, "0.1.100");
  assert.deepEqual(standings(all), {
    "ann/m1 grok": ["0.1.220-alpha.2", "behind", 1],
    "bob/m2 grok": ["0.1.220-alpha.10", "current", 0],
    "bob/m3 grok": ["0.1.100", "current", 0],
  });
});

test("a machine is on the last version it named, and unused when nothing has gone on there", async () => {
  const t = await team("inv-named");
  await put(t.ann, upload("cursor", "n1", "3.20.0", { days: 3 }));
  await put(t.bob, upload("cursor", "n2", "3.27.22", { days: 30, machine: "m2" }));
  // without its hooks a session names none: the machine is on what it was on
  await put(t.ann, upload("cursor", "n3", undefined, { days: 1 }));
  // long ago and naming none: not a machine to set up, one nobody is on
  await put(t.bob, upload("grok", "n4", undefined, { days: 300, machine: "m4" }));
  await put(t.bob, upload("grok", "n5", undefined, { days: 2, machine: "m5" }));
  const all = await inventory(t.admin);
  assert.deepEqual(standings(all), {
    "ann/m1 cursor": ["3.20.0", "behind", 1],
    "bob/m2 cursor": ["3.27.22", "current", 0],
    "bob/m4 grok": [null, "inactive", null],
    "bob/m5 grok": [null, "unrecorded", null],
  });
  const on = install(all, "ann/m1", "cursor");
  assert.deepEqual([on.first_seen, on.last_seen, on.sessions], [ago(3), ago(3), 1]);
  // in use by its last session, whatever that names
  assert.equal(install(await inventory(t.admin, "?inactive_days=2"), "ann/m1", "cursor").status, "behind");
});

test("two sessions at one moment are in one order in all of it, and a version written another way is no change", async () => {
  const t = await team("inv-ties");
  await put(t.ann, upload("claude-code", "a", "2.1.300", { days: 5 }));
  await put(t.ann, upload("claude-code", "b", "2.1.302", { days: 4 }));
  await put(t.ann, upload("claude-code", "c", "2.1.301", { days: 4 }));
  const all = await inventory(t.admin);
  assert.deepEqual(all.events.map((e) => [e.from, e.to, e.direction]), [
    ["2.1.302", "2.1.301", "downgrade"],
    ["2.1.300", "2.1.302", "upgrade"],
  ]);
  const on = install(all, "ann/m1", "claude-code");
  assert.deepEqual([on.version, on.previous_version, on.upgraded_at], ["2.1.301", "2.1.302", ago(4)]);

  await put(t.bob, upload("grok", "g1", "1.0.77", { days: 5, machine: "m2" }));
  await put(t.bob, upload("grok", "g2", "1.0.77 (abc1234)", { days: 4, machine: "m2" }));
  await put(t.bob, upload("grok", "g3", "v1.0.77+build.9", { days: 3, machine: "m2" }));
  const grok = await inventory(t.admin, "?tool=grok");
  assert.deepEqual(grok.events, []);
  const same = install(grok, "bob/m2", "grok");
  assert.deepEqual([same.version, same.status, same.previous_version, same.upgraded_at], ["v1.0.77+build.9", "current", null, null]);
  await put(t.bob, upload("grok", "g4", "1.0.78", { days: 2, machine: "m2" }));
  assert.deepEqual((await inventory(t.admin, "?tool=grok")).events.map((e) => [e.from, e.to, e.direction]), [
    ["v1.0.77+build.9", "1.0.78", "upgrade"],
  ]);
});

test("a machine whose clock is wrong does not move what the rest are measured by", async () => {
  const t = await team("inv-clock");
  const at = (id: string, version: string, started: string, machine: string) => {
    const body = upload("claude-code", id, version, { machine });
    Object.assign(body.session!, { started_at: started, ended_at: started });
    return body;
  };
  await put(t.ann, upload("claude-code", "k1", "2.1.100", { days: 3 }));
  // a clock that lost its time: seen as it came, so the version is new and nobody behind it yet
  await put(t.bob, at("k2", "2.1.302", "1970-01-01T00:00:10Z", "m2"));
  const lost = await inventory(t.admin);
  const [claude] = lost.agents;
  assert.ok(Math.abs(Date.parse(claude!.newest_first_seen!) - Date.now()) < 60_000);
  assert.deepEqual(standings(lost), {
    "ann/m1 claude-code": ["2.1.100", "current", 1],
    "bob/m2 claude-code": ["2.1.302", "current", 0],
  });
  assert.deepEqual((await timeline(t.admin, "?bucket=day")).buckets.map((b) => b.start), [ago(3).slice(0, 10), claude!.newest_first_seen!.slice(0, 10)].sort());

  // a clock far ahead: seen as it came too, so in time everyone is behind it, and the machine is unused in time
  const far = new Date(NOW + 400 * DAY).toISOString();
  await put(t.bob, at("k3", "2.1.400", far, "m3"));
  const ahead = await inventory(t.admin, "?grace_days=0");
  const on = install(ahead, "bob/m3", "claude-code");
  assert.ok(Math.abs(Date.parse(on.last_seen) - Date.now()) < 60_000);
  assert.ok(Date.parse(ahead.machines.find((m) => m.machine_id === "m3")!.last_active) <= Date.now());
  assert.equal(install(ahead, "ann/m1", "claude-code").status, "behind");
});

test("a time asked for is the time a session is seen at, and a machine counts all it ran on a version", async () => {
  const t = await team("inv-range");
  await put(t.ann, upload("cursor", "r1", "3.27.22", { noStart: true }));
  const lost = upload("cursor", "r2", "3.27.22", { machine: "m2" });
  Object.assign(lost.session!, { started_at: "1970-01-01T00:00:10Z", ended_at: "1970-01-01T00:10:00Z" });
  await put(t.bob, lost);
  await put(t.bob, upload("cursor", "r3", "3.20.0", { days: 20, machine: "m3" }));
  // neither says a start that can be one: both are of today, and in what is asked for of lately
  const machines = async (more: string) => (await inventory(t.admin, more)).machines.map((m) => m.machine_id).sort();
  assert.deepEqual(await machines(`?since=${ago(10)}`), ["m1", "m2"]);
  assert.deepEqual(await machines(`?until=${ago(10)}`), ["m3"]);
  assert.deepEqual(await machines(`?since=${ago(30)}&until=${ago(10)}`), ["m3"]);
  assert.deepEqual(await machines(""), ["m1", "m2", "m3"]);
  const days = async (more: string) => (await timeline(t.admin, `?bucket=day${more}`)).buckets.map((b) => b.start);
  // all but the day of the one from twenty days ago
  assert.deepEqual(await days(`&since=${ago(10)}`), (await days("")).slice(1));
  assert.deepEqual(await days(`&until=${ago(10)}`), [ago(20).slice(0, 10)]);

  // and so are they wherever sessions are asked for by time: the lists and sums are of the same sessions
  const listed = async (more: string) => ((await call(t.admin, "GET", `/sessions?${more}`)).body.sessions as any[]).map((x) => x.session_id).sort();
  assert.deepEqual(await listed(`since=${ago(10)}`), ["r1", "r2"]);
  assert.deepEqual(await listed(`until=${ago(10)}`), ["r3"]);
  const byDay = (await call(t.admin, "GET", "/summary?by=day")).body;
  // each is of a day, the one the timeline has it on, and none of no day
  assert.deepEqual(byDay.groups.map((g: any) => g.key), await days(""));
  assert.equal(byDay.groups.reduce((n: number, g: any) => n + g.sessions, 0), 3);
  assert.equal((await call(t.admin, "GET", `/summary?by=agent_version&since=${ago(10)}`)).body.total.sessions, 2);

  // one version written two ways on a machine: its sessions are of the one
  await put(t.ann, upload("grok", "r4", "1.0.76", { days: 9 }));
  await put(t.ann, upload("grok", "r5", "1.0.77", { days: 8 }));
  await put(t.ann, upload("grok", "r6", "1.0.77", { days: 5 }));
  await put(t.ann, upload("grok", "r7", "1.0.77 (abc1234)", { days: 2 }));
  const on = install(await inventory(t.admin), "ann/m1", "grok");
  assert.deepEqual(
    [on.version, on.sessions, on.first_seen, on.last_seen, on.previous_version, on.upgraded_at],
    ["1.0.77 (abc1234)", 3, ago(8), ago(2), "1.0.76", ago(8)],
  );

  // a clock ahead: the machine was last in use when the server last heard of it, not whenever it is asked
  const ahead = upload("codex", "r8", "0.169.0", { machine: "m4" });
  Object.assign(ahead.session!, { started_at: new Date(NOW + 300 * DAY).toISOString(), ended_at: new Date(NOW + 301 * DAY).toISOString() });
  await put(t.bob, ahead);
  await db.query(
    `UPDATE sessions SET first_received_at = now() - interval '100 days', updated_at = now() - interval '100 days'
     WHERE org_id = 'inv-range' AND session_id = 'r8'`,
  );
  const codex = await inventory(t.admin, "?tool=codex");
  assert.equal(install(codex, "bob/m4", "codex").status, "inactive");
  assert.ok(Math.abs(Date.parse(codex.machines[0]!.last_active) - (Date.now() - 100 * DAY)) < 60_000);
});

test("an agent on a machine going from one version to another is an event, once", async () => {
  const t = await team("inv-events");
  await put(t.ann, upload("claude-code", "e1", "2.1.298", { days: 9 }));
  await put(t.ann, upload("claude-code", "e2", "2.1.298", { days: 8 }));
  await put(t.ann, upload("claude-code", "e3", "2.1.302", { days: 7 }));
  // one that names none between two says nothing of a change
  await put(t.ann, upload("claude-code", "e4", undefined, { days: 6 }));
  await put(t.ann, upload("claude-code", "e5", "2.1.302", { days: 5 }));
  await put(t.ann, upload("claude-code", "e6", "2.1.300", { days: 4 }));
  await put(t.ann, upload("claude-code", "e7", "canary", { days: 3 }));
  // another machine, another agent, another person: each its own
  await put(t.ann, upload("claude-code", "e8", "2.0.0", { days: 2, machine: "m2" }));
  await put(t.ann, upload("codex", "e9", "0.169.0", { days: 2 }));
  await put(t.bob, upload("claude-code", "e10", "2.1.290", { days: 2 }));
  await put(t.bob, upload("claude-code", "e11", "2.1.302", { days: 1 }));

  const events = (of: Inventory) => of.events.map((e) => [e.owner_email.split("@")[0], e.machine_id, e.agent, e.from, e.to, e.direction, e.at]);
  const expected = [
    ["bob", "m1", "claude-code", "2.1.290", "2.1.302", "upgrade", ago(1)],
    ["ann", "m1", "claude-code", "2.1.300", "canary", "changed", ago(3)],
    ["ann", "m1", "claude-code", "2.1.302", "2.1.300", "downgrade", ago(4)],
    ["ann", "m1", "claude-code", "2.1.298", "2.1.302", "upgrade", ago(7)],
  ];
  assert.deepEqual(events(await inventory(t.admin)), expected);
  // sent again, a session is the one it was
  await put(t.ann, upload("claude-code", "e3", "2.1.302", { days: 7 }));
  await put(t.bob, upload("claude-code", "e11", "2.1.302", { days: 1 }));
  const all = await inventory(t.admin);
  assert.deepEqual(events(all), expected);
  assert.deepEqual(
    [install(all, "ann/m1", "claude-code").previous_version, install(all, "ann/m1", "claude-code").upgraded_at],
    ["2.1.300", ago(3)],
  );
  assert.deepEqual(events(await inventory(t.admin, "?events_limit=1")), expected.slice(0, 1));
  assert.deepEqual(events(await inventory(t.admin, "?events_limit=0")), []);
  // asked for more than are ever given, it is those there are
  assert.equal((await inventory(t.admin, "?events_limit=100000")).events.length, 4);
  assert.deepEqual(events(await inventory(t.ann)), expected.slice(1));
  // gone back to a version: what it was on before is what it left last
  await put(t.ann, upload("claude-code", "e12", "2.1.302", { days: 0, minutes: -5 }));
  const back = install(await inventory(t.admin), "ann/m1", "claude-code");
  assert.deepEqual([back.version, back.previous_version, back.upgraded_at, back.sessions], ["2.1.302", "canary", ago(0, -5), 3]);
});

test("a member has their own machines, an admin and a viewer everyone's, and nobody another organisation's", async () => {
  const t = await team("inv-scope");
  const other = await team("inv-elsewhere");
  await put(t.ann, upload("claude-code", "s1", "2.1.298", { days: 20 }));
  await put(t.bob, upload("claude-code", "s2", "2.1.302", { days: 15, machine: "m2" }));
  await put(t.bob, upload("claude-code", "s3", "2.1.290", { days: 14, machine: "m2" }));
  await put(other.ann, upload("claude-code", "s4", "9.9.9", { days: 10, machine: "m7" }));

  const all = await inventory(t.admin, "?grace_days=0");
  assert.deepEqual(standings(all), {
    "ann/m1 claude-code": ["2.1.298", "behind", 1],
    "bob/m2 claude-code": ["2.1.290", "behind", 2],
  });
  assert.equal(all.events.length, 1);
  assert.deepEqual(await inventory(t.viewer, "?grace_days=0").then(standings), standings(all));
  // of their own sessions alone: nothing of anyone else's is in what theirs are measured against
  const anns = await inventory(t.ann, "?grace_days=0");
  assert.deepEqual(standings(anns), { "ann/m1 claude-code": ["2.1.298", "current", 0] });
  assert.deepEqual(anns.agents.map((a) => [a.newest, a.newest_seen_by, a.versions.map((v) => [v.version, v.people])]), [
    ["2.1.298", 1, [["2.1.298", 1]]],
  ]);
  assert.deepEqual(anns.events, []);
  assert.doesNotMatch(JSON.stringify(anns), /bob|2\.1\.302|2\.1\.290|m2/);
  assert.deepEqual(standings(await inventory(t.ann, "?user_is=bob@example.com")), {});
  assert.doesNotMatch(JSON.stringify([all, await timeline(t.admin)]), /9\.9\.9|m7/);
  assert.deepEqual(Object.keys(standings(await inventory(other.admin))), ["ann/m7 claude-code"]);

  // read only, and by people only
  assert.equal((await call(t.viewer, "PUT", "/sessions/m1/claude-code/s9", upload("claude-code", "s9", "1.0.0"))).status, 403);
  for (const role of ["ci", "env"] as const) {
    const token = await t.token(`${role}@example.com`, role);
    assert.equal((await call(token, "GET", "/inventory")).status, 403, role);
    assert.equal((await call(token, "GET", "/inventory/timeline")).status, 403, role);
  }
  assert.equal((await call("no-such-token", "GET", "/inventory")).status, 401);
});

test("a machine is named by the token it last uploaded with, where that has a name", async () => {
  const t = await team("inv-machine-names");
  const named = (name: string, email = "ann@example.com") => tokenFor(db, { email, name, role: "member" }, "inv-machine-names");
  const monstrosity = await named("Monstrosity");
  await put(monstrosity, upload("claude-code", "n1", "2.1.298", { days: 5 }));
  await put(t.ann, upload("claude-code", "n2", "2.1.298", { days: 4, machine: "m2" }));
  await put(t.ann, upload("claude-code", "n3", "2.1.302", { days: 3, cloud: true }));
  await put(await named("Desk", "bob@example.com"), upload("codex", "n4", "0.169.0", { days: 3, machine: "m3" }));
  // a sign-in is no name for a machine
  const browser = (await db.asOrg("inv-machine-names", (scoped) =>
    createToken(scoped, { email: "bob@example.com", name: "Bob's browser", role: "member", signIn: "google", expiresAt: new Date(NOW + DAY) }),
  )).token;
  await put(browser, upload("codex", "n5", "0.169.0", { days: 2, machine: "m3" }));
  const names = (of: Inventory) => Object.fromEntries(of.machines.map((m) => [`${m.owner_email.split("@")[0]}/${m.machine_id}`, m.name]));
  assert.deepEqual(names(await inventory(t.admin)), { "ann/m1": "Monstrosity", "ann/m2": null, "ann/cloud": null, "bob/m3": "Desk" });

  // the token it uploaded with last, not the first
  await put(await named("Laptop"), upload("claude-code", "n6", "2.1.302", { days: 1 }));
  assert.equal((await inventory(t.admin)).machines.find((m) => m.machine_id === "m1")!.name, "Laptop");
  // nobody else's token names a member's machine to them, nor theirs to another organisation
  assert.deepEqual(names(await inventory(t.ann)), { "ann/m1": "Laptop", "ann/m2": null, "ann/cloud": null });
});

test("sessions not read from their payload yet are counted apart, and in nothing else", async () => {
  const t = await team("inv-pending");
  await put(t.ann, upload("claude-code", "p1", "2.1.298", { days: 3 }));
  await put(t.ann, upload("claude-code", "p2", "2.1.302", { days: 2 }));
  await db.query(`UPDATE sessions SET agent_version = NULL WHERE org_id = 'inv-pending' AND session_id = 'p2'`);
  const all = await inventory(t.admin);
  assert.equal(all.pending_sessions, 1);
  assert.deepEqual(standings(all), { "ann/m1 claude-code": ["2.1.298", "current", 0] });
  assert.deepEqual([all.agents[0]!.versions.length, all.events.length], [1, 0]);
  assert.deepEqual((await timeline(t.admin, "?bucket=day")).buckets.map((b) => b.versions.length), [1]);
});

test("nothing of a session but its agent, version, person, machine and times is in an inventory", async () => {
  const t = await team("inv-private");
  await put(t.ann, upload("claude-code", "x1", "2.1.298", { days: 3 }));
  await put(t.ann, upload("claude-code", "x2", "2.1.302", { days: 2 }));
  await put(t.ann, upload("claude-code", "x3", "2.1.302", { cloud: true }));
  const all = await inventory(t.admin);
  const keys = (of: object[]) => [...new Set(of.flatMap(Object.keys))].sort();
  assert.deepEqual(Object.keys(all).sort(), ["agents", "events", "generated_at", "grace_days", "inactive_days", "machines", "pending_sessions"]);
  assert.deepEqual(keys(all.agents), ["agent", "newest", "newest_first_seen", "newest_seen_by", "unversioned_sessions", "versions"]);
  assert.deepEqual(keys(all.agents.flatMap((a) => a.versions)), ["first_seen", "last_seen", "machines", "people", "sessions", "version"]);
  assert.deepEqual(keys(all.machines), ["agents", "last_active", "machine_id", "name", "owner_email", "runtime"]);
  assert.deepEqual(keys(all.machines.flatMap((m) => m.agents)), [
    "agent", "behind_by", "first_seen", "last_seen", "previous_version", "sessions", "status", "upgraded_at", "version",
  ]);
  assert.deepEqual(keys(all.events), ["agent", "at", "direction", "from", "machine_id", "owner_email", "to"]);
  const when = await timeline(t.admin);
  assert.deepEqual(keys(when.buckets.flatMap((b) => b.versions)), ["agent", "people", "sessions", "version"]);
  assert.doesNotMatch(JSON.stringify([all, when]), /SECRET|cse_|x[123]/);
});

const timeline = async (token: string, more = ""): Promise<VersionTimeline> => {
  const got = await call(token, "GET", `/inventory/timeline${more}`);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  return got.body;
};

test("the timeline has the sessions and people on each version, by the day or the week they were seen in", async () => {
  const t = await team("inv-time");
  const at = (id: string, version: string | undefined, started: string, source = "claude-code"): Upload => {
    const body = upload(source, id, version);
    Object.assign(body.session!, { started_at: started, ended_at: started });
    return body;
  };
  // Monday the 9th of November 2026, and the days around it
  await put(t.ann, at("t1", "2.1.298", "2026-11-08T23:59:59Z"));
  await put(t.ann, at("t2", "2.1.298", "2026-11-09T00:00:00Z"));
  await put(t.ann, at("t3", "2.1.302", "2026-11-10T12:00:00+02:00"));
  await put(t.bob, at("t4", "2.1.302", "2026-11-10T08:00:00Z"));
  await put(t.bob, at("t5", "2.1.302", "2026-11-15T23:00:00Z"));
  await put(t.bob, at("t6", undefined, "2026-11-10T09:00:00Z", "grok"));
  await put(t.bob, at("t7", "0.169.0", "2026-11-24T09:00:00Z", "codex"));

  const weeks = await timeline(t.admin);
  assert.equal(weeks.bucket, "week");
  assert.deepEqual(weeks.buckets, [
    { start: "2026-11-02", versions: [{ agent: "claude-code", version: "2.1.298", sessions: 1, people: 1 }] },
    {
      start: "2026-11-09",
      versions: [
        { agent: "claude-code", version: "2.1.302", sessions: 3, people: 2 },
        { agent: "claude-code", version: "2.1.298", sessions: 1, people: 1 },
        { agent: "grok", version: null, sessions: 1, people: 1 },
      ],
    },
    // a week with nothing in it is not there: what draws it has the weeks between
    { start: "2026-11-23", versions: [{ agent: "codex", version: "0.169.0", sessions: 1, people: 1 }] },
  ]);
  const days = await timeline(t.admin, "?bucket=day&tool=claude-code");
  assert.deepEqual(days.buckets.map((b) => [b.start, b.versions.map((v) => [v.version, v.sessions, v.people])]), [
    ["2026-11-08", [["2.1.298", 1]].map((v) => [...v, 1])],
    ["2026-11-09", [["2.1.298", 1, 1]]],
    ["2026-11-10", [["2.1.302", 2, 2]]],
    ["2026-11-15", [["2.1.302", 1, 1]]],
  ]);
  // a member's is of their own sessions
  assert.deepEqual((await timeline(t.ann)).buckets.map((b) => [b.start, b.versions.map((v) => [v.version, v.sessions, v.people])]), [
    ["2026-11-02", [["2.1.298", 1, 1]]],
    ["2026-11-09", [["2.1.298", 1, 1], ["2.1.302", 1, 1]]],
  ]);
  assert.deepEqual((await timeline(t.admin, "?since=2026-11-20")).buckets.map((b) => b.start), ["2026-11-23"]);
  assert.equal((await timeline(t.admin, "?bucket=")).bucket, "week");
  const refused = await call(t.admin, "GET", "/inventory/timeline?bucket=month");
  assert.deepEqual([refused.status, /bucket must be day or week/.test(JSON.stringify(refused.body))], [400, true]);
});

test("a session that says no start is seen as it came", async () => {
  const t = await team("inv-nostart");
  await put(t.ann, upload("cursor", "n1", "3.27.22", { noStart: true }));
  const all = await inventory(t.admin);
  const on = install(all, "ann/m1", "cursor");
  assert.ok(Math.abs(Date.parse(on.first_seen) - Date.now()) < 60_000);
  assert.deepEqual([on.status, on.first_seen, all.machines[0]!.last_active], ["current", on.last_seen, on.last_seen]);
  // by the day it came on, which may be gone by now
  assert.equal((await timeline(t.admin, "?bucket=day")).buckets[0]!.start, on.first_seen.slice(0, 10));
  // and is listed where it was seen, not after all that say a start
  await put(t.ann, upload("cursor", "n0", "3.27.22", { days: 3 }));
  const listed = (await call(t.admin, "GET", "/sessions")).body as { sessions: { session_id: string }[] };
  assert.deepEqual(listed.sessions.map((s) => s.session_id), ["n1", "n0"]);
});

test("the machines a token named are found by the token, as deleting the token looks for them", async () => {
  const rows = await db.query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE tablename = 'machine_tokens'`);
  assert.ok(rows.some((r) => /\(token_id\)$/.test(r.indexdef)), JSON.stringify(rows));
});
