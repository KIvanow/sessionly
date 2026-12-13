import type { McpServerRow, McpToolRow, McpUsage } from "@sessionly/schema";
import type { Principal } from "./auth.ts";
import type { OrgDb } from "./db.ts";
import { iso } from "./pulls.ts";
import { ENDED_AT } from "./seen-at.ts";
import { seesAll, where, type Filters } from "./sessions.ts";

// Each expanded value represents one session with at least one call.
const totals = `
  count(*)::int AS sessions,
  sum((v->>'calls')::float8) AS calls,
  sum((v->>'failed')::float8) AS failed,
  sum((v->>'not_run')::float8) AS not_run,
  sum((v->>'duration_ms')::float8) AS duration_ms,
  max(ended) AS last_used`;

export async function servers(db: OrgDb, viewer: Principal, filters: Filters): Promise<McpUsage> {
  const { sql, params } = where(viewer, filters);
  const rows = await db.query<McpServerRow>(`
    WITH used AS (
      SELECT server, v, source, owner_email, ${ENDED_AT} AS ended
      FROM sessions CROSS JOIN LATERAL jsonb_each(mcp) AS entry(server, v) ${sql}
    ), agents AS (
      SELECT server, source, count(*) AS sessions, sum((v->>'calls')::float8) AS calls
      FROM used GROUP BY server, source
    ), tools AS (
      SELECT server, count(DISTINCT tool)::int AS tools
      FROM used CROSS JOIN LATERAL jsonb_object_keys(v->'tools') AS t(tool) GROUP BY server
    ), counts AS (
      SELECT server, ${totals}, ${seesAll(viewer) ? "count(DISTINCT owner_email)::int" : "NULL::int"} AS people
      FROM used GROUP BY server
    )
    SELECT counts.*, tools,
      (SELECT jsonb_agg(to_jsonb(a) - 'server' ORDER BY source) FROM agents a WHERE a.server = counts.server) AS by_agent
    FROM counts JOIN tools USING (server) ORDER BY server`, params);
  return { servers: rows.map((r) => ({ ...r, last_used: iso(r.last_used)! })), pending_sessions: await pending(db, viewer, filters) };
}

// Sessions from before an upgrade that the server has not read MCP calls and the first request of yet.
export async function pending(db: OrgDb, viewer: Principal, filters: Filters): Promise<number> {
  const { sql, params } = where(viewer, filters);
  const [row] = await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM sessions ${sql} AND mcp IS NULL`, params);
  return Number(row?.n ?? 0);
}

export async function tools(db: OrgDb, viewer: Principal, filters: Filters, server: string): Promise<McpToolRow[]> {
  const { sql, params } = where(viewer, filters);
  const rows = await db.query<McpToolRow>(`
    WITH used AS (
      SELECT tool, v, ${ENDED_AT} AS ended FROM sessions
      CROSS JOIN LATERAL jsonb_each(mcp->$${params.push(server)}::text->'tools') AS entry(tool, v) ${sql}
    )
    SELECT tool, ${totals} FROM used GROUP BY tool ORDER BY tool`, params);
  return rows.map((r) => ({ ...r, last_used: iso(r.last_used)! }));
}
