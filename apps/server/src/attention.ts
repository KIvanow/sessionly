// What needs a look on the Overview: models with no price, and spending far
// above the usual. Worked out from rows by `needsAttention`, which has no
// database to it; `attention` reads the rows.
import { costIsFloor, type Attention, type CostlyDay, type CostlySession, type SpendOutliers, type UnpricedModel } from "@sessionly/schema";
import type { Principal } from "./auth.ts";
import type { OrgDb } from "./db.ts";
import { iso } from "./pulls.ts";
import { ENDED_AT } from "./seen-at.ts";
import { GROUP_KEY, seesAll, SPENT_ON, UNKNOWN, where, type Filters } from "./sessions.ts";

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
  /**
   * The days its cost was spent on, and each one's part of it, as the cost
   * chart has them (`SPENT_ON` in sessions.ts). None: all of it on `day`.
   */
  spent?: { day: string; part: number }[];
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
  shape: (item: T, median: number | null) => T,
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
    top: over.slice(0, SHOWN).map((i) => shape(i, middle)),
  };
}

/** How many of `sessions` are counted on each day. */
function countByDay(sessions: CostRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of sessions) out[s.day] = (out[s.day] ?? 0) + 1;
  return out;
}

// Over no median, or a median of nothing, there is no multiple to say.
const timesOf = (cost: number, middle: number | null) => (middle !== null && middle > 0 ? hundredths(cost / middle) : 0);

/**
 * What needs attention in `rows`. `started` is how many sessions are
 * counted on each day, with a cost figure or not, as choosing the day on
 * the cost chart lists them; where it is not given, those of `sessions`.
 */
export function needsAttention(rows: { models: UnpricedModel[]; sessions: CostRow[]; started?: Record<string, number> }): Attention {
  // A session with no cost figure has none to compare; a cost below nothing counts as none.
  const withCost = rows.sessions.filter((s) => s.cost_usd !== null);
  const priced: CostlySession[] = withCost.map((s) => ({
    machine_id: s.machine_id,
    source: s.source,
    session_id: s.session_id,
    owner_email: s.owner_email,
    title: s.title,
    repo: s.repo,
    day: s.day,
    cost_usd: Math.max(0, s.cost_usd!),
    estimated: s.cost_source !== "recorded",
    partial: costIsFloor({ source: s.cost_source, unpriced_requests: s.unpriced_requests }),
    files_changed: s.files_changed,
    times_median: 0,
  }));
  const started = rows.started ?? countByDay(rows.sessions);
  // A day's cost is what was spent on it, as the cost chart has it, and its sessions are those that spent on it.
  const byDay = new Map<string, CostlyDay>();
  priced.forEach((s, i) => {
    for (const { day: on, part } of withCost[i]!.spent ?? [{ day: s.day, part: 1 }]) {
      const spent = s.cost_usd * part;
      const key = { machine_id: s.machine_id, source: s.source, session_id: s.session_id };
      const day = byDay.get(on) ?? {
        day: on, cost_usd: 0, sessions: 0, started: started[on] ?? 0, top_session: { ...key, cost: spent },
        estimated: false, partial: false, times_median: 0,
      };
      day.cost_usd += spent;
      day.sessions += 1;
      // The same spent by two: the first by their keys, whatever order they came in.
      const top = day.top_session;
      const before = [s.machine_id, s.source, s.session_id].join("\n") < [top.machine_id, top.source, top.session_id].join("\n");
      if (spent > top.cost || (spent === top.cost && before)) day.top_session = { ...key, cost: spent };
      day.estimated ||= s.estimated;
      day.partial ||= s.partial;
      byDay.set(on, day);
    }
  });
  return {
    unpriced_models: [...rows.models].sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model)),
    sessions: outliers(priced, SESSION_FLOOR_USD, SESSION_TIMES_MEDIAN, (s, m) => ({ ...s, times_median: timesOf(s.cost_usd, m) })),
    days: outliers([...byDay.values()], DAY_FLOOR_USD, DAY_TIMES_MEDIAN, (d, m) => ({
      ...d,
      cost_usd: Math.round(d.cost_usd * 1e6) / 1e6,
      top_session: { ...d.top_session, cost: Math.round(d.top_session.cost * 1e6) / 1e6 },
      times_median: timesOf(d.cost_usd, m),
    })),
  };
}

/** A usage row's figure, as SQL of the row `u`: 0 where it is not a number. */
const figure = (name: string) => `CASE jsonb_typeof(u->'${name}') WHEN 'number' THEN (u->>'${name}')::float8 ELSE 0 END`;

/** The token counts a usage row may say. */
const TOKENS = ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens"];

