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
 * nothing that reads the answer can show a figure of too few. The quartiles
 * may be over fewer of them (`spread`), of which the same holds: below
 * `MIN_N` they are null, and the value stays.
 */
export function stat(
  n: number,
  value: unknown,
  quartiles: { p25: unknown; median: unknown; p75: unknown },
  spread = n,
): CompareStat {
  const status = statusOf(n);
  if (status === "insufficient") return { n, value: null, median: null, p25: null, p75: null, status };
  const told = statusOf(spread) !== "insufficient";
  return {
    n,
    value: finite(value),
    median: told ? finite(quartiles.median) : null,
    p25: told ? finite(quartiles.p25) : null,
    p75: told ? finite(quartiles.p75) : null,
    status,
  };
}
