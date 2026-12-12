import type { McpServerRow, McpToolRow } from "@sessionly/schema";
import { count, percent } from "./format.ts";

export function failures({ failed, calls }: McpServerRow | McpToolRow): string {
  const counts = `${count(failed)} failed of ${count(calls)}`;
  return calls < 20 ? counts : `${counts} (${percent(failed / calls)})`;
}
