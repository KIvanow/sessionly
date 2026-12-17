// What the Versions page shows of an inventory, worked out apart from the
// page so that it can be tested: no React here.
import type { Inventory, InventoryInstall, InventoryMachine, VersionEvent, VersionTimeline } from "@sessionly/schema";

const DAY_MS = 86_400_000;

/** The periods the page offers. */
export const PERIODS = ["7", "30", "90", "all"] as const;
export type Period = (typeof PERIODS)[number];
/** Longer than the Overview's: what is newest should not shrink with a week. */
export const DEFAULT_PERIOD: Period = "30";

/** Whether the timeline of a period has a column a day, not a week. */
export const byDay = (period: Period): boolean => period === "7" || period === "30";

/** `since` for a period, rounded to the hour so that the same period gives the same request. */
export function periodSince(period: string, now = Date.now()): string | undefined {
  const days = Number(period);
  if (!Number.isFinite(days)) return undefined;
  return new Date(Math.floor(now / 3_600_000) * 3_600_000 - days * DAY_MS).toISOString();
}

/** A machine as it is named on the page: its token's name, else the start of its id, which is no name of it, or `Cloud`. */
export function shortMachine(
  machine: Pick<InventoryMachine, "machine_id" | "runtime" | "name">,
  machines: readonly Pick<InventoryMachine, "machine_id" | "runtime" | "name">[] = [],
): string {
  if (machine.runtime === "cloud") return "Cloud";
  const id = machine.machine_id.slice(0, 8);
  if (machine.name == null) return id;
  // Another machine of the same name: the start of the id tells them apart.
  const same = machines.some((m) => m.runtime !== "cloud" && m.name === machine.name && m.machine_id !== machine.machine_id);
  return same ? `${machine.name} (${id})` : machine.name;
}

/** The machine a version change was on, named as the machines table names it. Changes are of people's machines alone. */
export function changeMachine(event: Pick<VersionEvent, "owner_email" | "machine_id">, machines: InventoryMachine[]): string {
  const machine = machines.find((m) => m.runtime !== "cloud" && m.owner_email === event.owner_email && m.machine_id === event.machine_id);
  return shortMachine(machine ?? { machine_id: event.machine_id, runtime: null, name: null }, machines);
}

/** How long ago, in days: `today`, `yesterday`, `3 days ago`. A time ahead of now is today. */
export function relative(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "–";
  const days = Math.max(0, Math.floor((now - then) / DAY_MS));
  return days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}

/** What an agent's standing on a machine is called. Never a number alone, nor `latest`. */
export function statusText(install: Pick<InventoryInstall, "status" | "behind_by">): string {
  switch (install.status) {
    case "current":
      return "current";
    case "behind":
      return install.behind_by ? `behind by ${install.behind_by}` : "behind";
    case "inactive":
      return "inactive";
    case "unknown_order":
      return "not comparable";
    case "unrecorded":
      return "not recorded";
    case "cloud":
      return "cloud";
  }
}

/** What a standing means, for whoever points at it. */
export function statusWhy(install: Pick<InventoryInstall, "status" | "behind_by">, inventory: Pick<Inventory, "grace_days" | "inactive_days">): string {
  switch (install.status) {
    case "current":
      return `On the newest version seen here, or one newer than it has been seen for less than ${inventory.grace_days} days.`;
    case "behind":
      return `${install.behind_by === 1 ? "A newer version has" : "Newer versions have"} been seen here for ${inventory.grace_days} days or more.`;
    case "inactive":
      return `No session here in ${inventory.inactive_days} days.`;
    case "unknown_order":
      return "Its version cannot be put in order with the others.";
    case "unrecorded":
      return "No session here recorded a version.";
    case "cloud":
      return "Run by a platform, which chooses the version.";
  }
}

/** The figures at the top of the page. */
export function headline(inventory: Inventory): { agents: number; people: number; machines: number; behind: number; unrecorded: number } {
  const local = inventory.machines.filter((m) => m.runtime !== "cloud");
  return {
    agents: inventory.agents.length,
    people: new Set(inventory.machines.map((m) => m.owner_email)).size,
    machines: local.length,
    behind: inventory.machines.reduce((n, m) => n + m.agents.filter((a) => a.status === "behind").length, 0),
    unrecorded: inventory.agents.reduce((n, a) => n + a.unversioned_sessions, 0),
  };
}

/** How many sessions of an agent there are: those on its versions and those that name none. */
export function agentSessions(agent: Inventory["agents"][number]): number {
  return agent.versions.reduce((n, v) => n + v.sessions, agent.unversioned_sessions);
}