/**
 * Each model's requests with no price, in the sessions the viewer may see:
 * the usage rows of the sessions as uploaded whose price is said to be
 * missing (`estimated_cost_usd` null), and every row of a session that
 * priced nothing (`pricedNothing` in @sessionly/schema, as SQL), whose
 * rows an older collector priced at nothing. A row that says nothing of a
 * price is not taken to have none; nor is one of a session whose total the
 * agent recorded, which covers its requests, nor of one whose recorded
 * total has an estimate beside it and that leaves no request out
 * (`unpriced_requests`); nor one that says it used no tokens, which cost
 * nothing.
 */
async function unpricedModels(db: OrgDb, viewer: Principal, filters: Filters): Promise<UnpricedModel[]> {
  const { sql, params } = where(viewer, filters);
  const usage = `CASE jsonb_typeof(payload->'session'->'usage') WHEN 'array' THEN payload->'session'->'usage' ELSE '[]'::jsonb END`;
  const requests = figure("requests");
  const saysTokens = TOKENS.map((t) => `coalesce(jsonb_typeof(u->'${t}') = 'number', false)`).join(" OR ");
  const noTokens = `((${saysTokens}) AND ${TOKENS.map(figure).join(" + ")} = 0)`;
  const pricedNothing = `(payload #>> '{session,cost,source}' = 'partial_estimate'
    AND CASE WHEN jsonb_typeof(payload #> '{session,cost,total_usd}') = 'number' THEN (payload #>> '{session,cost,total_usd}')::float8 <= 0 ELSE true END
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${usage}) AS priced(u) WHERE ${figure("estimated_cost_usd")} > 0))`;
  const rows = await db.query<Record<string, unknown>>(
    `SELECT coalesce(nullif(u->>'model', ''), '${UNKNOWN}') AS model, sum(${requests}) AS requests,
            count(DISTINCT machine_id || '/' || source || '/' || session_id) AS sessions,
            ${seesAll(viewer) ? "count(DISTINCT owner_email)" : "NULL"} AS people, max(${ENDED_AT}) AS last_seen
     FROM sessions CROSS JOIN LATERAL jsonb_array_elements(${usage}) AS usage(u)
     ${sql} AND (u->'estimated_cost_usd' = 'null'::jsonb AND (coalesce(cost_source, '') <> 'recorded_and_estimated' OR unpriced_requests > 0)
                 OR ${pricedNothing}) AND ${requests} > 0
       AND coalesce(cost_source, '') <> 'recorded' AND NOT ${noTokens}
     GROUP BY 1`,
    params,
  );
  return rows.map((r) => ({
    model: String(r.model),
    requests: Number(r.requests),
    sessions: Number(r.sessions),
    people: r.people == null ? null : Number(r.people),
    last_seen: iso(r.last_seen)!,
  }));
}

/** What needs attention in the sessions the viewer may see, narrowed by `filters`. */
export async function attention(db: OrgDb, viewer: Principal, filters: Filters): Promise<Attention> {
  const { sql, params } = where(viewer, filters);
  const sessions = await db.query<Record<string, unknown>>(
    `SELECT machine_id, source, session_id, owner_email, title, repo, ${GROUP_KEY.day} AS day,
            cost_usd, cost_source, unpriced_requests, files_changed,
            jsonb_agg(jsonb_build_object('day', spent_on.day, 'part', spent_on.part)) AS spent
     FROM sessions ${SPENT_ON} ${sql} AND cost_usd IS NOT NULL
     GROUP BY org_id, machine_id, source, session_id`,
    params,
  );
  // Every session counted on a day, as the cost chart lists them when the day is chosen: with a cost figure or not.
  const started = await db.query<{ day: string; n: unknown }>(`SELECT ${GROUP_KEY.day} AS day, count(*) AS n FROM sessions ${sql} GROUP BY 1`, params);
  return needsAttention({
    started: Object.fromEntries(started.map((r) => [String(r.day), Number(r.n)])),
    models: await unpricedModels(db, viewer, filters),
    sessions: sessions.map((r) => ({
      machine_id: String(r.machine_id),
      source: String(r.source),
      session_id: String(r.session_id),
      owner_email: String(r.owner_email),
      title: (r.title as string) ?? null,
      repo: (r.repo as string) ?? null,
      day: String(r.day),
      spent: (typeof r.spent === "string" ? JSON.parse(r.spent) : r.spent) as { day: string; part: number }[],
      cost_usd: Number(r.cost_usd),
      cost_source: (r.cost_source as string) ?? null,
      unpriced_requests: Number(r.unpriced_requests ?? 0),
      files_changed: Number(r.files_changed ?? 0),
    })),
  });
}
