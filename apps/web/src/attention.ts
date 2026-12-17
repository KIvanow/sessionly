// What the Needs attention section says. Pure functions, tested in test/.
import type { Attention, CostlyDay, SpendOutliers } from "@sessionly/schema";
import { cost, count, usd } from "./format.ts";

/** Whether there is anything to show: with nothing, the section is left out. */
export function hasAttention(a: Attention): boolean {
  return a.unpriced_models.length > 0 || a.sessions.over > 0 || a.days.over > 0;
}

/**
 * What was loaded, only where it was loaded for `path`: while another
 * scope's loads, the last one's is kept, and is not this one's.
 */
export function current<T>(loaded: { data: T | null; dataPath: string | null }, path: string): T | null {
  return loaded.dataPath === path ? loaded.data : null;
}

/**
 * Where a costly day leads. Picking a day shows the sessions that started on
 * it, so a day spent on only by sessions that started before leads to the one
 * that spent the most, and says so; any other is picked, as on the chart.
 */
export function dayLink(d: Pick<CostlyDay, "sessions" | "started" | "top_session">): { session: CostlyDay["top_session"]; note: string | null } {
  if (d.started > 0 || !d.top_session) return { session: null, note: null };
  const note =
    d.sessions > 1
      ? `spent by ${count(d.sessions)} sessions that started on earlier days: this one spent the most`
      : "spent by a session that started on an earlier day";
  return { session: d.top_session, note };
}

/** What the section says in its place when it could not be loaded. */
export function attentionFailed(error: string): string {
  return `Needs attention could not be loaded: ${error}`;
}

/** When a session, or a day, is listed, with the figures it was worked out from here. */
export function spendRule(rule: SpendOutliers<unknown>, what: "session" | "day"): string {
  const said = `A ${what} is listed when it cost at least ${rule.times_median} times the median ${what} here`;
  if (rule.median_usd === null || rule.threshold_usd === null) return `${said}, and at least ${usd(rule.floor_usd)}.`;
  return `${said} (${usd(rule.median_usd)}), and at least ${usd(rule.floor_usd)}: from ${usd(rule.threshold_usd)}.`;
}

/** 263.71 -> "264× the median", 3.25 -> "3.3× the median". */
export function timesMedian(times: number): string {
  if (!(times > 0)) return "";
  return `${times >= 10 ? Math.round(times) : Number(times.toFixed(1))}× the median`;
}

/**
 * The cost, marked `~` where it is an estimate and "at least" where it leaves
 * requests out (as `cost` in format.ts marks one), and what else to know of it.
 */
export function costMark(item: { cost_usd: number; estimated: boolean; partial: boolean }): { cost: string; note: string } {
  const notes = [item.estimated && "estimate", item.partial && "some requests have no price"].filter(Boolean);
  return { cost: cost(item.cost_usd, item.estimated ? "estimate" : "recorded", usd, item.partial), note: notes.join("; ") };
}

/** Those over the threshold that are not in the list. */
export function notListed(over: number, shown: number, what: "session" | "day"): string {
  const more = over - shown;
  if (more <= 0) return "";
  return `${count(more)} more ${more === 1 ? `${what} is` : `${what}s are`} over it.`;
}
