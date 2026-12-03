// Which agents and which versions of them people and machines run, told
// from the sessions they uploaded. What is answered is read from the
// columns of `sessions` alone: a payload is opened only to choose sessions
// by, where the `q` filter asks for that.
import type {
  InstallStatus,
  Inventory,
  InventoryAgent,
  InventoryInstall,
  InventoryMachine,
  VersionEvent,
  VersionTimeline,
} from "@sessionly/schema";
import type { Principal } from "./auth.ts";
import type { OrgDb } from "./db.ts";
import { iso } from "./pulls.ts";
import { where, type Filters } from "./sessions.ts";
import { compareVersions, isPrerelease, parseVersion, type Parsed } from "./versions.ts";

/**
 * How long a version has been seen for before a machine on an older one is
 * said to be behind, and how long without a session before an agent on a
 * machine is no longer in use there. Chosen, not measured.
 */
export const GRACE_DAYS = 7;
export const INACTIVE_DAYS = 30;
export const EVENTS = { limit: 50, most: 500 };

const DAY_MS = 86_400_000;

/**
 * A time a machine gave, where it can be one: no agent these sessions are of
 * was there before this, and a clock that says so has lost its time (1970,
 * as one starts again from). What it gave is then as if it gave none.
 */
const told = (column: string) => `CASE WHEN ${column} >= '2020-01-01' THEN ${column} END`;

/**
 * When a session counts as seen: as it started, or as it came where it says
 * no start. Never after it came: it had started by then, whatever a clock
 * ahead of the time says, and one version would otherwise be new for years.
 */
const SEEN = `least(coalesce(${told("started_at")}, first_received_at), first_received_at)`;

/**
 * When a session was last going: as it ended, by the same rule, and not
 * after the server last heard of it. Were it not after now only, a machine
 * whose clock is ahead would be in use whenever it is asked about. One that
 * says no end is going still for all that is known: until it was last
 * heard of.
 */
const ACTIVE = `greatest(${SEEN}, least(coalesce(${told("ended_at")}, updated_at), updated_at))`;

/**
 * What `viewer` may see that the filters leave, as `where` has it, but for
 * the times: a session is of a time here by when it is seen (`SEEN`), so one
 * that says no start, or whose start cannot be one, is of the time it is
 * dated to and not of none.
 */
function scoped(viewer: Principal, { since, until, ...filters }: Filters): { sql: string; params: unknown[] } {
  const { sql, params } = where(viewer, filters);
  const from = since ? ` AND ${SEEN} >= $${params.push(since)}::timestamptz` : "";
  const to = until ? ` AND ${SEEN} < $${params.push(until)}::timestamptz` : "";
  return { sql: `${sql}${from}${to}`, params };
}

/** The sessions of one agent's version on one machine, or among one person's cloud sessions. */
interface Seen {
  agent: string;
  owner_email: string;
  machine_id: string;
  cloud: boolean;
  /** '' where the sessions name none. */
  version: string;
  sessions: number;
  first_seen: string;
  last_seen: string;
  last_active: string;
}

/** An agent on a machine going from one version to another. */
interface Change {
  at: string;
  owner_email: string;
  machine_id: string;
  agent: string;
  from: string;
  to: string;
}

/** A time the database gives, which is one: none of these is null. */
const time = (value: unknown): string => iso(value)!;

/** Of a session on a person's machine: what is not known to be a platform's is taken for one. */
const LOCAL = `runtime IS DISTINCT FROM 'cloud'`;

/**
 * A version without what says nothing of which it is, as `parseVersion`
 * reads one: its first word, with no `v` before it and no build after `+`.
 * `1.0.77` and `1.0.77 (abc1234)` are one, and going between them no change.
 */
const NAMED = `split_part(regexp_replace(substring(agent_version from '^[^[:space:]]+'), '^[vV]', ''), '+', 1)`;

/** The order sessions of an agent on a machine are in: as they were seen, and of two at one moment by their names. */
const ORDER = `${SEEN}, session_id`;

/**
 * Sessions on people's machines that name a version, each with the one
 * before it of that agent on that machine, where the two differ. A cloud
 * session is in none: its version is its platform's, and nobody's change.
 */
const changes = (sessions: string) => `
  SELECT seen_at, session_id, owner_email, machine_id, source, prev, version FROM (
    SELECT ${SEEN} AS seen_at, owner_email, machine_id, source, session_id, agent_version AS version, ${NAMED} AS named,
           lag(agent_version) OVER installed AS prev, lag(${NAMED}) OVER installed AS prev_named
    FROM sessions ${sessions} AND ${LOCAL} AND agent_version <> ''
    WINDOW installed AS (PARTITION BY owner_email, machine_id, source ORDER BY ${ORDER})
  ) each WHERE prev_named <> named`;

