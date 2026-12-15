// What the Compare page shows of a comparison, and what it asks for, worked
// out apart from the page so that it can be tested: no React here.
import { MIN_N, sizeCuts, type Compare, type CompareBy, type CompareGroup, type CompareStat } from "@sessionly/schema";
import { query } from "./api.ts";
import { count, modelName, toolName } from "./format.ts";
import { periodSince } from "./versions.ts";

/** The periods the page offers. Longer than the Overview's by default: a comparison needs sessions. */
export const PERIODS = ["7", "30", "90", "all"] as const;
export type Period = (typeof PERIODS)[number];

/** The ages lines are counted as kept at. */
export const AGES = ["1d", "7d", "30d"] as const;
export type Age = (typeof AGES)[number];

export const GROUPINGS = ["tool", "tool_model", "tool_version"] as const satisfies readonly CompareBy[];

/** What the page is set to: kept in its address, so that a link to it keeps them. */
export interface Settings {
  period: Period;
  /** One person exactly, or "" for everyone. */
  user: string;
  /** One repository exactly, or "" for all. */
  repo: string;
  /** Where sessions ran: "local", "cloud", or "" for both. */
  where: "" | "local" | "cloud";
  /** The agents compared; none for every one there is. */
  tools: string[];
  /** Lines added, from and to below: how large the work was. */
  lines_min: number | null;
  lines_max: number | null;
  by: CompareBy;
  age: Age;
  /** Only people, or repositories, with sessions of two or more of the agents. */
  common_users: boolean;
  common_repos: boolean;
}

export const DEFAULTS: Settings = {
  period: "90",
  user: "",
  repo: "",
  where: "",
  tools: [],
  lines_min: null,
  lines_max: null,
  by: "tool",
  age: "7d",
  common_users: false,
  common_repos: false,
};

const lines = (value: string | null): number | null => (value !== null && /^[0-9]{1,15}$/.test(value) ? Number(value) : null);

/** The settings in the page's address (what is after its `?`), each that is not one the page has as its default. */
export function settingsFrom(search: string): Settings {
  const p = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const oneOf = <T extends string>(value: string | null, list: readonly T[], fallback: T): T =>
    list.includes(value as T) ? (value as T) : fallback;
  return {
    period: oneOf(p.get("period"), PERIODS, DEFAULTS.period),
    user: p.get("user") ?? "",
    repo: p.get("repo") ?? "",
    where: oneOf(p.get("ran"), ["", "local", "cloud"], ""),
    tools: [...new Set((p.get("tools") ?? "").split(",").filter(Boolean))],
    lines_min: lines(p.get("lines_min")),
    lines_max: lines(p.get("lines_max")),
    by: oneOf(p.get("by"), GROUPINGS, DEFAULTS.by),
    age: oneOf(p.get("age"), AGES, DEFAULTS.age),
    common_users: p.get("common_users") === "true",
    common_repos: p.get("common_repos") === "true",
  };
}

/** The settings for the page's address: those that are not the default, and nothing else. */
export function settingsQuery(s: Settings): string {
  return query({
    period: s.period === DEFAULTS.period ? undefined : s.period,
    user: s.user,
    repo: s.repo,
    ran: s.where,
    tools: s.tools.join(","),
    lines_min: s.lines_min ?? undefined,
    lines_max: s.lines_max ?? undefined,
    by: s.by === DEFAULTS.by ? undefined : s.by,
    age: s.age === DEFAULTS.age ? undefined : s.age,
    common_users: s.common_users ? "true" : undefined,
    common_repos: s.common_repos ? "true" : undefined,
  });
}

/** What the server is asked: `since` rounded to the hour, so that the same settings ask the same. */
export function requestOf(s: Settings, now = Date.now()): string {
  return `/compare${query({
    since: periodSince(s.period, now),
    user_is: s.user,
    repo_is: s.repo,
    runtime: s.where,
    tools: s.tools.join(","),
    lines_min: s.lines_min ?? undefined,
    lines_max: s.lines_max ?? undefined,
    by: s.by === DEFAULTS.by ? undefined : s.by,
    age: s.age === DEFAULTS.age ? undefined : s.age,
    common_users: s.common_users ? "true" : undefined,
    common_repos: s.common_repos ? "true" : undefined,
  })}`;
}

