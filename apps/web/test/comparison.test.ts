import assert from "node:assert/strict";
import { test } from "node:test";
import { LOW_N, MIN_N, statusOf, type CompareGroup, type CompareStat } from "@sessionly/schema";
import * as c from "../src/comparison.ts";
import { percent, usd } from "../src/format.ts";

const NOW = Date.parse("2026-12-06T12:34:00Z");

const stat = (n: number, value: number | null, median: number | null = value, p25: number | null = median, p75: number | null = median): CompareStat => ({
  n,
  value,
  median,
  p25,
  p75,
  status: statusOf(n),
});

test("a figure shows its value, its median and its n; marked under LOW_N; a dash and too few under MIN_N", () => {
  assert.deepEqual(c.statCell(stat(LOW_N, 0.42, 0.4, 0.2, 0.6), percent), {
    text: "42%",
    median: "median 40%",
    under: `n=${LOW_N}`,
    marker: "",
    title: "The middle half of sessions: 20% to 60%.",
  });
  const low = c.statCell(stat(MIN_N, 1.5), usd);
  assert.deepEqual([low.text, low.median, low.under, low.marker], ["$1.50", "median $1.50", `n=${MIN_N}`, "low sample"]);
  // what a server sends below the least is null: whatever it is, no number is shown
  const few = c.statCell({ n: MIN_N - 1, value: 0.9, median: 0.9, p25: 0.9, p75: 0.9, status: "insufficient" }, percent);
  assert.deepEqual([few.text, few.median, few.under, few.marker], ["–", "", `n=${MIN_N - 1} · too few`, ""]);
  assert.match(few.title, new RegExp(`below ${MIN_N}`));
  // enough, and nothing to work it out from: kept nothing to divide by
  assert.deepEqual([c.statCell(stat(12, null), usd).text, c.statCell(stat(12, null), usd).under], ["–", "n=12"]);
  // a figure that has no median shows none
  assert.equal(c.statCell(stat(40, 0.5), percent, false).median, "");
});

test("a mean outside the middle half of sessions is skewed", () => {
  assert.equal(c.skewed(stat(40, 0.9, 0.4, 0.3, 0.5)), true);
  assert.equal(c.skewed(stat(40, 0.1, 0.4, 0.3, 0.5)), true);
  assert.equal(c.skewed(stat(40, 0.45, 0.4, 0.3, 0.5)), false);
  // its ends are inside
  assert.equal(c.skewed(stat(40, 0.5, 0.4, 0.3, 0.5)), false);
  assert.equal(c.skewed(stat(5, null)), false);
});

test("the settings ask for what is not the default, and nothing else", () => {
  assert.equal(c.settingsQuery(c.DEFAULTS), "");
  const since = new Date(Date.parse("2026-12-06T12:00:00Z") - 90 * 86_400_000).toISOString();
  assert.equal(c.requestOf(c.DEFAULTS, NOW), `/compare?since=${encodeURIComponent(since)}`);
  assert.equal(c.requestOf({ ...c.DEFAULTS, period: "all" }, NOW), "/compare");
  const set: c.Settings = {
    period: "30",
    user: "ann@example.com",
    repo: "github.com/acme/web",
    where: "cloud",
    tools: ["codex", "claude-code"],
    lines_min: 17,
    lines_max: 40,
    by: "tool_model",
    age: "30d",
    common_users: true,
    common_repos: false,
  };
  const asked = new URLSearchParams(c.requestOf(set, NOW).split("?")[1]);
  assert.deepEqual(Object.fromEntries(asked), {
    since: new Date(Date.parse("2026-12-06T12:00:00Z") - 30 * 86_400_000).toISOString(),
    user_is: "ann@example.com",
    repo_is: "github.com/acme/web",
    runtime: "cloud",
    tools: "codex,claude-code",
    lines_min: "17",
    lines_max: "40",
    by: "tool_model",
    age: "30d",
    common_users: "true",
  });
  // into the address and back
  assert.deepEqual(c.settingsFrom(c.settingsQuery(set)), set);
  assert.deepEqual(c.settingsFrom(""), c.DEFAULTS);
});

