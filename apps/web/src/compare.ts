import type { OutcomeAge, PullOutcomesAt, PullOutcomesCi } from "@sessionly/schema";
import { MIN_PULLS } from "./pull.ts";

/**
 * Two groups of merged pull requests set side by side: shares of pull
 * requests, each with its 95% interval, and how the two compare. Pull
 * requests, not lines or commits, are what is counted: the lines and
 * commits of one pull request go together, so an interval on them would be
 * far too narrow. The groups must be apart (single-agent pull requests
 * only), or one pull request is in both and no interval holds.
 */

/** The normal quantile for a two-sided 95% interval. */
const Z = 1.959963984540054;

/**
 * Wilson's 95% interval for k of n (`[low, high]`), or null with none to go
 * by. Unlike k/n ± 1.96·se, it stays within 0 to 1 and says something at 0 of n.
 */
export function wilson(k: number, n: number): [number, number] | null {
  if (n <= 0) return null;
  const p = k / n;
  const z2 = Z * Z;
  const d = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / d;
  const half = (Z / d) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return [k === 0 ? 0 : Math.max(0, centre - half), k === n ? 1 : Math.min(1, centre + half)];
}

/**
 * A 95% interval for the ratio of two shares, k1/n1 over k2/n2, from their
 * Wilson intervals (MOVER-R, Zou and Donner 2008). Infinite above when the
 * second is 0 of n2.
 */
export function ratioInterval(k1: number, n1: number, k2: number, n2: number): [number, number] | null {
  const one = wilson(k1, n1);
  const two = wilson(k2, n2);
  if (!one || !two) return null;
  const [l1, u1] = one;
  const [l2, u2] = two;
  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const low = k1 === 0 ? 0 : (p1 * p2 - Math.sqrt(Math.max(0, (p1 * p2) ** 2 - l1 * u2 * (2 * p1 - l1) * (2 * p2 - u2)))) / (u2 * (2 * p2 - u2));
  const high = k2 === 0 ? Infinity : (p1 * p2 + Math.sqrt(Math.max(0, (p1 * p2) ** 2 - u1 * l2 * (2 * p1 - u1) * (2 * p2 - l2)))) / (l2 * (2 * p2 - l2));
  return [low, high];
}

/** A 95% interval for the difference of two shares, k1/n1 − k2/n2, from their Wilson intervals (Newcombe's hybrid). */
export function differenceInterval(k1: number, n1: number, k2: number, n2: number): [number, number] | null {
  const one = wilson(k1, n1);
  const two = wilson(k2, n2);
  if (!one || !two) return null;
  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const d = p1 - p2;
  return [d - Math.sqrt((p1 - one[0]) ** 2 + (two[1] - p2) ** 2), d + Math.sqrt((one[1] - p1) ** 2 + (p2 - two[0]) ** 2)];
}

/** One side of a comparison: its name, and k of its n pull requests. */
export interface Side {
  name: string;
  k: number;
  n: number;
}

/** What a comparison says (`text`), and the same in words for a screen reader or a hover (`label`). */
export interface Comparison {
  text: string;
  label: string;
}

const percent = (p: number) => `${Math.round(p * 100)}%`;
const times = (r: number) => (r >= 10 ? r.toFixed(0) : r.toFixed(1));
const points = (d: number) => `${d > 0 ? "+" : d < 0 ? "−" : ""}${Math.abs(Math.round(d * 100))}`;

/** A share with its interval: "12% (5 of 41, 5–26%)"; a dash with none. */
export function shareText(k: number, n: number): string {
  const interval = wilson(k, n);
  if (!interval) return "–";
  return `${percent(k / n)} (${k} of ${n}, ${Math.round(interval[0] * 100)}–${percent(interval[1])})`;
}

/**
 * How two shares compare, in this order: either side below `MIN_PULLS` is
 * too few to compare; neither had any; one had none (the difference, in
 * points, with its interval); else the ratio of the first to the second
 * with its interval, said as a difference only when the interval leaves 1
 * out. Always with the interval: a ratio shown only when it is clear would
 * make every one shown look bigger than it is.
 */
export function compareShares(a: Side, b: Side): Comparison {
  if (a.n < MIN_PULLS || b.n < MIN_PULLS) {
    const few = a.n < b.n ? a : b;
    return { text: "too few to compare", label: `too few to compare: ${few.name} has ${few.n}, and ${MIN_PULLS} are needed` };
  }
  if (a.k === 0 && b.k === 0) {
    return { text: `neither had any (0 of ${a.n}, 0 of ${b.n})`, label: `neither had any: 0 of ${a.n} for ${a.name}, 0 of ${b.n} for ${b.name}` };
  }
  if (a.k === 0 || b.k === 0) {
    const [low, high] = differenceInterval(a.k, a.n, b.k, b.n)!;
    const d = a.k / a.n - b.k / b.n;
    const clear = low > 0 || high < 0;
    return {
      text: `${clear ? "" : "no clear difference: "}${points(d)} points (${points(low)} to ${points(high)})`,
      label: `${a.name} ${points(d)} percentage points against ${b.name}, 95% interval ${points(low)} to ${points(high)}${clear ? "" : ", no clear difference"}`,
    };
  }
  const [low, high] = ratioInterval(a.k, a.n, b.k, b.n)!;
  const r = a.k / a.n / (b.k / b.n);
  if (low > 1 || high < 1) {
    return {
      text: `${a.name}: ${times(r)}× ${b.name}'s (${times(low)}–${times(high)})`,
      label: `${a.name}: ${times(r)} times as often as ${b.name}, 95% interval ${times(low)} to ${times(high)}`,
    };
  }
  return {
    text: `no clear difference (${times(low)}–${times(high)}×)`,
    label: `no clear difference: ${a.name} ${times(r)} times ${b.name}'s, 95% interval ${times(low)} to ${times(high)}`,
  };
}