/** Task sizes by the sessions' own thirds: smaller than two thirds of them, between, larger. Not lines anyone chose. */
export type Size = "any" | "small" | "medium" | "large";
const SIZES: Size[] = ["any", "small", "medium", "large"];

/** Where the sizes part, in whole lines: the rule the server counts each size by. */
export const cuts = sizeCuts;

/** A size as the page names it: the lines it is, to below the next cut as the filter is (17 to 39 where large begins at 40). */
export function sizeName(size: Size, tertiles: [number, number]): string {
  const [low, high] = cuts(tertiles);
  if (size === "any") return "Any size";
  if (size === "small") return low === 2 ? "Small: 1 line" : `Small: under ${count(low)} lines`;
  if (size === "medium") return high - low === 1 ? `Medium: ${count(low)} lines` : `Medium: ${count(low)} to ${count(high - 1)} lines`;
  return `Large: ${count(high)} lines or more`;
}

/**
 * The lines a size is, from the tertiles: from (`lines_min`) and to below
 * (`lines_max`). Lines are whole, so fewer than 16.7 is below 17.
 */
export function sizeBounds(size: Size, tertiles: [number, number] | null): { lines_min: number | null; lines_max: number | null } {
  if (size === "any" || !tertiles) return { lines_min: null, lines_max: null };
  const [low, high] = cuts(tertiles);
  // From one line: a session that added none is no task of a size, and the thirds are of those that added some.
  if (size === "small") return { lines_min: 1, lines_max: low };
  if (size === "medium") return { lines_min: low, lines_max: high };
  return { lines_min: high, lines_max: null };
}

/**
 * The sizes there are to choose: the ones that hold a session, by the
 * server's count of each (`counts`: small, medium, large), and the one
 * `chosen`, whatever it holds. Sessions that added exactly as many lines are
 * all on one side of a cut, so a third can hold none, and choosing it would
 * compare nothing. Never medium where the two cuts are the same whole line:
 * from a number to below it is no range at all.
 */
export function sizesOf(tertiles: [number, number] | null, counts?: [number, number, number] | null, chosen?: Size | null): Size[] {
  if (!tertiles) return ["any"];
  const [low, high] = cuts(tertiles);
  const holds: Record<Size, boolean> = {
    any: true,
    small: !counts || counts[0] > 0,
    medium: low < high && (!counts || counts[1] > 0),
    large: !counts || counts[2] > 0,
  };
  return SIZES.filter((size) => holds[size] || (size === chosen && (size !== "medium" || low < high)));
}

/** Which size the settings' lines are, or null for lines of no size (set by hand, or of other tertiles). */
export function sizeOf(s: Pick<Settings, "lines_min" | "lines_max">, tertiles: [number, number] | null): Size | null {
  // By the lines alone, whatever holds a session: a size chosen stays the one shown when what is compared changes.
  return sizesOf(tertiles).find((size) => {
    const b = sizeBounds(size, tertiles);
    return b.lines_min === s.lines_min && b.lines_max === s.lines_max;
  }) ?? null;
}

/**
 * The agents chosen, of those there are: none chosen is every one. One chosen
 * in another period, or in an address, that has no session here is none, and
 * fewer than two left are every one: one alone is compared with nothing.
 */
export function chosenOf(chosen: string[], present: string[]): string[] {
  const here = present.filter((t) => chosen.includes(t));
  return here.length >= 2 ? here : present;
}

/**
 * The settings put right for the agents an answer has, or null where they
 * hold: the agents chosen as `chosenOf` has them, so that what is asked is
 * what the chips show; and with one agent, no control that needs two, which
 * is then not on the page to be turned off. With no agent, nothing: there is
 * nothing to tell them by.
 */
