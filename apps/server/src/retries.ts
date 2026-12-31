import { createHash } from "node:crypto";
import type { RetryCounts, RetryCoverage, RetryReason, SessionRetries, ToolCall } from "@sessionly/schema";

const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "apply_patch", "patch"]);
// Older previews hashed a missing input as JSON null.
const NULL_INPUT = createHash("sha256").update("null").digest("hex");
const shell = (tool: string) => tool === "Bash" || tool === "Shell";
const empty = (): RetryCounts => ({ unchanged: null, after_change: null, calls: 0, reasons: [] });

function identity(source: string, call: ToolCall, tool: string): { key: string } | { reason: RetryReason } {
  if (source === "cursor") return { reason: "cursor" };
  if (source === "grok" && WRITES.has(tool)) return { reason: "grok_edit" };
  // Older uploads may have an input hash, but for a shell that includes
  // descriptions and timeouts. Never substitute it or a command preview.
  const key = call.retry_key || (!shell(tool) && call.input_sha256 !== NULL_INPUT && call.input_sha256);
  if (!key || typeof key !== "string") return { reason: shell(tool) ? "missing_command_key" : "missing_input" };
  if (typeof call.prompt_id !== "string" || !call.prompt_id) return { reason: "missing_turn" };
  return { key };
}

/**
 * A retry is decided when a call starts. Its outcome and file changes
 * take effect when it finishes. Calls arrive in start order, so only
 * overlapping groups need sorting. Equal times retain the recorded order.
 * Missing or decreasing timestamps end a group. Without duration, use
 * the call's position as both its start and finish.
 */
function* events(calls: readonly ToolCall[]) {
  type Event = { call: ToolCall; at: number; finish: boolean };
  const group: Event[] = [];
  let last = -Infinity;
  let end = -Infinity;
  for (const call of calls) {
    if (!call || typeof call !== "object") continue;
    const at = call.at ? Date.parse(call.at) : NaN;
    if (group.length && !(at >= last && at < end)) {
      if (group.length > 2) group.sort((a, b) => a.at - b.at);
      yield* group;
      group.length = 0;
      end = -Infinity;
    }
    const until = at + (call.duration_ms ?? 0);
    group.push({ call, at, finish: false }, { call, at: until, finish: true });
    last = at;
    end = Math.max(end, until);
  }
  yield* group.sort((a, b) => a.at - b.at);
}

export function countRetries(source: string, calls: readonly ToolCall[] = []): SessionRetries {
  const total = empty();
  const tools = new Map<string, RetryCounts>();
  const activities = new Map<string, RetryCounts>();
  const bucket = (map: Map<string, RetryCounts>, name: string) => map.get(name) ?? map.set(name, empty()).get(name)!;
  // Each open chain remembers the number of file changes at its latest failure.
  const failed = new Map<string, number>();
  let changes = 0;
  if (!Array.isArray(calls) || !calls.length) {
    total.reasons.push(source === "cursor" ? "cursor" : "no_calls");
    return { ...total, by_tool: {}, by_activity: {} };
  }
  for (const { call, finish } of events(calls)) {
    const tool = call.tool ?? "?";
    const input = identity(source, call, tool);
    const completed = call.status === "ok" || call.status === "failed";
    const chain = completed && "key" in input ? JSON.stringify([call.agent_id ?? null, call.prompt_id, input.key]) : null;
    if (finish) {
      // A file change by any agent matters, even with no input key.
      if ((call.lines_added ?? 0) > 0 || (call.lines_removed ?? 0) > 0 || (call.status === "ok" && WRITES.has(tool))) changes++;
      if (chain && call.status === "ok") failed.delete(chain);
      if (chain && call.status === "failed") failed.set(chain, changes);
      continue;
    }
    const rows = [total, bucket(tools, tool)];
    const labels = call.activity?.labels;
    if (shell(tool) && Array.isArray(labels)) {
      for (const label of new Set(labels)) if (typeof label === "string") rows.push(bucket(activities, label));
    }
    if ("reason" in input) {
      for (const row of rows) if (!row.reasons.includes(input.reason)) row.reasons.push(input.reason);
      continue;
    }
    const previous = chain ? failed.get(chain) : undefined;
    for (const row of rows) {
      row.calls++;
      row.unchanged ??= 0;
      row.after_change ??= 0;
      if (previous !== undefined) {
        if (previous === changes) row.unchanged++;
        else row.after_change++;
      }
    }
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