const installKey = (owner: unknown, machine: unknown, agent: unknown, cloud: boolean) =>
  JSON.stringify([owner, machine, agent, cloud]);

export async function inventory(
  db: OrgDb,
  viewer: Principal,
  filters: Filters,
  options: { graceDays: number; inactiveDays: number; eventsLimit: number },
): Promise<Inventory> {
  const { sql, params } = scoped(viewer, filters);
  const rows = await db.query<Record<string, unknown>>(
    `SELECT source, owner_email, machine_id, NOT (${LOCAL}) AS cloud, agent_version AS version,
            count(*) AS sessions, min(${SEEN}) AS first_seen, max(${SEEN}) AS last_seen, max(${ACTIVE}) AS last_active
     FROM sessions ${sql} AND agent_version IS NOT NULL GROUP BY 1, 2, 3, 4, 5`,
    params,
  );
  const [pending] = await db.query<{ n: unknown }>(
    `SELECT count(*) AS n FROM sessions ${sql} AND agent_version IS NULL`,
    params,
  );
  // The version each agent on each machine is on: of its last session that names one, in the order its changes are told in.
  const current = await db.query<Record<string, unknown>>(
    `SELECT DISTINCT ON (owner_email, machine_id, source, NOT (${LOCAL}))
            owner_email, machine_id, source, NOT (${LOCAL}) AS cloud, agent_version AS version
     FROM sessions ${sql} AND agent_version <> ''
     ORDER BY owner_email, machine_id, source, NOT (${LOCAL}), ${SEEN} DESC, session_id DESC`,
    params,
  );
  const change = (row: Record<string, unknown>): Change => ({
    at: time(row.seen_at),
    owner_email: String(row.owner_email),
    machine_id: String(row.machine_id),
    agent: String(row.source),
    from: String(row.prev),
    to: String(row.version),
  });
  const events = await db.query<Record<string, unknown>>(
    `${changes(sql)} ORDER BY seen_at DESC, session_id DESC, owner_email, machine_id, source LIMIT $${params.length + 1}`,
    [...params, options.eventsLimit],
  );
  // The last change of each agent on each machine: what it was on before what it is on.
  const last = await db.query<Record<string, unknown>>(
    `SELECT DISTINCT ON (owner_email, machine_id, source) * FROM (${changes(sql)}) changed
     ORDER BY owner_email, machine_id, source, seen_at DESC, session_id DESC`,
    params,
  );
  const seen: Seen[] = rows.map((row) => ({
    agent: String(row.source),
    owner_email: String(row.owner_email),
    machine_id: String(row.machine_id),
    cloud: row.cloud === true,
    version: String(row.version),
    sessions: Number(row.sessions),
    first_seen: time(row.first_seen),
    last_seen: time(row.last_seen),
    last_active: time(row.last_active),
  }));
  const now = new Date();
  return {
    generated_at: now.toISOString(),
    grace_days: options.graceDays,
    inactive_days: options.inactiveDays,
    pending_sessions: Number(pending?.n ?? 0),
    ...inventoryOf(seen, {
      ...options,
      now,
      current: new Map(current.map((r) => [installKey(r.owner_email, r.machine_id, r.source, r.cloud === true), String(r.version)])),
      previous: new Map(last.map((r) => [installKey(r.owner_email, r.machine_id, r.source, false), change(r)])),
    }),
    events: events.map(change).map(
      (event): VersionEvent => ({ ...event, direction: direction(event.from, event.to) }),
    ),
  };
}

/** Whether going from one version to another was to a newer one, where the two can be put in order. */
function direction(from: string, to: string): VersionEvent["direction"] {
  const [a, b] = [parseVersion(from), parseVersion(to)];
  const way = a && b ? compareVersions(b, a) : 0;
  return way > 0 ? "upgrade" : way < 0 ? "downgrade" : "changed";
}

/**
 * The versions of an agent seen on people's machines that can be put in
 * order, each once (however it is written) with the sessions on it and
 * when the first of them was seen, in no order. What an agent on a machine
 * is measured against is from these.
 */
type Ladder = { version: Parsed; on: Seen[]; first_seen: string }[];

