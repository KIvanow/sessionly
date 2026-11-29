import assert from "node:assert/strict";
import { test } from "node:test";
import { compareShares, differenceInterval, outcomesCsv, ratioInterval, shareText, wilson } from "../src/compare.ts";
import { ofEnough, outcomeCiRows, outcomeRows, rowBadges } from "../src/pull.ts";

const near = (actual: number, expected: number, digits = 3) => assert.ok(Math.abs(actual - expected) < 10 ** -digits, `${actual} is not ${expected}`);

test("Wilson's interval stays within 0 to 1 and says something at 0 of n", () => {
  assert.equal(wilson(0, 0), null);
  const [low, high] = wilson(0, 10)!;
  assert.equal(low, 0);
  near(high, 0.2775);
  near(wilson(0, 100)![1], 0.037);
  const [l, h] = wilson(5, 41)!;
  near(l, 0.0532);
  near(h, 0.2554);
  assert.deepEqual(wilson(7, 7)!.map((n) => n <= 1), [true, true]);
  assert.equal(wilson(7, 7)![1], 1);
});

test("the ratio of two shares has its interval from theirs, open above when the second had none", () => {
  const [low, high] = ratioInterval(20, 100, 10, 100)!;
  assert.ok(low > 1 && low < 1.1 && high > 3.5 && high < 4.5, `${low}–${high}`);
  assert.equal(ratioInterval(0, 50, 5, 50)![0], 0);
  assert.equal(ratioInterval(5, 50, 0, 50)![1], Infinity);
  assert.equal(ratioInterval(1, 0, 1, 10), null);
  // The same shares: an interval around 1.
  const [a, b] = ratioInterval(10, 50, 10, 50)!;
  assert.ok(a < 1 && b > 1);
  const [d1, d2] = differenceInterval(0, 40, 6, 40)!;
  assert.ok(d1 < -0.25 && d2 < 0 && d2 > -0.06, `${d1}–${d2}`);
});

test("two groups compare only with enough of each, and always with the interval", () => {
  const side = (name: string, k: number, n: number) => ({ name, k, n });
  assert.equal(compareShares(side("Cursor", 3, 9), side("Codex", 4, 40)).text, "too few to compare");
  assert.match(compareShares(side("Cursor", 3, 9), side("Codex", 4, 40)).label, /Cursor has 9, and 10 are needed/);
  assert.equal(compareShares(side("Cursor", 0, 20), side("Codex", 0, 30)).text, "neither had any (0 of 20, 0 of 30)");
  // A clear difference is said as a ratio of the first to the second, with its interval.
  assert.equal(compareShares(side("Cursor", 40, 100), side("Codex", 10, 100)).text, "Cursor: 4.00× Codex's (2.16–7.50)");
  assert.match(compareShares(side("Cursor", 40, 100), side("Codex", 10, 100)).label, /4\.00 times as often as Codex, 95% interval/);
  // One that is not: no "×" of its own, the interval only.
  assert.equal(compareShares(side("Cursor", 12, 100), side("Codex", 10, 100)).text, "no clear difference (0.55–2.60×)");
  // A bound just past 1 is shown so, and never rounded onto it: the words and the interval agree.
  assert.equal(compareShares(side("Cursor", 20, 40), side("Codex", 11, 40)).text, "Cursor: 1.82× Codex's (1.03–3.28)");
  assert.equal(compareShares(side("Cursor", 11, 11), side("Codex", 7, 11)).text, "Cursor: 1.57× Codex's (1.04–2.83)");
  // Small ratios to two figures, not "0.0×".
  assert.equal(compareShares(side("Cursor", 1, 100), side("Codex", 40, 100)).text, "Cursor: 0.025× Codex's (0.0044–0.14)");
  // None on one side: the difference in points.
  assert.equal(compareShares(side("Cursor", 0, 40), side("Codex", 6, 40)).text, "−15 points (−29 to −3)");
  assert.equal(compareShares(side("Cursor", 0, 12), side("Codex", 1, 12)).text, "no clear difference: −8 points (−35 to +17)");
  // A small difference to a tenth of a point, never "−0", and a bound near 0 that is not 0 shown so.
  assert.equal(compareShares(side("Cursor", 0, 300), side("Codex", 1, 300)).text, "no clear difference: −0.3 points (−2 to +1)");
  assert.equal(compareShares(side("Cursor", 3, 10), side("Codex", 0, 13)).text, "+30 points (+0.2 to +60)");
  assert.equal(shareText(5, 41), "12% (5 of 41, 5–26%)");
  // Below one percent to one figure, and counts with their separators.
  assert.equal(shareText(1, 300), "0.3% (1 of 300, 0.06–2%)");
  assert.equal(shareText(1284, 2000), "64% (1,284 of 2,000, 62–66%)");
  assert.equal(shareText(0, 0), "–");
});

