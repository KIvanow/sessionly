// How many observations a figure of `GET /compare` needs: the server leaves
// out one with too few, and the dashboard says so, by the same numbers.
// Defaults chosen to be tuned against real data, not worked out from it.

/** Below this many, a figure is not given: `null`, with its `n`. */
export const MIN_N = 10;

/** Below this many, a figure is given and marked as a low sample. */
export const LOW_N = 30;

/** How a figure stands by how many observations it is over. */
export type NStatus = "ok" | "low" | "insufficient";

export const statusOf = (n: number): NStatus => (n < MIN_N ? "insufficient" : n < LOW_N ? "low" : "ok");

/**
 * Where the task sizes part, in whole lines from the tertiles of lines added:
 * fewer than 16.7 is below 17. Never below 2, so that small, from one line,
 * is never no range of lines; it can still hold no session, as any size can
 * (`lines_added_sizes`). The dashboard filters by these and the server counts
 * the sessions in each size by them: one rule for both.
 */
export function sizeCuts(tertiles: [number, number]): [number, number] {
  return [Math.max(2, Math.ceil(tertiles[0])), Math.max(2, Math.ceil(tertiles[1]))];
}
