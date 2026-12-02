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
import { compareCores, compareVersions, isPrerelease, parseVersion, type Parsed } from "./versions.ts";

/**
 * How long a version has been seen for before a machine on an older one is
 * said to be behind, and how long without a session before an agent on a
 * machine is no longer in use there. Chosen, not measured.
 */
export const GRACE_DAYS = 7;
export const INACTIVE_DAYS = 30;
export const EVENTS = { limit: 50, most: 500 };

const DAY_MS = 86_400_000;

/** When a session counts as seen: as it started, or as it came where it says no start. */
const SEEN = `coalesce(started_at, first_received_at)`;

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
 * Sessions on people's machines that name a version, each with the one
 * before it of that agent on that machine, where the two differ. A cloud
 * session is in none: its version is its platform's, and nobody's change.
 */
const changes = (sessions: string) => `
  SELECT seen_at, owner_email, machine_id, source, prev, version FROM (
    SELECT ${SEEN} AS seen_at, owner_email, machine_id, source, session_id, agent_version AS version,
           lag(agent_version) OVER (PARTITION BY owner_email, machine_id, source ORDER BY ${SEEN}, session_id) AS prev
    FROM sessions ${sessions} AND ${LOCAL} AND agent_version <> ''
  ) each WHERE prev <> version`;

