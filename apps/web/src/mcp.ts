import type { McpServerRow, McpToolRow } from "@sessionly/schema";
import { count, duration, percent } from "./format.ts";

export function failures({ failed, calls }: McpServerRow | McpToolRow): string {
  const counts = `${count(failed)} failed of ${count(calls)}`;
  if (calls < 20) return counts;
  const rounded = percent(failed / calls);
  const rate = rounded === "0%" && failed > 0 ? "<1%" : rounded === "100%" && failed < calls ? ">99%" : rounded;
  return `${counts} (${rate})`;
}

export function elapsed(ms: number | null): string {
  if (ms === null) return "–";
  return ms > 0 && ms < 1000 ? `${ms} ms` : duration(ms);
}

export function usagePath(search: string, server?: string): string {
  // Browsers resolve dot segments before sending the request, even when escaped.
  if (server === "." || server === "..") {
    const params = new URLSearchParams(search);
    params.set("server", server);
    return `/mcp?${params}`;
  }
  return (server ? `/mcp/${encodeURIComponent(server)}` : "/mcp") + search;
}