test("what an address has that the page does not offer is the default", () => {
  assert.deepEqual(
    c.settingsFrom("?period=365&by=user&age=2d&ran=moon&lines_min=-3&lines_max=1e3&common_users=yes&tools=,codex,,codex"),
    { ...c.DEFAULTS, tools: ["codex"] },
  );
});

test("task sizes are the sessions' own thirds, as whole lines", () => {
  const thirds: [number, number] = [16.7, 40];
  assert.deepEqual(c.sizeBounds("any", thirds), { lines_min: null, lines_max: null });
  assert.deepEqual(c.sizeBounds("small", thirds), { lines_min: 1, lines_max: 17 });
  assert.deepEqual(c.sizeBounds("medium", thirds), { lines_min: 17, lines_max: 40 });
  assert.deepEqual(c.sizeBounds("large", thirds), { lines_min: 40, lines_max: null });
  // with no sessions to have thirds, any size
  assert.deepEqual(c.sizeBounds("large", null), { lines_min: null, lines_max: null });
  // a third of them added one line: small is still of some, from one to below two
  assert.deepEqual(c.sizeBounds("small", [1, 4]), { lines_min: 1, lines_max: 2 });
  assert.equal(c.sizeOf({ lines_min: 17, lines_max: 40 }, thirds), "medium");
  assert.equal(c.sizeOf({ lines_min: null, lines_max: null }, thirds), "any");
  // set by hand, or of other thirds: none of them
  assert.equal(c.sizeOf({ lines_min: 5, lines_max: 40 }, thirds), null);
  // every size where the cuts differ; no medium where they are the same line, which would be of no session
  assert.deepEqual(c.sizesOf(thirds), ["any", "small", "medium", "large"]);
  assert.deepEqual(c.sizesOf([100, 100]), ["any", "small", "large"]);
  assert.deepEqual(c.sizesOf([1, 1]), ["any", "small", "large"]);
  assert.deepEqual(c.sizesOf(null), ["any"]);
  // by the server's count of each, only the ones that hold a session: 3, 3, 3, 3, 10 and 20 lines leave none under 3,
  // and 1, 1, 1, 5, 5 and 5 none from 2 to 4, though the cuts differ
  assert.deepEqual(c.sizesOf([3, 5.34], [0, 4, 2]), ["any", "medium", "large"]);
  assert.deepEqual(c.sizesOf([1, 5], [3, 0, 3]), ["any", "small", "large"]);
  assert.deepEqual(c.sizesOf(thirds, [4, 5, 0]), ["any", "small", "medium"]);
  assert.deepEqual(c.sizesOf(thirds, null), ["any", "small", "medium", "large"]);
  assert.deepEqual(c.sizesOf(null, [1, 1, 1]), ["any"]);
  // the one chosen stays to be seen and left, though it holds none now; but never a medium of no range
  assert.deepEqual(c.sizesOf(thirds, [4, 5, 0], "large"), ["any", "small", "medium", "large"]);
  assert.deepEqual(c.sizesOf([100, 100], [4, 0, 5], "medium"), ["any", "small", "large"]);
  // named by the lines the filter takes: to below the next cut
  const names = (t: [number, number]) => (["any", "small", "medium", "large"] as const).map((size) => c.sizeName(size, t));
  assert.deepEqual(names([16.67, 39.33]), ["Any size", "Small: under 17 lines", "Medium: 17 to 39 lines", "Large: 40 lines or more"]);
  assert.deepEqual(names([1, 3]), ["Any size", "Small: 1 line", "Medium: 2 lines", "Large: 3 lines or more"]);
  for (const t of [[16.67, 39.33], [1, 3], [2.5, 1200]] as [number, number][]) {
    const medium = c.sizeBounds("medium", t);
    assert.ok(c.sizeName("medium", t).includes(String(medium.lines_min)));
    assert.equal(c.sizeBounds("large", t).lines_min, medium.lines_max);
  }
  assert.equal(c.sizeOf({ lines_min: 100, lines_max: 100 }, [100, 100]), null);
  assert.equal(c.sizeOf({ lines_min: 100, lines_max: null }, [100, 100]), "large");
});