/** The shares set side by side, each of pull requests: what counts (`k`) of which (`n`). */
export const COMPARED: readonly { name: string; of: (at: PullOutcomesAt, ci: PullOutcomesCi | undefined) => [number, number] | null }[] = [
  { name: "Reverted", of: (at) => [at.pulls_reverted, at.pulls_reached] },
  { name: "Changed by a fix", of: (at) => (at.pulls_fixed == null ? null : [at.pulls_fixed, at.pulls_reached]) },
  { name: "Changed by a likely fix", of: (at) => (at.pulls_likely_fixed == null ? null : [at.pulls_likely_fixed, at.pulls_reached]) },
  { name: "Red on arrival", of: (_, ci) => (ci?.pulls_arrival_known == null ? null : [ci.pulls_red_on_arrival ?? 0, ci.pulls_arrival_known]) },
  { name: "Base red after merge", of: (_, ci) => (ci == null ? null : [ci.pulls_merge_failed, ci.pulls_merge_known]) },
];

/** A cell of a CSV: quoted, and one that a spreadsheet would take for a formula made plain text. */
function cell(value: string | number | null | undefined): string {
  if (value == null) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(Math.round(value * 10_000) / 10_000) : "";
  const plain = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${plain.replace(/"/g, '""')}"`;
}

/** What a CSV of the summary says of how it was made: in every row, so a row read alone still says it. */
export interface CsvAbout {
  by: string;
  repo: string | null;
  since: string | null;
  until: string | null;
  single: boolean;
  mixed: number | null;
  cohorts: Record<OutcomeAge, { from: string | null; to: string }> | null;
  generated_at: string | null;
  server_version: string | null;
}

const CSV_COLUMNS = [
  "clock", "by", "group", "age", "merged_from", "merged_to", "single_agent_only", "mixed_left_out", "repo", "since", "until",
  "pulls_reached", "pulls_total", "agent_lines",
  "pulls_reverted", "reverted_share", "reverted_low", "reverted_high",
  "pulls_fixed", "fixed_share", "fixed_low", "fixed_high", "pulls_likely_fixed",
  "fix_commits", "fix_commits_split", "likely_fix_commits", "rework_commits", "rework_commits_split", "revert_commits",
  "agent_lines_fixed", "agent_lines_reworked", "agent_lines_reverted", "agent_lines_fixed_per_1k",
  "pulls_arrival_known", "pulls_red_on_arrival", "pulls_merge_known", "pulls_merge_failed", "heads_with_ci", "heads_failed", "pulls_ci_unknown",
  "min_pulls", "generated_at", "server_version",
];

/**
 * The summary as a CSV, one row a group and age, in plain ASCII: raw
 * counts, shares and their intervals, and how it was made (the merge
 * clock, the cohort each age is of, whether single-agent pull requests
 * only, the server's version). Fix words are the Action's and are not
 * known here.
 */
export function outcomesCsv(
  rows: { key: string; ages: Record<OutcomeAge, PullOutcomesAt>; ci: PullOutcomesCi | undefined }[],
  about: CsvAbout,
): string {
  const lines = [CSV_COLUMNS.map(cell).join(",")];
  for (const row of rows) {
    for (const age of ["1d", "7d", "30d"] as OutcomeAge[]) {
      const at = row.ages[age];
      const share = (k: number | undefined, n: number) => {
        const w = k == null ? null : wilson(k, n);
        return w ? [k! / n, w[0], w[1]] : [null, null, null];
      };
      const ci = row.ci;
      lines.push(
        [
          "merge", about.by, row.key, age, about.cohorts?.[age].from ?? about.since, about.cohorts?.[age].to ?? about.until,
          about.single ? "yes" : "no", about.mixed, about.repo, about.since, about.until,
          at.pulls_reached, at.pulls_total, at.agent_lines,
          at.pulls_reverted, ...share(at.pulls_reverted, at.pulls_reached),
          at.pulls_fixed, ...share(at.pulls_fixed, at.pulls_reached), at.pulls_likely_fixed,
          at.fix_commits, at.fix_commits_split, at.likely_fix_commits, at.rework_commits, at.rework_commits_split, at.revert_commits,
          at.agent_lines_fixed, at.agent_lines_reworked, at.agent_lines_reverted, at.agent_lines > 0 ? (at.agent_lines_fixed / at.agent_lines) * 1000 : null,
          ci?.pulls_arrival_known, ci?.pulls_red_on_arrival, ci?.pulls_merge_known, ci?.pulls_merge_failed, ci?.heads_with_ci, ci?.heads_failed, ci?.pulls_ci_unknown,
          MIN_PULLS, about.generated_at, about.server_version,
        ]
          .map(cell)
          .join(","),
      );
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}
