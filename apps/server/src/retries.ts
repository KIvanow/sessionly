import type { RetryCounts, RetryCoverage, RetryReason, SessionRetries, ToolCall } from "@sessionly/schema";

const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const shell = (tool: string) => tool === "Bash" || tool === "Shell";
const empty = (): RetryCounts => ({ unchanged: null, after_change: null, calls: 0, reasons: [] });

function identity(source: string, call: ToolCall, tool: string): { key: string } | { reason: RetryReason } {
  if (source === "cursor") return { reason: "cursor" };
  if (source === "grok" && WRITES.has(tool)) return { reason: "grok_edit" };
  // Older uploads may have an input hash, but for a shell that includes
  // descriptions and timeouts. Never substitute it or a command preview.
  const key = call.retry_key || (!shell(tool) && call.input_sha256);
  if (!key || typeof key !== "string") return { reason: shell(tool) ? "missing_command_key" : "missing_input" };
  if (typeof call.prompt_id !== "string" || !call.prompt_id) return { reason: "missing_turn" };
  return { key };
}

/**
 * Each open chain remembers the last file change as of its latest failure.
 * A change by any call can matter, even one whose own input is unknown.
 * Only changes strictly between the two attempts count.
 */
export function countRetries(source: string, calls: readonly ToolCall[] = []): SessionRetries {
  const total = empty();
  const tools = new Map<string, RetryCounts>();
  const activities = new Map<string, RetryCounts>();
  const bucket = (map: Map<string, RetryCounts>, name: string) => map.get(name) ?? map.set(name, empty()).get(name)!;
  const failed = new Map<string, number>();
  let changes = 0;
  if (!Array.isArray(calls) || !calls.length) {
    total.reasons.push(source === "cursor" ? "cursor" : "no_calls");
    return { ...total, by_tool: {}, by_activity: {} };
  }
  for (const call of calls) {
    if (!call || typeof call !== "object") continue;
    const tool = call.tool ?? "?";
    const rows = [total, bucket(tools, tool)];
    const labels = call.activity?.labels;
    if (shell(tool) && Array.isArray(labels)) {
      for (const label of new Set(labels)) if (typeof label === "string") rows.push(bucket(activities, label));
    }

    const input = identity(source, call, tool);
    const changed = (call.lines_added ?? 0) > 0 || (call.lines_removed ?? 0) > 0 || (call.status === "ok" && WRITES.has(tool));
    if ("reason" in input) {
      for (const row of rows) if (!row.reasons.includes(input.reason)) row.reasons.push(input.reason);
    } else {
      const completed = call.status === "ok" || call.status === "failed";
      const chain = JSON.stringify([call.agent_id ?? null, call.prompt_id, input.key]);
      const previous = completed ? failed.get(chain) : undefined;
      for (const row of rows) {
        row.calls++;
        row.unchanged ??= 0;
        row.after_change ??= 0;
        if (previous !== undefined) {
          if (previous === changes) row.unchanged++;
          else row.after_change++;
        }
      }
      if (call.status === "ok") failed.delete(chain);
      if (call.status === "failed") failed.set(chain, changes + Number(changed));
    }
    if (changed) changes++;
  }
  return { ...total, by_tool: Object.fromEntries(tools), by_activity: Object.fromEntries(activities) };
}

/** The same columns for an upload and a session read in the background. */
export function retryColumns(source: string, calls?: ToolCall[]) {
  const { unchanged, after_change, calls: counted, reasons, ...breakdown } = countRetries(source, calls);
  return {
    unchanged_retries: unchanged,
    retries_after_change: after_change,
    retry_calls: counted,
    retry_reasons: JSON.stringify(reasons),
    retry_breakdown: JSON.stringify(breakdown),
  };
}

export const RETRY_TOTALS = `
  sum(unchanged_retries) AS unchanged_retries,
  sum(retry_calls) AS retry_calls,
  count(*) FILTER (WHERE retry_calls IS NULL) AS retry_pending,
  count(*) FILTER (WHERE coalesce(retry_calls, 0) = 0) AS retry_uncounted,
  count(*) FILTER (WHERE retry_calls > 0 AND retry_reasons <> '[]'::jsonb) AS retry_partial_sessions`;

export function retryCoverage(row: Record<string, unknown>): RetryCoverage {
  return {
    uncounted: Number(row.retry_uncounted ?? 0),
    pending: Number(row.retry_pending ?? 0),
    partial: Number(row.retry_partial_sessions ?? 0),
  };
}

export function retriesPer100(row: Record<string, unknown>): number | null {
  return Number(row.retry_calls) > 0 ? 100 * Number(row.unchanged_retries) / Number(row.retry_calls) : null;
}
