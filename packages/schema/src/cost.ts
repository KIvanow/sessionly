// What a session's cost says of itself. The server, which keeps it, and the
// dashboard, which shows it, read it by these rules; a copy of one in SQL
// names the rule it copies.

/** A cost as a record or a stored session has it. */
export interface CostSaid {
  source?: string | null;
  unpriced_requests?: number | null;
}

/**
 * Whether a cost is a floor: it leaves requests out, to models without a
 * known price. A partial estimate always does; any other source does when
 * it counts a request with no price.
 */
export function costIsFloor(cost: CostSaid | null | undefined): boolean {
  return cost?.source === "partial_estimate" || (cost?.unpriced_requests ?? 0) > 0;
}

/**
 * Whether a session's cost is a partial estimate that priced nothing: no
 * cost, rather than one of $0.00. An older collector sent that for a session
 * all on models without a known price, and Codex's priced a response that
 * used no tokens at nothing, so a usage row priced at nothing is no price.
 */
export function pricedNothing(
  cost: (CostSaid & { total_usd?: number | null }) | null | undefined,
  usage: readonly { estimated_cost_usd?: number | null }[] | null | undefined,
): boolean {
  return cost?.source === "partial_estimate" && (cost.total_usd ?? 0) <= 0 && !(usage ?? []).some((u) => (u.estimated_cost_usd ?? 0) > 0);
}