const earliest = (times: string[]): string => times.reduce((a, b) => (a < b ? a : b));
const latest = (times: string[]): string => times.reduce((a, b) => (a > b ? a : b));
const people = (of: Seen[]): number => new Set(of.map((s) => s.owner_email)).size;
const machineKey = (s: { owner_email: string; machine_id: string; cloud: boolean }) =>
  JSON.stringify([s.owner_email, s.machine_id, s.cloud]);

/**
 * The rungs newer than `version`. For a release, the releases after it: one
 * person on a nightly does not put the rest behind. For a version from
 * before a release, every version after it: those like it, and the
 * releases, its own among them once that is seen.
 */
const newerThan = (version: Parsed, ladder: Ladder): Ladder =>
  ladder.filter((rung) => (isPrerelease(version) || !isPrerelease(rung.version)) && compareVersions(version, rung.version) < 0);

const into = <T>(groups: Map<string, T[]>, key: string, one: T) => {
  const group = groups.get(key);
  if (group) group.push(one);
  else groups.set(key, [one]);
};

/**
 * The agents and machines of an inventory, from what was seen. `current` is
 * the version each agent on each machine is on, and `previous` the last
 * change of each on a person's machine, both by `installKey`.
 */
function inventoryOf(
  seen: Seen[],
  options: { graceDays: number; inactiveDays: number; now: Date; current: Map<string, string>; previous: Map<string, Change> },
): Pick<Inventory, "agents" | "machines"> {
  const read = new Map<string, Parsed | null>();
  const parsed = (version: string): Parsed | null => {
    if (!read.has(version)) read.set(version, parseVersion(version));
    return read.get(version)!;
  };
  const byAgent = new Map<string, Seen[]>();
  for (const s of seen) into(byAgent, s.agent, s);

  const ladders = new Map<string, Ladder>();
  const agents: InventoryAgent[] = [...byAgent].sort(([a], [b]) => (a < b ? -1 : 1)).map(([agent, of]) => {
    const byVersion = new Map<string, Seen[]>();
    for (const s of of) if (s.version !== "") into(byVersion, s.version, s);
    // On people's machines only: a platform's version may be one nobody can install.
    const rungs: Ladder = [];
    for (const [text, on] of byVersion) {
      const version = parsed(text);
      const local = on.filter((s) => !s.cloud);
      if (!version || !local.length) continue;
      const same = rungs.find((rung) => compareVersions(rung.version, version) === 0);
      if (same) same.on.push(...local);
      else rungs.push({ version, on: local, first_seen: "" });
    }
    for (const rung of rungs) rung.first_seen = earliest(rung.on.map((s) => s.first_seen));
    ladders.set(agent, rungs);
    // The newest is of releases: of versions from before one only where no release is seen.
    const releases = rungs.filter((rung) => !isPrerelease(rung.version));
    const top = (releases.length ? releases : rungs).reduce<(typeof rungs)[number] | null>(
      (best, rung) => (best && compareVersions(best.version, rung.version) >= 0 ? best : rung),
      null,
    );
    const versions = [...byVersion].map(([version, on]) => ({
      version,
      sessions: on.reduce((n, s) => n + s.sessions, 0),
      people: people(on),
      machines: new Set(on.map(machineKey)).size,
      first_seen: earliest(on.map((s) => s.first_seen)),
      last_seen: latest(on.map((s) => s.last_seen)),
    }));
    versions.sort((a, b) => {
      const [x, y] = [parsed(a.version), parsed(b.version)];
      if (x && y) return compareVersions(y, x) || (a.version < b.version ? -1 : 1);
      if (x || y) return x ? -1 : 1;
      return a.last_seen === b.last_seen ? (a.version < b.version ? -1 : 1) : a.last_seen > b.last_seen ? -1 : 1;
    });
    return {
      agent,
      // As it was first written, of those that are the same version written differently.
      newest: top ? top.on.reduce((a, b) => (a.first_seen <= b.first_seen ? a : b)).version : null,
      newest_first_seen: top ? top.first_seen : null,
      newest_seen_by: top ? people(top.on) : 0,
      versions,
      unversioned_sessions: of.reduce((n, s) => n + (s.version === "" ? s.sessions : 0), 0),
    };
  });

  const byMachine = new Map<string, Seen[]>();
  for (const s of seen) into(byMachine, machineKey(s), s);
  const machines: InventoryMachine[] = [...byMachine.values()].map((of) => {
    const { owner_email, machine_id, cloud } = of[0]!;
    const byInstall = new Map<string, Seen[]>();
    for (const s of of) into(byInstall, s.agent, s);
    const installs: InventoryInstall[] = [...byInstall].sort(([a], [b]) => (a < b ? -1 : 1)).map(([agent, ofAgent]) => {
      // The version of its last session that names one: one that names none since says nothing of a change.
      const version = options.current.get(installKey(owner_email, machine_id, agent, cloud)) ?? "";
      const on = ofAgent.find((s) => s.version === version) ?? ofAgent[0]!;
      // With its sessions on that version written another way: they are of the one version.
      const it = parsed(version);
      const onIt = it ? ofAgent.filter((s) => s === on || (parsed(s.version) && compareVersions(parsed(s.version)!, it) === 0)) : [on];
      const changed = cloud ? undefined : options.previous.get(installKey(owner_email, machine_id, agent, false));
      return {
        agent,
        version: on.version || null,
        ...standing(on, parsed(on.version), latest(ofAgent.map((s) => s.last_active)), ladders.get(agent) ?? [], options),
        first_seen: earliest(onIt.map((s) => s.first_seen)),
        last_seen: latest(onIt.map((s) => s.last_seen)),
        sessions: onIt.reduce((n, s) => n + s.sessions, 0),
        previous_version: changed?.from ?? null,
        upgraded_at: changed?.at ?? null,
      };
    });
    return {
      owner_email,
      machine_id,
      runtime: cloud ? "cloud" : null,
      last_active: latest(of.map((s) => s.last_active)),
      agents: installs,
    };
  });
  const behind = (m: InventoryMachine) => (m.agents.some((a) => a.status === "behind") ? 0 : 1);
  machines.sort(
    (a, b) =>
      behind(a) - behind(b) ||
      (a.owner_email === b.owner_email ? 0 : a.owner_email < b.owner_email ? -1 : 1) ||
      (a.machine_id === b.machine_id ? 0 : a.machine_id < b.machine_id ? -1 : 1) ||
      // a machine named as the cloud is, before the cloud
      (a.runtime === b.runtime ? 0 : a.runtime === null ? -1 : 1),
  );
  return { agents, machines };
}

