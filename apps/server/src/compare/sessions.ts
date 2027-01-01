// The sessions side of the comparison: each group's sessions, what they
// cost, how large they were, and how much of what they wrote was kept.
import { sizeCuts, type Compare, type CompareBy, type CompareGroup, type CompareNote, type CompareSessions } from "@sessionly/schema";
import type { Principal } from "../auth.ts";
import type { OrgDb } from "../db.ts";
import { RETRY_TOTALS, retriesPer100, retryCoverage } from "../retries.ts";
import { ENDED_AT } from "../seen-at.ts";
import { CHECKPOINTS, NAMED_VERSION, UNKNOWN, where, type Filters } from "../sessions.ts";
import { stat } from "./stats.ts";

export type Age = (typeof CHECKPOINTS)[number];

/** What a comparison is asked for. */
export interface Asked {
  by: CompareBy;
  age: Age;
  /** The agents set side by side; every one there is when none are named. */
  tools: string[];
  /** Only the sessions of people, or of repositories, with sessions of two or more of those agents. */
  common_users: boolean;
  common_repos: boolean;
  filters: Filters;
}

/** What each grouping sets apart besides the agent, as SQL of a session: null for what it does not. */
const GROUPED: Record<CompareBy, { model: string; version: string }> = {
  tool: { model: `NULL::text`, version: `NULL::text` },
  tool_model: { model: `primary_model`, version: `NULL::text` },
  tool_version: { model: `NULL::text`, version: NAMED_VERSION },
};

/** What a comparison can be grouped by, as they are named when one that is not is asked for. */
export const COMPARE_BY = Object.keys(GROUPED) as CompareBy[];

/** A group's key: the agent, a blank, and the model or version (as a summary by `agent_version` has it), or `(unknown)`. */
function keyOf(by: CompareBy, tool: string, model: string | null, version: string | null): string {
  if (by === "tool_model") return `${tool} ${model ?? UNKNOWN}`;
  if (by === "tool_version") return `${tool} ${version ?? UNKNOWN}`;
  return tool;
}

/**
 * Ended a week ago or more: a rewrite rate of this morning's session is not
 * set beside last month's. By when it was last going, as the inventory has
 * it, so that a clock that lost its time, or one ahead, does not decide it.
 */
const SETTLED = `ended <= now() - interval '7 days'`;

/** Whose cost per kept line can be told: measured at the age with lines, and a cost of the whole session. */
const ELIGIBLE = `k_added > 0 AND cost IS NOT NULL AND unpriced_requests = 0 AND NOT cost_partial`;

/** How many sessions `when` holds for, and the quartiles of `x` over them. */
const spread = (name: string, x: string, when: string) =>
  `count(*) FILTER (WHERE ${when}) AS ${name}_n,
  percentile_cont(0.25) WITHIN GROUP (ORDER BY ${x}) FILTER (WHERE ${when}) AS ${name}_p25,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY ${x}) FILTER (WHERE ${when}) AS ${name}_median,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY ${x}) FILTER (WHERE ${when}) AS ${name}_p75`;

