// What needs a look on the Overview: models with no price, and spending far
// above the usual. Worked out from rows by `needsAttention`, which has no
// database to it; `attention` reads the rows.
import type { Attention, CostlyDay, CostlySession, SpendOutliers, UnpricedModel } from "@sessionly/schema";

/** A session is far above the usual at this many times the median session, */
export const SESSION_TIMES_MEDIAN = 10;
/** and at this many dollars at least. */
export const SESSION_FLOOR_USD = 25;
/** A day is far above the usual at this many times the median day, */
export const DAY_TIMES_MEDIAN = 3;
/** and at this many dollars at least. */
export const DAY_FLOOR_USD = 100;
/** The most of each that are listed. */
export const SHOWN = 5;

/** A session as the rule needs it. */
export interface CostRow {
  machine_id: string;
  source: string;
  session_id: string;
  owner_email: string;
  title: string | null;
  repo: string | null;
  /** The UTC day it is counted on. */
  day: string;
  cost_usd: number | null;
  cost_source: string | null;
  unpriced_requests: number;
  files_changed: number;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const hundredths = (n: number) => Math.round(n * 100) / 100;

/** Those of `items` at the threshold or above it, the costliest first. */
function outliers<T extends { cost_usd: number }>(
  items: T[],
  floor: number,
  times: number,
  shape: (item: T, median: number) => T,
): SpendOutliers<T> {
  const middle = median(items.map((i) => i.cost_usd));
  const threshold = middle === null ? null : Math.max(floor, times * middle);
  const over = threshold === null ? [] : items.filter((i) => i.cost_usd >= threshold).sort((a, b) => b.cost_usd - a.cost_usd);
  return {
    floor_usd: floor,
    times_median: times,
    median_usd: middle,
    threshold_usd: threshold,
    over: over.length,
    top: over.slice(0, SHOWN).map((i) => shape(i, middle!)),
  };
}

// Over a median of nothing there is no multiple to say.
const timesOf = (cost: number, middle: number) => (middle > 0 ? hundredths(cost / middle) : 0);

export function needsAttention(rows: { models: UnpricedModel[]; sessions: CostRow[] }): Attention {
  // A session with no cost figure has none to compare; a cost below nothing counts as none.
  const priced: CostlySession[] = rows.sessions
    .filter((s) => s.cost_usd !== null)
    .map((s) => ({
      machine_id: s.machine_id,
      source: s.source,
      session_id: s.session_id,
      owner_email: s.owner_email,
      title: s.title,
      repo: s.repo,
      day: s.day,
      cost_usd: Math.max(0, s.cost_usd!),
      estimated: s.cost_source !== "recorded",
      partial: s.cost_source === "partial_estimate" || s.unpriced_requests > 0,
      files_changed: s.files_changed,
      times_median: 0,
    }));
  const byDay = new Map<string, CostlyDay>();
  for (const s of priced) {
    const day = byDay.get(s.day) ?? { day: s.day, cost_usd: 0, sessions: 0, estimated: false, partial: false, times_median: 0 };
    day.cost_usd += s.cost_usd;
    day.sessions += 1;
    day.estimated ||= s.estimated;
    day.partial ||= s.partial;
    byDay.set(s.day, day);
  }
  return {
    unpriced_models: [...rows.models].sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model)),
    sessions: outliers(priced, SESSION_FLOOR_USD, SESSION_TIMES_MEDIAN, (s, m) => ({ ...s, times_median: timesOf(s.cost_usd, m) })),
    days: outliers([...byDay.values()], DAY_FLOOR_USD, DAY_TIMES_MEDIAN, (d, m) => ({
      ...d,
      cost_usd: Math.round(d.cost_usd * 1e6) / 1e6,
      times_median: timesOf(d.cost_usd, m),
    })),
  };
}
