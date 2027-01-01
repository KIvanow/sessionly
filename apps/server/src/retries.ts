import { createHash } from "node:crypto";
import type { RetryCounts, RetryCoverage, RetryReason, SessionRetries, ToolCall } from "@sessionly/schema";

const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "apply_patch", "patch"]);
// Older previews hashed a missing input as JSON null.
const NULL_INPUT = createHash("sha256").update("null").digest("hex");
const shell = (tool: string) => tool === "Bash" || tool === "Shell";
const empty = (): RetryCounts => ({ unchanged: null, after_change: null, calls: 0, reasons: [] });

/** What a call is matched by to find a retry, if anything. */
export function retryInput(call: ToolCall, tool = call.tool ?? "?"): string | undefined {
  // Older uploads may have an input hash, but for a shell that includes
  // descriptions and timeouts. Never substitute it or a command preview.
  const key = call.retry_key || (!shell(tool) && call.input_sha256 !== NULL_INPUT && call.input_sha256);
  return key && typeof key === "string" ? key : undefined;
}

function identity(source: string, call: ToolCall, tool: string): { key: string } | { reason: RetryReason } {
  if (source === "cursor") return { reason: "cursor" };
  if (source === "grok" && WRITES.has(tool)) return { reason: "grok_edit" };
  const key = retryInput(call, tool);
  if (!key) return { reason: shell(tool) ? "missing_command_key" : "missing_input" };
  if (typeof call.prompt_id !== "string" || !call.prompt_id) return { reason: "missing_turn" };
  return { key };
}

/**
 * A retry is decided when a call starts. Its outcome and file changes
 * take effect when it finishes. Keep untimed calls in recorded order
 * just before the next known start (or at the end), without forcing
 * overlapping calls to finish. Stable sorting preserves ties.
 */
function events(calls: readonly ToolCall[]) {
  type Event = { call: ToolCall; at: number; finish: boolean };
  const ordered: Event[] = [];
  let next = Infinity;
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i];
    if (!call || typeof call !== "object") continue;
    // Hooks record microseconds. Date.parse stops at milliseconds,
    // which would turn a short overlap into a tie.
    const micros = typeof call.at === "string" ? /\.\d{3}(\d{1,3})/.exec(call.at)?.[1] : undefined;
    const at = call.at ? Date.parse(call.at) * 1000 + Number(micros?.padEnd(3, "0") ?? 0) : NaN;
    const timed = Number.isFinite(at);
    if (timed) next = at;
    const end = timed ? at + (call.duration_ms ?? 0) * 1000 : next;
    ordered.push({ call, at: end, finish: true }, { call, at: next, finish: false });
  }
  return ordered.reverse().sort((a, b) => a.at - b.at);
}

// Codex names file edits id, id#2, ... and OpenCode uses id:0, id:1, ...
// They have one source input and outcome. Keep each file change and tool
// record, but let only the first edit start or finish a retry chain.
function extraPatchEdits(source: string, calls: readonly ToolCall[]) {
  const extra = new Set<ToolCall>();
  if (source !== "codex" && source !== "opencode") return extra;
  const edits = new Map<string, ToolCall>();
  for (const call of calls) {
    if (!call?.retry_key || (call.tool !== "Edit" && call.tool !== "Write")) continue;
    const id = call.tool_use_id;
    if (typeof id !== "string" || !id) continue;
    const first = source === "codex" ? id.replace(/#(?:[2-9]|[1-9]\d+)$/, "") : id.replace(/:[1-9]\d*$/, ":0");
    const parent = edits.get(first);
    if (first !== id && parent?.retry_key === call.retry_key && parent.status === call.status
        && parent.prompt_id === call.prompt_id && parent.agent_id === call.agent_id) {
      extra.add(call);
    }
    edits.set(id, call);
  }
  return extra;
}

// OpenCode changes a turn recorded but no tool claimed are kept as
// stand-in edits (diff:<message>:<n>). They are no call to check.
const standIn = (source: string, call: ToolCall) =>
  source === "opencode" && typeof call.tool_use_id === "string" && /(?:^|:)diff:[^:]+:\d+$/.test(call.tool_use_id);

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
  const extra = extraPatchEdits(source, calls);
  for (const { call, finish } of events(calls)) {
    const tool = call.tool ?? "?";
    const input = identity(source, call, tool);
    const completed = call.status === "ok" || call.status === "failed";
    const chain = completed && !extra.has(call) && "key" in input ? JSON.stringify([call.agent_id ?? null, call.prompt_id, input.key]) : null;
    if (finish) {
      // A file change by any agent matters, even with no input key.
      if ((call.lines_added ?? 0) > 0 || (call.lines_removed ?? 0) > 0 || (call.status === "ok" && WRITES.has(tool))) changes++;
      if (chain && call.status === "ok") failed.delete(chain);
      if (chain && call.status === "failed") failed.set(chain, changes);
      continue;
    }
    // A denied, interrupted or unfinished call can never be a retry, so it
    // is no call to check (its file changes still count when it finishes).
    if (extra.has(call) || standIn(source, call) || !completed) continue;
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
      row.unchanged ??= 0;
      row.after_change ??= 0;
      row.calls++;
      if (previous !== undefined) {
        if (previous === changes) row.unchanged++;
        else row.after_change++;
      }
    }
  }
  // A mixed patch can be the only appearance of a tool in the table.
  for (const part of extra) {
    if (part.tool && !tools.has(part.tool)) tools.set(part.tool, { ...empty(), reasons: ["patch_part"] });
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
