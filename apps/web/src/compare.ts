import type { OutcomeAge, PullOutcomesAt, PullOutcomesCi, ReviewValueRow } from "@sessionly/schema";
import { count, percent } from "./format.ts";
import { MIN_PULLS, reviewerName } from "./pull.ts";

/**
 * Two groups of merged pull requests set side by side: shares of pull
 * requests, each with its 95% interval, and how the two compare. Pull
 * requests, not lines or commits, are what is counted: the lines and
 * commits of one pull request go together, so an interval on them would be
 * far too narrow. The groups must be apart (by tool or model, pull requests
 * of one only), or one pull request is in both and no interval holds.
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

/** A ratio as shown: whole from 10, to two places below it, to two figures below 0.1: "35", "1.83", "0.042". */
const times = (r: number): string => (r >= 10 ? r.toFixed(0) : r >= 0.1 ? r.toFixed(2) : r.toPrecision(2));

/** A difference in percentage points as shown: whole, to a tenth below one, never "−0": "+15", "−0.4", "0". */
function points(d: number): string {
  const p = d * 100;
  const shown = Math.abs(p) >= 1 ? Math.round(p) : Math.round(p * 10) / 10;
  if (shown === 0) return "0";
  return `${shown > 0 ? "+" : "−"}${Math.abs(shown)}`;
}

/** A share as shown, to one figure below one percent: "12%", "0.3%", "0.06%". */
const share = (p: number): string => (p > 0 && p < 0.01 ? `${Number((p * 100).toPrecision(1))}%` : percent(p));

/** A share with its interval: "12% (5 of 41, 5–26%)"; a dash with none. */
export function shareText(k: number, n: number): string {
  const interval = wilson(k, n);
  if (!interval) return "–";
  return `${share(k / n)} (${count(k)} of ${count(n)}, ${share(interval[0]).replace("%", "")}–${share(interval[1])})`;
}

/** A number as shown read back: what "clear" is decided on, so a bound shown as 1.00 or 0 is never called clear. */
const back = (shown: string): number => Number(shown.replace("−", "-"));

/**
 * How two shares compare, in this order: either side below `MIN_PULLS` is
 * too few to compare; neither had any; one had none (the difference, in
 * points, with its interval); else the ratio of the first to the second
 * with its interval, said as a difference only when the interval leaves 1
 * out. Always with the interval: a ratio shown only when it is clear would
 * make every one shown look bigger than it is. Clear or not is decided on the
 * bounds as shown, so the words never say a difference that the interval
 * beside them, rounded, takes back.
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
    const [low, high] = differenceInterval(a.k, a.n, b.k, b.n)!.map(points);
    const d = points(a.k / a.n - b.k / b.n);
    const clear = back(low!) > 0 || back(high!) < 0;
    return {
      text: `${clear ? "" : "no clear difference: "}${d} points (${low} to ${high})`,
      label: `${a.name} ${d} percentage points against ${b.name}, 95% interval ${low} to ${high}${clear ? "" : ", no clear difference"}`,
    };
  }
  const [low, high] = ratioInterval(a.k, a.n, b.k, b.n)!.map(times);
  const r = times(a.k / a.n / (b.k / b.n));
  if (back(low!) > 1 || back(high!) < 1) {
    return {
      text: `${a.name}: ${r}× ${b.name}'s (${low}–${high})`,
      label: `${a.name}: ${r} times as often as ${b.name}, 95% interval ${low} to ${high}`,
    };
  }
  return {
    text: `no clear difference (${low}–${high}×)`,
    label: `no clear difference: ${a.name} ${r} times ${b.name}'s, 95% interval ${low} to ${high}`,
  };
}

/**
 * The shares set side by side, each of pull requests: what counts (`k`) of
 * which (`n`). Those of CI (`period`) are of the pull requests merged in the
 * period, not of an age's: CI has no age.
 */
