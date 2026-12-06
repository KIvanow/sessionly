// `GET /compare`: the agents side by side, each figure with its sample
// size. The groups are the sessions'; what else is known of a group (its
// pull requests, what later commits did) is a provider's, added to it.
import { LOW_N, MIN_N, type Compare, type CompareGroup, type CompareNote } from "@sessionly/schema";
import type { Principal } from "../auth.ts";
import type { OrgDb } from "../db.ts";
import { compareSessions, type Asked } from "./sessions.ts";

export { COMPARE_BY, type Age, type Asked } from "./sessions.ts";

/**
 * Something more of each group, from somewhere else than its sessions: the
 * pull requests its lines are in, later. What it finds of a group it sets
 * under its own name on the group, and leaves the rest of the group alone.
 */
export interface Provider {
  id: "pulls";
  run(db: OrgDb, viewer: Principal, asked: Asked, groups: CompareGroup[]): Promise<{ found: Map<string, unknown>; notes: CompareNote[] }>;
}

/** None yet: the pull-request side comes next. */
const PROVIDERS: Provider[] = [];

export async function compare(db: OrgDb, viewer: Principal, asked: Asked): Promise<Compare> {
  const { groups, cohort, notes } = await compareSessions(db, viewer, asked);
  for (const provider of PROVIDERS) {
    const { found, notes: more } = await provider.run(db, viewer, asked, groups);
    for (const g of groups) Object.assign(g, { [provider.id]: found.get(g.key) ?? null });
    notes.push(...more);
  }
  return {
    generated_at: new Date().toISOString(),
    by: asked.by,
    age: asked.age,
    thresholds: { min_n: MIN_N, low_n: LOW_N },
    cohort,
    groups,
    notes,
  };
}