export async function inventory(
  db: OrgDb,
  viewer: Principal,
  filters: Filters,
  options: { graceDays: number; inactiveDays: number; eventsLimit: number; now?: Date },
): Promise<Inventory> {
  const { sql, params } = where(viewer, filters);
  const rows = await db.query<Record<string, unknown>>(
    `SELECT source, owner_email, machine_id, NOT (${LOCAL}) AS cloud, agent_version AS version,
            count(*) AS sessions, min(${SEEN}) AS first_seen, max(${SEEN}) AS last_seen,
            max(coalesce(ended_at, started_at, first_received_at)) AS last_active
     FROM sessions ${sql} AND agent_version IS NOT NULL GROUP BY 1, 2, 3, 4, 5`,
    params,
  );
  const [pending] = await db.query<{ n: unknown }>(
    `SELECT count(*) AS n FROM sessions ${sql} AND agent_version IS NULL`,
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
    `${changes(sql)} ORDER BY seen_at DESC, owner_email, machine_id, source LIMIT $${params.length + 1}`,
    [...params, options.eventsLimit],
  );
  // The last change of each agent on each machine: what it was on before what it is on.
  const last = await db.query<Record<string, unknown>>(
    `SELECT DISTINCT ON (owner_email, machine_id, source) * FROM (${changes(sql)}) changed
     ORDER BY owner_email, machine_id, source, seen_at DESC`,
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
  const now = options.now ?? new Date();
  return {
    generated_at: now.toISOString(),
    grace_days: options.graceDays,
    inactive_days: options.inactiveDays,
    pending_sessions: Number(pending?.n ?? 0),
    ...inventoryOf(seen, last.map(change), { ...options, now }),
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

/** What an agent's versions on machines are measured against. */
interface Newest {
  version: Parsed;
  /** The versions measured against, each once with when it was first seen, in no order: releases, or those from before one where there is no release. */
  ladder: { version: Parsed; first_seen: string }[];
}

/** By `compareVersions`, or by the numbers alone for a version from before a release against a release. */
const against = (version: Parsed, other: Parsed): number =>
  isPrerelease(version) && !isPrerelease(other) ? compareCores(version, other) : compareVersions(version, other);

const earliest = (times: string[]): string => times.reduce((a, b) => (a < b ? a : b));
const latest = (times: string[]): string => times.reduce((a, b) => (a > b ? a : b));
const people = (of: Seen[]): number => new Set(of.map((s) => s.owner_email)).size;
const machineKey = (s: { owner_email: string; machine_id: string; cloud: boolean }) =>
  JSON.stringify([s.owner_email, s.machine_id, s.cloud]);

/** The agents and machines of an inventory, from what was seen. Nothing here asks the database or the clock. */
export function inventoryOf(
  seen: Seen[],
  lastChanges: Change[],
  options: { graceDays: number; inactiveDays: number; now: Date },
): Pick<Inventory, "agents" | "machines"> {
  const byAgent = new Map<string, Seen[]>();
  const into = (groups: Map<string, Seen[]>, key: string, s: Seen) => {
    const group = groups.get(key);
    if (group) group.push(s);
    else groups.set(key, [s]);
  };
  for (const s of seen) into(byAgent, s.agent, s);

  const newest = new Map<string, Newest>();
  const agents: InventoryAgent[] = [...byAgent].sort(([a], [b]) => (a < b ? -1 : 1)).map(([agent, of]) => {
    const named = of.filter((s) => s.version !== "");
    // On people's machines only: a platform's version may be one nobody can install.
    const local = named.flatMap((s) => {
      const version = s.cloud ? null : parseVersion(s.version);
      return version ? [{ s, version }] : [];
    });
    const releases = local.filter((l) => !isPrerelease(l.version));
    const ranked = releases.length ? releases : local;
    const top = ranked.reduce<Parsed | null>((best, l) => (best && compareVersions(best, l.version) >= 0 ? best : l.version), null);
    const onTop = top ? ranked.filter((l) => compareVersions(l.version, top) === 0).map((l) => l.s) : [];
    const first = onTop.length ? earliest(onTop.map((s) => s.first_seen)) : null;
    if (top && first) {
      const ladder: Newest["ladder"] = [];
      for (const l of ranked) {
        const same = ladder.find((rung) => compareVersions(rung.version, l.version) === 0);
        if (!same) ladder.push({ version: l.version, first_seen: l.s.first_seen });
        else if (l.s.first_seen < same.first_seen) same.first_seen = l.s.first_seen;
      }
      newest.set(agent, { version: top, ladder });
    }
    const versions = [...new Set(named.map((s) => s.version))].map((version) => {
      const on = named.filter((s) => s.version === version);
      return {
        version,
        sessions: on.reduce((n, s) => n + s.sessions, 0),
        people: people(on),
        machines: new Set(on.map(machineKey)).size,
        first_seen: earliest(on.map((s) => s.first_seen)),
        last_seen: latest(on.map((s) => s.last_seen)),
      };
    });
    const parsed = new Map(versions.map((v) => [v.version, parseVersion(v.version)]));
    versions.sort((a, b) => {
      const [x, y] = [parsed.get(a.version), parsed.get(b.version)];
      if (x && y) return compareVersions(y, x) || (a.version < b.version ? -1 : 1);
      if (x || y) return x ? -1 : 1;
      return a.last_seen === b.last_seen ? (a.version < b.version ? -1 : 1) : a.last_seen > b.last_seen ? -1 : 1;
    });
    return {
      agent,
      // As it was first written, of those that are the same version written differently.
      newest: onTop.length ? onTop.reduce((a, b) => (a.first_seen <= b.first_seen ? a : b)).version : null,
      newest_first_seen: first,
      newest_seen_by: people(onTop),
      versions,
      unversioned_sessions: of.reduce((n, s) => n + (s.version === "" ? s.sessions : 0), 0),
    };
  });

  const previous = new Map(lastChanges.map((c) => [JSON.stringify([c.owner_email, c.machine_id, c.agent]), c]));
  const byMachine = new Map<string, Seen[]>();
  for (const s of seen) into(byMachine, machineKey(s), s);
  const machines: InventoryMachine[] = [...byMachine.values()].map((of) => {
    const { owner_email, machine_id, cloud } = of[0]!;
    const installs: InventoryInstall[] = [...new Set(of.map((s) => s.agent))].sort().map((agent) => {
      // What its last session started on: of two at one moment, the one that sorts last.
      const ofAgent = of.filter((s) => s.agent === agent);
      const on = ofAgent.reduce((a, b) =>
        a.last_seen > b.last_seen || (a.last_seen === b.last_seen && a.version > b.version) ? a : b,
      );
      const lastActive = latest(ofAgent.map((s) => s.last_active));
      const before = cloud ? undefined : previous.get(JSON.stringify([owner_email, machine_id, agent]));
      const changed = before && before.to === on.version ? before : undefined;
      return {
        agent,
        version: on.version || null,
        ...standing(on, lastActive, newest.get(agent), options),
        first_seen: on.first_seen,
        last_seen: on.last_seen,
        sessions: on.sessions,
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
      (a.machine_id === b.machine_id ? 0 : a.machine_id < b.machine_id ? -1 : 1),
  );
  return { agents, machines };
}

/**
 * Where an agent on a machine stands against the versions of it seen.
 * `lastActive` is when any session of the agent there was last going.
 */
function standing(
  on: Seen,
  lastActive: string,
  newest: Newest | undefined,
  options: { graceDays: number; inactiveDays: number; now: Date },
): { status: InstallStatus; behind_by: number | null } {
  if (on.cloud) return { status: "cloud", behind_by: null };
  if (on.version === "") return { status: "unrecorded", behind_by: null };
  const version = parseVersion(on.version);
  const newer = version && newest ? newest.ladder.filter((rung) => against(version, rung.version) < 0) : null;
  const behind_by = newer ? newer.length : null;
  const since = (time: string) => (options.now.getTime() - Date.parse(time)) / DAY_MS;
  if (since(lastActive) > options.inactiveDays) return { status: "inactive", behind_by };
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
  const { sql, params } = where(viewer, filters);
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