export const COMPARED: readonly {
  name: string;
  csv: string;
  period: boolean;
  of: (at: PullOutcomesAt, ci: PullOutcomesCi | undefined) => [number, number] | null;
}[] = [
  { name: "Reverted", csv: "reverted", period: false, of: (at) => [at.pulls_reverted, at.pulls_reached] },
  { name: "Changed by a fix", csv: "fixed", period: false, of: (at) => (at.pulls_fixed == null ? null : [at.pulls_fixed, at.pulls_reached]) },
  { name: "Changed by a likely fix", csv: "likely_fixed", period: false, of: (at) => (at.pulls_likely_fixed == null ? null : [at.pulls_likely_fixed, at.pulls_reached]) },
  { name: "Red on arrival", csv: "red_on_arrival", period: true, of: (_, ci) => (ci?.pulls_arrival_known == null ? null : [ci.pulls_red_on_arrival ?? 0, ci.pulls_arrival_known]) },
  { name: "Base red after merge", csv: "base_red", period: true, of: (_, ci) => (ci == null ? null : [ci.pulls_merge_failed, ci.pulls_merge_known]) },
];

/**
 * A cell of a CSV: quoted; one that a spreadsheet would take for a formula
 * made plain text; and in ASCII, any other character written as `\u` and its
 * code ("gr\u00f6\u00dfer"), so the file is ASCII whatever a name has in it.
 */
export function cell(value: string | number | null | undefined): string {
  if (value == null) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(Math.round(value * 10_000) / 10_000) : "";
  const plain = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  const ascii = plain.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `"${ascii.replace(/"/g, '""')}"`;
}

/** What a CSV of the summary says of how it was made: in every row, so a row read alone still says it. */
export interface CsvAbout {
  by: string;
  repo: string | null;
  since: string | null;
  until: string | null;
  /** Whether pull requests with lines of more than one group were left out (`single`), so that two groups are apart. */
  oneGroupOnly: boolean;
  cohorts: Record<OutcomeAge, { from: string | null; to: string }> | null;
  generated_at: string | null;
  server_version: string | null;
}

const AGES: readonly OutcomeAge[] = ["1d", "7d", "30d"];

const CSV_COLUMNS = [
  "clock", "by", "row", "group", "age", "merged_from", "merged_to", "ci_merged_from", "ci_merged_to",
  "one_group_only", "mixed_left_out", "ci_mixed_left_out", "repo",
  "pulls_reached", "pulls_total", "agent_lines",
  ...COMPARED.flatMap((c) => [`${c.csv}_k`, `${c.csv}_n`, `${c.csv}_share`, `${c.csv}_low`, `${c.csv}_high`]),
  "fix_commits", "fix_commits_split", "likely_fix_commits", "rework_commits", "rework_commits_split", "revert_commits",
  "agent_lines_fixed", "agent_lines_reworked", "agent_lines_reverted", "agent_lines_fixed_per_1k",
  "heads_with_ci", "heads_failed", "sessions_with_ci", "red_on_arrival_sessions", "sessions_fixed", "pulls_ci_unknown",
  "min_pulls", "generated_at", "server_version",
];

/**
 * The summary as a CSV, one row a group (or the total, `row` "total") and
 * age, in plain ASCII: raw counts, each compared share with its 95%
 * interval, and how it was made: the merge clock, the days each age's pull
 * requests were merged and those CI is of (the period), whether pull
 * requests of more than one group were left out and how many, the server's
 * version. A group with nothing at an age has a row of blanks for it. The
 * fix words are the Action's and are not known here.
 */
