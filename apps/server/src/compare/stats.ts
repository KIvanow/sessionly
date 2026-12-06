// A figure of the comparison as it is answered: with its sample size, and
// with nothing of it below the least the dashboard shows.
import { statusOf, type CompareStat } from "@sessionly/schema";

/** A number from the database, or null for none, or for one that is no number (a share of nothing). */
const finite = (value: unknown): number | null => {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * A figure over `n` observations: its value (a mean, or a pooled share) and
 * the quartiles of each one's own. Below `MIN_N` all four are null, so that
 * nothing that reads the answer can show a figure of too few.
 */
export function stat(n: number, value: unknown, quartiles: { p25: unknown; median: unknown; p75: unknown }): CompareStat {
  const status = statusOf(n);
  if (status === "insufficient") return { n, value: null, median: null, p25: null, p75: null, status };
  return {
    n,
    value: finite(value),
    median: finite(quartiles.median),
    p25: finite(quartiles.p25),
    p75: finite(quartiles.p75),
    status,
  };
}