const at = (more: Record<string, number> = {}) => ({
  pulls_reached: 0,
  pulls_total: 0,
  agent_lines: 0,
  pulls_reverted: 0,
  revert_commits: 0,
  agent_lines_reverted: 0,
  fix_commits: 0,
  likely_fix_commits: 0,
  agent_lines_fixed: 0,
  sessions_fixed: 0,
  rework_commits: 0,
  agent_lines_reworked: 0,
  ...more,
});

test("counts a server from before them does not send are not taken for none", () => {
  const old = { groups: [], total: { outcomes_1d: at(), outcomes_7d: at({ pulls_reached: 3 }), outcomes_30d: at(), ci: { heads_with_ci: 1 } } };
  const rows = outcomeRows(old, "7d")!;
  assert.equal(rows.total.pulls_fixed, undefined);
  assert.equal(outcomeCiRows(old)!.total.pulls_arrival_known, undefined);
  const now = outcomeRows({ ...old, total: { ...old.total, outcomes_7d: at({ pulls_reached: 3, pulls_fixed: 0 }) } }, "7d")!;
  assert.equal(now.total.pulls_fixed, 0);
});

test("a CSV of the summary is plain ASCII, quoted, says its total and what it left out, and a model name is never a formula", () => {
  const ages = { "1d": at({ pulls_reached: 2, pulls_total: 2 }), "7d": at({ pulls_reached: 1, pulls_total: 2, pulls_fixed: 1, agent_lines: 1284, agent_lines_fixed: 3 }) };
  const csv = outcomesCsv(
    [
      { key: '=HYPERLINK("x")', ages, ci: undefined },
      { key: "llama-größer", ages: {}, ci: undefined },
      { key: null, ages: { ...ages, "7d": { ...ages["7d"], pulls_mixed: 2 } }, ci: undefined },
    ],
    {
      by: "model",
      repo: null,
      since: "2026-10-01T00:00:00.000Z",
      until: null,
      oneGroupOnly: true,
      cohorts: null,
      generated_at: "2026-11-29T10:00:00.000Z",
      server_version: "0.9.0",
    },
  );
  const lines = csv.split("\r\n");
  const [head] = lines;
  const column = (name: string) => head!.split(",").indexOf(`"${name}"`);
  const field = (line: string, name: string) => line.split(",")[column(name)];
  assert.ok(head!.startsWith('"clock","by","row","group","age"'));
  // a group's 7 days, the formula made plain text
  assert.match(lines[2]!, /^"merge","model","group","'=HYPERLINK\(""x""\)","7d",/);
  // raw numbers, no thousands separators; a share and its interval as fractions, for all five
  assert.equal(field(lines[2]!, "agent_lines"), "1284");
  assert.deepEqual(["fixed_k", "fixed_n", "fixed_share"].map((c) => field(lines[2]!, c)), ["1", "1", "1"]);
  assert.ok(column("base_red_high") > 0 && column("red_on_arrival_share") > 0);
  // a group with nothing at an age: a row of blanks, not a failure; a name in ASCII
  assert.match(lines[4]!, /"llama-gr\\u00f6\\u00dfer","1d"/);
  assert.equal(field(lines[4]!, "pulls_reached"), "");
  // the total is said to be one, and what was left out at each age comes with every row
  assert.match(lines[8]!, /^"merge","model","total","","7d",/);
  assert.equal(field(lines[2]!, "mixed_left_out"), "2");
  assert.ok(/^[\x00-\x7f]*$/.test(csv), "not ASCII");
  assert.equal(lines.length, 11);
});

test("a merged pull request's badges say what happened in words, and none from a server before them", () => {
  assert.deepEqual(rowBadges({}), []);
  const badges = rowBadges({ later: { age: "30d", reverted: true, fix_commits: 2, likely_fix_commits: 1 }, merge_ci_state: "failure" });
  assert.deepEqual(badges.map((b) => b.text), ["reverted", "2 fixes", "base red"]);
  assert.match(badges[1]!.title, /within 30 days of merging \(1 likely\): linked, not caused/);
  assert.deepEqual(rowBadges({ later: { age: "7d", reverted: false, fix_commits: 1, likely_fix_commits: 0 }, merge_ci_state: "success" }).map((b) => b.text), ["1 fix"]);
});

test("a group's CI share below the floor is too few", () => {
  assert.equal(ofEnough(1, 3), "too few (1 of 3)");
  assert.equal(ofEnough(2, 10), "20% (2 of 10)");
  assert.equal(ofEnough(0, 0), "–");
});