const COLUMNS = `
  count(*) AS sessions,
  ${RETRY_TOTALS},
  ${spread("retries", "100.0 * unchanged_retries / nullif(retry_calls, 0)", "retry_calls > 0")},
  count(DISTINCT owner_email) AS people,
  count(DISTINCT repo) AS repos,
  count(*) FILTER (WHERE runtime = 'cloud') AS cloud,
  coalesce(sum(cost), 0) AS spend,
  count(*) FILTER (WHERE cost IS NULL) AS without_cost,
  count(*) FILTER (WHERE cost IS NOT NULL AND cost_source = 'recorded') AS recorded,
  ${spread("cps", "cost", "cost IS NOT NULL")},
  avg(lines) AS task_mean,
  ${spread("starting", "starting_context", "source <> 'cursor' AND starting_context IS NOT NULL")},
  ${spread("task", "lines", "true")},
  sum(k_surv) FILTER (WHERE k_added > 0) AS kept_surviving,
  sum(k_added) FILTER (WHERE k_added > 0) AS kept_added,
  ${spread("kept", "k_surv / nullif(k_added, 0)", "k_added > 0")},
  sum(rw_surviving) FILTER (WHERE rw_added > 0) AS now_surviving,
  sum(rw_added) FILTER (WHERE rw_added > 0) AS now_added,
  ${spread("now", "rw_surviving / nullif(rw_added, 0)", "rw_added > 0")},
  sum(cost) FILTER (WHERE ${ELIGIBLE}) AS ckl_cost,
  sum(k_surv) FILTER (WHERE ${ELIGIBLE}) AS ckl_kept,
  count(*) FILTER (WHERE ${ELIGIBLE}) AS ckl_eligible,
  count(*) FILTER (WHERE ${ELIGIBLE} AND k_surv = 0) AS ckl_zero,
  count(*) FILTER (WHERE k_added > 0 AND cost IS NOT NULL AND NOT (${ELIGIBLE})) AS ckl_floor,
  ${spread("ckl", "cost / nullif(k_surv, 0)", `${ELIGIBLE} AND k_surv > 0`)},
  sum(rw_rewritten) FILTER (WHERE ${SETTLED} AND rw_measured > 0) AS rw_rewritten,
  sum(rw_measured) FILTER (WHERE ${SETTLED} AND rw_measured > 0) AS rw_measured,
  ${spread("rw", "rw_rewritten / nullif(rw_measured, 0)", `${SETTLED} AND rw_measured > 0`)}`;

const num = (value: unknown): number => (value == null ? 0 : Number(value));
/** A share of a whole, or null for a share of nothing. */
const ratio = (part: unknown, whole: unknown): number | null => (num(whole) > 0 ? num(part) / num(whole) : null);
const quartiles = (row: Record<string, unknown>, name: string) => ({
  p25: row[`${name}_p25`],
  median: row[`${name}_median`],
  p75: row[`${name}_p75`],
});

/**
 * The two controls as conditions on the rows of `from`: the row's person,
 * and its repository, has sessions of two or more agents there. With
 * `within`, among the rows that are the same in that column. One with no
 * repository is in none.
 */
function controlsOf(asked: Pick<Asked, "common_users" | "common_repos">, from: string, within?: string): string[] {
  const shared = (column: string) => {
    const by = within ? `${within}, ${column}` : column;
    return `(${by}) IN (SELECT ${by} FROM ${from} WHERE ${column} IS NOT NULL GROUP BY ${by} HAVING count(DISTINCT source) >= 2)`;
  };
  return [asked.common_users && shared("owner_email"), asked.common_repos && shared("repo")].filter((c): c is string => !!c);
}

/**
 * The sessions side: a group for each agent (or agent and model, or agent
 * and version) of the sessions the viewer may see and the filters leave, the
 * most sessions first, and what the cohort is of.
 */