export function outcomesCsv(
  rows: { key: string | null; ages: Partial<Record<OutcomeAge, PullOutcomesAt>>; ci: PullOutcomesCi | undefined }[],
  about: CsvAbout,
): string {
  const total = rows.find((r) => r.key === null);
  const lines = [CSV_COLUMNS.map(cell).join(",")];
  for (const row of rows) {
    for (const age of AGES) {
      const at = row.ages[age];
      const ci = row.ci;
      const shares = COMPARED.flatMap((c) => {
        const kn = at ? c.of(at, ci) : null;
        const w = kn ? wilson(kn[0], kn[1]) : null;
        return kn ? [kn[0], kn[1], w ? kn[0] / kn[1] : null, w?.[0], w?.[1]] : [null, null, null, null, null];
      });
      lines.push(
        [
          "merge", about.by, row.key === null ? "total" : "group", row.key ?? "", age,
          about.cohorts?.[age].from ?? about.since, about.cohorts?.[age].to ?? about.until, about.since, about.until,
          about.oneGroupOnly ? "yes" : "no",
          about.oneGroupOnly ? (total?.ages[age]?.pulls_mixed ?? null) : null,
          about.oneGroupOnly ? (total?.ci?.pulls_mixed ?? null) : null,
          about.repo,
          at?.pulls_reached, at?.pulls_total, at?.agent_lines,
          ...shares,
          at?.fix_commits, at?.fix_commits_split, at?.likely_fix_commits, at?.rework_commits, at?.rework_commits_split, at?.revert_commits,
          at?.agent_lines_fixed, at?.agent_lines_reworked, at?.agent_lines_reverted, at && at.agent_lines > 0 ? (at.agent_lines_fixed / at.agent_lines) * 1000 : null,
          ci?.heads_with_ci, ci?.heads_failed, ci?.sessions_with_ci, ci?.red_on_arrival_sessions, at?.sessions_fixed, ci?.pulls_ci_unknown,
          MIN_PULLS, about.generated_at, about.server_version,
        ]
          .map(cell)
          .join(","),
      );
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** A sum of dollars in a CSV: to the millionth the server keeps, where `cell` keeps four places. Empty for none. */
const dollarCell = (usd: number | null): string => (usd == null || !Number.isFinite(usd) ? "" : String(Math.round(usd * 1e6) / 1e6));

/**
 * The review value table as a CSV, one row a reviewer, with the filter it
 * was read under in every row. Followed by a change counts the bot's own
 * suggestions applied, as the table does, and those are a column too. Not
 * known is an empty cell, never 0, and so are followed and unchanged when
 * none of a row's outcomes is known.
 */
export function reviewValueCsv(rows: ReviewValueRow[], about: { repo: string; since: string; state: string }): string {
  const columns = [
    "reviewer", "kind", "command", "effort", "repo", "since", "state", "pull_requests", "comments_or_findings",
    "followed_by_a_change", "applied_suggestions", "unchanged", "not_known", "rounds_alone",
    "cost_usd", "cost_is_floor", "cost_per_reviewed_pull_request_usd", "cost_per_pull_request_opened_that_month_usd", "cost_per_change_usd",
    "price_entered", "too_few",
  ];
  const lines = [columns.map(cell).join(",")];
  for (const r of rows) {
    const who = r.reviewer;
    const items = r.items_known;
    const anyKnown = r.changed + r.applied_suggestions + r.unchanged > 0 || r.unknown === 0;
    const roundsKnown = r.rounds_alone != null && (r.pulls_with_rounds_known ?? r.pulls) > 0;
    lines.push(
      [
        ...[
          reviewerName(r), who.kind, who.kind === "local" ? who.command : "", who.kind === "local" ? (who.effort ?? "") : "",
          about.repo, about.since, about.state, r.pulls, items ? r.items : null,
          items && anyKnown ? r.changed + r.applied_suggestions : null, who.kind === "bot" && anyKnown ? r.applied_suggestions : null,
          items && anyKnown ? r.unchanged : null, items ? r.unknown : null, roundsKnown ? r.rounds_alone : null,
        ].map(cell),
        dollarCell(r.cost_usd),
        cell(r.cost_usd == null ? null : r.cost_is_floor ? "yes" : "no"),
        ...[r.cost_per_reviewed_pull_usd, r.cost_per_month_pull_usd, r.cost_per_change_usd].map(dollarCell),
        ...[r.price_since, r.too_few ? "yes" : "no"].map(cell),
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}
