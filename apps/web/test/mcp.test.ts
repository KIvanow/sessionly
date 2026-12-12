import assert from "node:assert/strict";
import { test } from "node:test";
import { failures } from "../src/mcp.ts";

test("failure percentages appear from twenty calls", () => {
  const row = { tool: "move", sessions: 1, duration_ms: null, not_run: 0, failed: 1, last_used: "" };
  assert.equal(failures({ ...row, calls: 3 }), "1 failed of 3");
  assert.doesNotMatch(failures({ ...row, calls: 19 }), /%/);
  assert.match(failures({ ...row, calls: 20 }), /5%/);
});