/** The agents the machines table has a column for: the one with the most sessions first, then by name. */
export function agentColumns(inventory: Inventory): string[] {
  return [...inventory.agents]
    .sort((a, b) => agentSessions(b) - agentSessions(a) || (a.agent < b.agent ? -1 : 1))
    .map((a) => a.agent);
}

/** The agent on a machine, or null where it has no session there. */
export function installOf(machine: InventoryMachine, agent: string): InventoryInstall | null {
  return machine.agents.find((a) => a.agent === agent) ?? null;
}

/** The machines with an agent on a version, as the table is narrowed to one; all of them for no choice. */
export function machinesOn(machines: InventoryMachine[], chosen: { agent: string; version: string } | null): InventoryMachine[] {
  if (!chosen) return machines;
  return machines.filter((m) => m.agents.some((a) => a.agent === chosen.agent && a.version === chosen.version));
}

/** What the timeline counts in a column. */
export type Measure = "people" | "sessions";

/** One part of a column: a version, the versions not shown apart (older ones, and any that cannot be put in order), or sessions that name none. */
export interface Layer {
  /** What it is called in the legend and the table. */
  name: string;
  kind: "version" | "older" | "unrecorded";
}

export interface Column {
  /** The day it starts on, `2026-11-09`. */
  start: string;
  /** One figure for each layer, in their order. */
  values: number[];
  total: number;
}

/** Versions shown apart in the chart; of sessions the rest are one layer, of people they are left out, so that the legend stays readable. */
export const LAYERS_APART = 4;

/**
 * Whole numbers from 0 up to at least `max`, a few of them, for an axis of
 * counts: [0, 1, 2], [0, 5, 10], [0, 20, 40, 60]. No step is less than one:
 * a count has no half.
 */
export function countTicks(max: number, target = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const rough = max / target;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, rough)));
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= rough)!);
  const out: number[] = [];
  for (let v = 0; v < max + step; v += step) out.push(v);
  return out;
}

/**
 * An agent's timeline as columns: every day or week from the first to the
 * last with a session, those with none too, so that a gap is seen as one.
 * The layers are the agent's versions (`ladder`, newest first, then any it
 * does not have), then sessions that name no version; only those with
 * something in them. No more than `apart` versions are layers of their own.
 * Of sessions, the rest are one layer, their sessions added up. Of people
 * they are left out, and how many is `left`: the server counts people by
 * version, and someone who ran two of them would be two in a layer of both.
 * So a person is counted in each version they ran that day or week, and in
 * no layer twice.
 */
export function timelineColumns(
  timeline: VersionTimeline,
  agent: string,
  ladder: string[],
  measure: Measure,
  apart = LAYERS_APART,
): { layers: Layer[]; columns: Column[]; left: number } {
  const step = (timeline.bucket === "week" ? 7 : 1) * DAY_MS;
  const named = [...ladder];
  for (const bucket of timeline.buckets) {
    for (const v of bucket.versions) if (v.agent === agent && v.version !== null && !named.includes(v.version)) named.push(v.version);
  }
  const own = named.slice(0, apart);
  const all: Layer[] = [
    ...own.map((name): Layer => ({ name, kind: "version" })),
    { name: "other versions", kind: "older" },
    { name: "not recorded", kind: "unrecorded" },
  ];
  const at = new Map(own.map((name, i) => [name, i]));
  // -1: left out, as a version of people that is not a layer of its own is.
  const layerOf = (version: string | null) =>
    version === null ? all.length - 1 : (at.get(version) ?? (measure === "people" ? -1 : all.length - 2));
  const left = new Set<string>();
  const filled = new Map<number, number[]>();
  for (const bucket of timeline.buckets) {
    const at = Date.parse(`${bucket.start}T00:00:00Z`);
    const mine = bucket.versions.filter((v) => v.agent === agent);
    if (Number.isNaN(at) || mine.length === 0) continue;
    const values = filled.get(at) ?? all.map(() => 0);
    for (const v of mine) {
      const layer = layerOf(v.version);
      if (layer >= 0) values[layer]! += v[measure];
      else if (v[measure] > 0) left.add(v.version!);
    }
    filled.set(at, values);
  }
  if (filled.size === 0) return { layers: [], columns: [], left: 0 };
  const times = [...filled.keys()].sort((a, b) => a - b);
  const used = all.map((_, i) => [...filled.values()].some((values) => values[i]! > 0));
  const columns: Column[] = [];
  for (let t = times[0]!; t <= times[times.length - 1]!; t += step) {
    const values = (filled.get(t) ?? all.map(() => 0)).filter((_, i) => used[i]);
    columns.push({ start: new Date(t).toISOString().slice(0, 10), values, total: values.reduce((n, v) => n + v, 0) });
  }
  return { layers: all.filter((_, i) => used[i]), columns, left: left.size };
}
