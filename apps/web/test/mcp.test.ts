import assert from "node:assert/strict";
import { test } from "node:test";
import { elapsed, failures, usagePath } from "../src/mcp.ts";

test("failure percentages appear from twenty calls", () => {
  const row = { tool: "move", sessions: 1, duration_ms: null, not_run: 0, failed: 1, last_used: "" };
  assert.equal(failures({ ...row, calls: 3 }), "1 failed of 3");
  assert.doesNotMatch(failures({ ...row, calls: 19 }), /%/);
  assert.match(failures({ ...row, calls: 20 }), /5%/);
  assert.match(failures({ ...row, calls: 1000 }), /<1%/);
  assert.match(failures({ ...row, calls: 1000, failed: 999 }), />99%/);
  assert.match(failures({ ...row, calls: 1000, failed: 1000 }), /100%/);
  assert.match(failures({ ...row, calls: 1000, failed: 0 }), /\(0%\)/);
});

test("reported time distinguishes fast calls from zero and missing durations", () => {
  assert.deepEqual([null, 0, 30, 999, 1000].map(elapsed), ["–", "0s", "30 ms", "999 ms", "1s"]);
});

test("tool drill-down preserves dot names and filters through URL normalization", () => {
  for (const server of [".", ".."]) {
    const url = new URL(usagePath("?tool=codex", server), "https://example.org");
    assert.equal(url.pathname, "/mcp");
    assert.equal(url.searchParams.get("server"), server);
    assert.equal(url.searchParams.get("tool"), "codex");
  }
  assert.equal(usagePath("", "."), "/mcp?server=.");
  assert.equal(usagePath("?tool=codex", "a/b"), "/mcp/a%2Fb?tool=codex");
});
