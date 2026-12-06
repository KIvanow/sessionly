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