/**
 * Where an agent on a machine stands against the versions of it seen.
 * `lastActive` is when any session of the agent there was last going.
 */
function standing(
  on: Seen,
  version: Parsed | null,
  lastActive: string,
  ladder: Ladder,
  options: { graceDays: number; inactiveDays: number; now: Date },
): { status: InstallStatus; behind_by: number | null } {
  if (on.cloud) return { status: "cloud", behind_by: null };
  const since = (time: string) => (options.now.getTime() - Date.parse(time)) / DAY_MS;
  const unused = since(lastActive) > options.inactiveDays;
  if (on.version === "") return { status: unused ? "inactive" : "unrecorded", behind_by: null };
  const newer = version ? newerThan(version, ladder) : null;
  const behind_by = newer ? newer.length : null;
  if (unused) return { status: "inactive", behind_by };
  if (!newer) return { status: "unknown_order", behind_by };
  // Nobody is behind a version that has only just been seen: there is time to take it first. It is a
  // newer one having been there to take for that long that counts, not the newest: where a release
  // comes every few days the newest is always new.
  const late = newer.some((rung) => since(rung.first_seen) >= options.graceDays);
  return { status: late ? "behind" : "current", behind_by };
}

/** Sessions and people on each agent's versions, by the day or the week (from Monday) they were seen in, in UTC. */
export async function versionTimeline(
  db: OrgDb,
  viewer: Principal,
  filters: Filters,
  bucket: "day" | "week",
): Promise<VersionTimeline> {
  const { sql, params } = scoped(viewer, filters);
  const rows = await db.query<Record<string, unknown>>(
    `SELECT to_char(date_trunc('${bucket === "day" ? "day" : "week"}', ${SEEN} AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS start,
            source, nullif(agent_version, '') AS version, count(*) AS sessions, count(DISTINCT owner_email) AS people
     FROM sessions ${sql} AND agent_version IS NOT NULL GROUP BY 1, 2, 3 ORDER BY 1, 2, 4 DESC, 3`,
    params,
  );
  const buckets: VersionTimeline["buckets"] = [];
  for (const row of rows) {
    const start = String(row.start);
    if (buckets.at(-1)?.start !== start) buckets.push({ start, versions: [] });
    buckets.at(-1)!.versions.push({
      agent: String(row.source),
      version: row.version == null ? null : String(row.version),
      sessions: Number(row.sessions),
      people: Number(row.people),
    });
  }
  return { bucket, buckets };
}