export async function compareSessions(
  db: OrgDb,
  viewer: Principal,
  asked: Asked,
): Promise<{ groups: CompareGroup[]; cohort: Compare["cohort"]; notes: CompareNote[] }> {
  const { age, by } = asked;
  // Named from a list, never from what was asked: the age is in a JSON path.
  if (!CHECKPOINTS.includes(age)) throw new Error(`no such age: ${age}`);
  const { sql, params } = where(viewer, asked.filters);
  const ofTools = asked.tools.length ? `source = ANY($${params.push(asked.tools)}::text[])` : `true`;
  const { model, version } = GROUPED[by];
  // A cost below nothing counts as none of it, and no cost stays none.
  const base = `base AS (
    SELECT source, ${model} AS model, ${version} AS version, owner_email, repo, runtime, ${ENDED_AT} AS ended,
           CASE WHEN cost_usd < 0 THEN 0 ELSE cost_usd END AS cost, cost_source, unpriced_requests,
           (payload->'session'->'cost'->>'prompts_covered') IS NOT NULL AS cost_partial,
           unchanged_retries, retry_calls, retry_reasons,
           lines_added AS lines, starting_context, mcp IS NULL AND source <> 'cursor' AS unread,
           rw_files_measured::double precision AS rw_measured, rw_files_rewritten::double precision AS rw_rewritten,
           rw_lines_added AS rw_added, rw_lines_surviving AS rw_surviving,
           (checkpoints #>> '{${age},added}')::double precision AS k_added,
           (checkpoints #>> '{${age},surviving}')::double precision AS k_surv
    FROM sessions ${sql} AND ${ofTools}
  )`;
  // Of two or more of the agents compared: what the person or the repository is, is then the same beside each.
  const controls = controlsOf(asked, "base");
  const kept = `kept AS (SELECT * FROM base${controls.length ? ` WHERE ${controls.join(" AND ")}` : ""})`;
  const rows = await db.query(
    `WITH ${base}, ${kept}
     SELECT source, model, version, ${COLUMNS}
     FROM kept GROUP BY 1, 2, 3`,
    params,
  );
  // The most sessions of one repository in each group.
  const tops = await db.query<{ source: string; model: string | null; version: string | null; top: unknown }>(
    `WITH ${base}, ${kept}
     SELECT source, model, version, max(n) AS top
     FROM (SELECT source, model, version, count(*) AS n FROM kept WHERE repo IS NOT NULL GROUP BY 1, 2, 3, repo) r
     GROUP BY 1, 2, 3`,
    params,
  );
  const [before] = await db.query<{ n: unknown; unread: unknown }>(
    `WITH ${base} SELECT count(*) AS n, count(*) FILTER (WHERE unread) AS unread FROM base`,
    params,
  );
  // Before the size filter, so that small, medium and large stay what they are as one is chosen; and before the
  // agents are, so that every agent there is can be chosen. Of sessions that added lines: one that added none
  // (a question, a look around) is no task of a size, and a third of them would make "small" none at all.
  const unsized = where(viewer, { ...asked.filters, lines_min: undefined, lines_max: undefined });
  const ofToolsUnsized = `lines_added > 0 AND ${asked.tools.length ? `source = ANY($${unsized.params.push(asked.tools)}::text[])` : `true`}`;
  const [present] = await db.query<{ tools: unknown; n: unknown; t1: unknown; t2: unknown }>(
    `SELECT jsonb_agg(DISTINCT source) AS tools,
            count(*) FILTER (WHERE ${ofToolsUnsized}) AS n,
            percentile_cont(1.0 / 3) WITHIN GROUP (ORDER BY lines_added) FILTER (WHERE ${ofToolsUnsized}) AS t1,
            percentile_cont(2.0 / 3) WITHIN GROUP (ORDER BY lines_added) FILTER (WHERE ${ofToolsUnsized}) AS t2
     FROM sessions ${unsized.sql}`,
    unsized.params,
  );

  // How many of them are in each third, cut in whole lines as the dashboard cuts them. Sessions that added
  // exactly as many lines are all on one side of a cut, so a third can hold none: the dashboard offers only
  // the ones that hold some. After the two controls, as choosing the size would apply them: to the sessions
  // of that size alone, so a person counts who used two of the agents on tasks of that size.
  const tertiles: [number, number] | null = num(present?.n) > 0 ? [num(present?.t1), num(present?.t2)] : null;
  let sizes: [number, number, number] | null = null;
  if (tertiles) {
    const [low, high] = sizeCuts(tertiles).map((cut) => `$${unsized.params.push(cut)}::double precision`);
    const controlled = controlsOf(asked, "sized", "size");
    const counted = await db.query<{ size: unknown; n: unknown }>(
      `WITH sized AS (
         SELECT source, owner_email, repo, CASE WHEN lines_added < ${low} THEN 0 WHEN lines_added < ${high} THEN 1 ELSE 2 END AS size
         FROM sessions ${unsized.sql} AND ${ofToolsUnsized}
       )
       SELECT s.size, count(*) AS n FROM sized s${controlled.length ? ` WHERE ${controlled.join(" AND ")}` : ""} GROUP BY 1`,
      unsized.params,
    );
    sizes = [0, 0, 0];
    for (const row of counted) sizes[num(row.size)] = num(row.n);
  }

  const topOf = new Map(tops.map((t) => [keyOf(by, t.source, t.model, t.version), num(t.top)]));
  const groups: CompareGroup[] = rows.map((row) => {
    const tool = String(row.source);
    const m = (row.model as string | null) ?? null;
    const v = (row.version as string | null) ?? null;
    const key = keyOf(by, tool, m, v);
    const sessions = num(row.sessions);
    const spend = num(row.spend);
    const recorded = num(row.recorded);
    const withoutCost = num(row.without_cost);
    const ckl = num(row.ckl_eligible);
    const side: CompareSessions = {
      sessions,
      people: num(row.people),
      unchanged_retries_per_100: stat(num(row.retries_n), retriesPer100(row), quartiles(row, "retries")),
      retry_coverage: retryCoverage(row),
      repos: num(row.repos),
      share_cloud: ratio(row.cloud, sessions),
      top_repo_share: ratio(topOf.get(key) ?? 0, sessions),
      spend_usd: spend,
      sessions_without_cost: withoutCost,
      cost_basis: { recorded, estimated: sessions - withoutCost - recorded, none: withoutCost },
      cost_per_session: stat(num(row.cps_n), ratio(spend, row.cps_n), quartiles(row, "cps")),
      task_size_lines: stat(num(row.task_n), row.task_mean, quartiles(row, "task")),
      starting_context: stat(num(row.starting_n), null, quartiles(row, "starting")),
      kept: stat(num(row.kept_n), ratio(row.kept_surviving, row.kept_added), quartiles(row, "kept")),
      kept_now: stat(num(row.now_n), ratio(row.now_surviving, row.now_added), quartiles(row, "now")),
      cost_per_kept_line: {
        // The median is of those that kept a line, so it is shown only if they are enough.
        ...stat(ckl, ratio(row.ckl_cost, row.ckl_kept), quartiles(row, "ckl"), num(row.ckl_n)),
        zero_kept: num(row.ckl_zero),
        excluded_floor: num(row.ckl_floor),
      },
      rewrite_rate: stat(num(row.rw_n), ratio(row.rw_rewritten, row.rw_measured), quartiles(row, "rw")),
    };
    return { key, tool, model: m, version: v, sessions: side, pulls: null };
  });
  // Never by a figure: which is first says nothing of which did better.
  groups.sort((a, b) => b.sessions.sessions - a.sessions.sessions || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const notes: CompareNote[] = [];
  const floor = new Map<string, number>();
  for (const g of groups) floor.set(g.tool, (floor.get(g.tool) ?? 0) + g.sessions.cost_per_kept_line.excluded_floor);
  for (const [tool, sessions] of [...floor].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (sessions > 0) notes.push({ code: "cost_floor", tool, sessions });
  }
  if (new Set(groups.map((g) => g.tool)).size < 2) notes.push({ code: "single_agent" });
  // Just after an upgrade: their first request is read from the payload in the background.
  if (num(before?.unread) > 0) notes.push({ code: "context_pending", sessions: num(before?.unread) });

  const tools = (typeof present?.tools === "string" ? JSON.parse(present.tools) : present?.tools) as string[] | null;
  return {
    groups,
    cohort: {
      sessions: groups.reduce((n, g) => n + g.sessions.sessions, 0),
      sessions_before_controls: num(before?.n),
      lines_added_tertiles: tertiles,
      lines_added_sizes: sizes,
      tools_present: (tools ?? []).map(String).sort(),
    },
    notes,
  };
}