test("the agents chosen are two at least, and all of them is none chosen", () => {
  const present = ["claude-code", "codex", "cursor"];
  assert.deepEqual(c.toggleTool([], present, "cursor"), ["claude-code", "codex"]);
  assert.deepEqual(c.toggleTool(["claude-code", "codex"], present, "cursor"), []);
  // not down to one
  assert.deepEqual(c.toggleTool(["claude-code", "codex"], present, "codex"), ["claude-code", "codex"]);
  // in the order they are listed in
  assert.deepEqual(c.toggleTool(["codex", "cursor"], [...present, "grok"], "claude-code"), ["claude-code", "codex", "cursor"]);
  // An agent chosen in another period, that has no session now, does not count towards the two.
  const now = ["claude-code", "codex", "grok"];
  assert.deepEqual(c.toggleTool(["claude-code", "codex", "cursor"], now, "codex"), ["claude-code", "codex", "cursor"]);
  assert.deepEqual(c.chosenOf(["claude-code", "codex", "cursor"], now), ["claude-code", "codex"]);
  assert.deepEqual(c.chosenOf(["cursor"], now), now);
  assert.deepEqual(c.chosenOf([], now), now);
  // one left of those chosen is every one: one alone is compared with nothing
  assert.deepEqual(c.chosenOf(["codex", "cursor"], now), now);
});

test("settings are put right for the agents there are: what is asked is what the chips show", () => {
  const now = ["claude-code", "codex", "grok"];
  const off = { common_users: false, common_repos: false };
  // codex and cursor were chosen, and cursor has no session now: every agent, as the chips show
  assert.deepEqual(c.fitted({ tools: ["codex", "cursor"], ...off }, now), { tools: [] });
  assert.deepEqual(c.fitted({ tools: ["claude-code", "codex", "cursor"], ...off }, now), { tools: ["claude-code", "codex"] });
  assert.equal(c.fitted({ tools: ["claude-code", "codex"], ...off }, now), null);
  assert.equal(c.fitted({ tools: [], common_users: true, common_repos: false }, now), null);
  // one agent: no control that needs two, which is then not on the page
  assert.deepEqual(c.fitted({ tools: [], common_users: true, common_repos: false }, ["codex"]), { common_users: false, common_repos: false });
  // no agent at all: nothing to tell them by, and nothing is changed
  assert.equal(c.fitted({ tools: ["codex", "cursor"], common_users: true, common_repos: false }, []), null);
});

test("a row is named by its agent, and a model or version not recorded says so", () => {
  const g = { tool: "claude-code", model: "claude-opus-5", version: "2.1.302" };
  assert.equal(c.groupName(g, "tool"), "Claude Code");
  assert.equal(c.groupName(g, "tool_model"), "Claude Code · opus-5");
  assert.equal(c.groupName(g, "tool_version"), "Claude Code 2.1.302");
  assert.equal(c.groupName({ tool: "grok", model: null, version: null }, "tool_version"), "Grok · version not recorded");
  assert.equal(c.groupName({ tool: "cursor", model: null, version: null }, "tool_model"), "Cursor · model not recorded");
});

test("a cost basis is the agents' own figures, estimates, both or none", () => {
  const basis = (recorded: number, estimated: number) => c.costBasis({ cost_basis: { recorded, estimated, none: 0 } });
  assert.deepEqual([basis(3, 0), basis(0, 3), basis(2, 1), basis(0, 0)], ["recorded", "estimated", "mixed", "none"]);
});

test("there is something to compare once two rows have enough sessions", () => {
  const rows = (...sessions: number[]) => ({ groups: sessions.map((n) => ({ sessions: { sessions: n } }) as CompareGroup) });
  assert.equal(c.enoughToCompare(rows(MIN_N, MIN_N)), true);
  assert.equal(c.enoughToCompare(rows(100, MIN_N - 1)), false);
  assert.equal(c.enoughToCompare(rows(100)), false);
});