export function fitted(s: Pick<Settings, "tools" | "common_users" | "common_repos">, present: string[]): Partial<Settings> | null {
  if (present.length === 0) return null;
  const change: Partial<Settings> = {};
  const chosen = chosenOf(s.tools, present);
  const tools = chosen.length === present.length ? [] : chosen;
  if (tools.join(",") !== s.tools.join(",")) change.tools = tools;
  if (present.length < 2 && (s.common_users || s.common_repos)) Object.assign(change, { common_users: false, common_repos: false });
  return Object.keys(change).length ? change : null;
}

/** The agents chosen with one more or one fewer: none chosen is every one there is. Never fewer than two. */
export function toggleTool(chosen: string[], present: string[], tool: string): string[] {
  const now = chosenOf(chosen, present);
  const next = now.includes(tool) ? now.filter((t) => t !== tool) : [...now, tool];
  if (next.length < 2) return chosen;
  // All of them again is none chosen: an agent that starts being used is then in it.
  return present.every((t) => next.includes(t)) ? [] : present.filter((t) => next.includes(t));
}

/** A row's name: the agent, and the model or version it is of. Never a version where none was recorded. */
export function groupName(g: Pick<CompareGroup, "tool" | "model" | "version">, by: CompareBy): string {
  if (by === "tool_model") return `${toolName(g.tool)} · ${g.model ? modelName(g.model) : "model not recorded"}`;
  if (by === "tool_version") return `${toolName(g.tool)} ${g.version ?? "· version not recorded"}`;
  return toolName(g.tool);
}

/** A figure as a cell shows it: the value, its median, how many it is over, and what that means. */
export interface Cell {
  text: string;
  /** "median $0.42", or empty where there is none to show. */
  median: string;
  /** "n=42", and why there is no value where there is none. */
  under: string;
  /** "low sample" below `LOW_N`; empty otherwise. */
  marker: string;
  title: string;
}

/**
 * A figure for a cell. Below the least a figure is shown at, a dash and
 * "too few", never a number. With no median, `median` is empty (a figure that
 * is a sum has none).
 */
export function statCell(stat: CompareStat, show: (n: number) => string, withMedian = true): Cell {
  if (stat.status === "insufficient") {
    return {
      text: "–",
      median: "",
      under: `n=${stat.n} · too few`,
      marker: "",
      title: `Not shown below ${MIN_N}: too few to say anything.`,
    };
  }
  if (stat.value === null) return { text: "–", median: "", under: `n=${stat.n}`, marker: "", title: "Nothing to work it out from." };
  const spread = stat.p25 !== null && stat.p75 !== null ? `The middle half of sessions: ${show(stat.p25)} to ${show(stat.p75)}.` : "";
  return {
    text: show(stat.value),
    median: withMedian && stat.median !== null ? `median ${show(stat.median)}` : "",
    under: `n=${stat.n}`,
    marker: stat.status === "low" ? "low sample" : "",
    title: spread,
  };
}

/**
 * Whether the mean (or pooled share) is outside the middle half of the
 * sessions: then a few large ones drive it, and the median says more.
 */
export function skewed(stat: CompareStat): boolean {
  if (stat.value === null || stat.p25 === null || stat.p75 === null) return false;
  return stat.value < stat.p25 || stat.value > stat.p75;
}

/** Where a group's costs are from: the agents' own figures, estimates at list prices, both, or none. */
export function costBasis(g: Pick<CompareGroup["sessions"], "cost_basis">): "recorded" | "estimated" | "mixed" | "none" {
  const { recorded, estimated } = g.cost_basis;
  if (recorded > 0 && estimated > 0) return "mixed";
  if (recorded > 0) return "recorded";
  if (estimated > 0) return "estimated";
  return "none";
}

/** Whether two groups or more have enough sessions for a figure: with fewer, there is nothing yet to set side by side. */
export function enoughToCompare(c: Pick<Compare, "groups">): boolean {
  return c.groups.filter((g) => g.sessions.sessions >= MIN_N).length >= 2;
}
