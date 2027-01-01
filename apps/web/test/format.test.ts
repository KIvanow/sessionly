import assert from "node:assert/strict";
import { test } from "node:test";
import { MIN_N } from "@sessionly/schema";
import * as f from "../src/format.ts";
import { MIN_PULLS } from "../src/pull.ts";

test("retry rates distinguish a small rate from zero and missing data", () => {
  assert.equal(f.retryRate(null), "–");
  assert.equal(f.retryRate(0), "0.00");
  assert.equal(f.retryRate(0.001), "<0.01");
  assert.equal(f.retryRate(0.246), "0.25");
  assert.match(f.retryReason(null), /not counted yet/);
  assert.match(f.retryReason(["grok_edit"]), /Grok file edits are not checked/);
  assert.match(f.retryReason(["missing_command_key"]), /no retry key/);
  assert.match(f.retryReason(["patch_part"]), /first file/);
  assert.equal(f.retryCoverage({ uncounted: 4, pending: 1, partial: 2 }), "1 pending, 3 without usable calls, 2 partly counted");
});

test("numbers and money", () => {
  assert.equal(f.count(1284.4), "1,284");
  assert.equal(f.compact(9_999), "9,999");
  assert.equal(f.compact(12_940), "12.9K");
  assert.equal(f.compact(40_386), "40.4K");
  assert.equal(f.compact(250_000), "250K");
  assert.equal(f.compact(4_200_000), "4.2M");
  assert.equal(f.usd(0.0042), "$0.0042");
  // what one line cost is shown to the places that say something; other costs as they were
  assert.equal(f.usdEach(0.00004), "$0.000040");
  assert.equal(f.usdEach(0.0042), "$0.0042");
  assert.equal(f.usdEach(1.5), "$1.50");
  assert.equal(f.usdEach(0.0149), "$0.015");
  assert.equal(f.usdEach(0.1), "$0.10");
  assert.equal(f.usdEach(0.00999), "$0.010");
  assert.equal(f.usd(0.00004), "$0.0000");
  assert.equal(f.usd(0), "$0.00");
  assert.equal(f.usd(5099.957), "$5,099.96");
  assert.equal(f.usdCompact(4.2), "$4.20");
  assert.equal(f.usdCompact(1284), "$1,284");
  assert.equal(f.usdCompact(12_940), "$12.9K");
  assert.equal(f.cost(null, null), "–");
  assert.equal(f.cost(2, "recorded"), "$2.00");
  assert.equal(f.cost(2, "partial_estimate"), "~$2.00");
  // one that leaves requests out is a floor
  assert.equal(f.cost(6.52, "partial_estimate", f.usd, true), "at least ~$6.52");
  assert.equal(f.cost(null, "partial_estimate", f.usd, true), "–");
});

test("a session's cost: none when it priced nothing, a floor when it left requests out, with the models it left out", () => {
  const opus = { model: "claude-opus-5-5", requests: 3, estimated_cost_usd: 6.52 };
  const fable = { model: "claude-fable-5-2", requests: 4, estimated_cost_usd: null };
  const astra = { model: "gpt-6.3-astra", requests: 2 };
  // as an older collector sent it: a partial estimate of nothing
  assert.deepEqual(f.sessionCost({ cost: { total_usd: 0, source: "partial_estimate", unpriced_requests: 6 }, usage: [fable, astra] }), {
    usd: null,
    source: null,
    floor: false,
    unpriced: ["claude-fable-5-2", "gpt-6.3-astra"],
  });
  // and Codex's, which priced a response that used no tokens at nothing
  assert.equal(f.sessionCost({ cost: { total_usd: 0, source: "partial_estimate", unpriced_requests: 1 }, usage: [{ ...astra, estimated_cost_usd: 0 }] }).usd, null);
  assert.deepEqual(f.sessionCost({ cost: { total_usd: 6.52, source: "partial_estimate", unpriced_requests: 4 }, usage: [opus, fable] }), {
    usd: 6.52,
    source: "partial_estimate",
    floor: true,
    unpriced: ["claude-fable-5-2"],
  });
  // a recorded run covers requests it could not price: not a floor
  assert.deepEqual(f.sessionCost({ cost: { total_usd: 20, source: "recorded", unpriced_requests: 0 }, usage: [opus, fable] }), {
    usd: 20,
    source: "recorded",
    floor: false,
    unpriced: [],
  });
  assert.deepEqual(f.sessionCost({ usage: [fable] }), { usd: null, source: null, floor: false, unpriced: ["claude-fable-5-2"] });
});

test("agents and models", () => {
  assert.equal(f.toolName("claude-code"), "Claude Code");
  assert.equal(f.toolName("grok"), "Grok");
  assert.equal(f.toolName("opencode"), "OpenCode");
  assert.equal(f.toolName("some-new-agent"), "some-new-agent");
  assert.equal(f.modelName("claude-opus-5-5"), "opus-5-5");
  assert.equal(f.modelName("grok-4.7-build"), "grok-4.7-build");
  assert.equal(f.activeTime(0), "–");
  assert.equal(f.activeTime(7_000), "7s");
  assert.equal(f.groupCost({ cost_usd: 0, sessions: 3, sessions_without_cost: 3 }), "–");
  assert.equal(f.groupCost({ cost_usd: 2, sessions: 3, sessions_without_cost: 1 }), "$2.00");
  assert.equal(f.groupCost({ cost_usd: 0, sessions: 0, sessions_without_cost: 0 }), "$0.00");
  // one of its sessions leaves requests out: the cost is a floor
  assert.equal(f.groupCost({ cost_usd: 8.52, sessions: 4, sessions_without_cost: 2, sessions_with_cost_partial: 1 }), "at least $8.52");
});

test("time and shares", () => {
  assert.equal(f.duration(7_000), "7s");
  assert.equal(f.duration(843_000), "14m 3s");
  assert.equal(f.duration(203_760_000), "56h 36m");
  assert.equal(f.duration(-5), "0s");
  assert.equal(f.average(3, 2), "1.5");
  assert.equal(f.average(4, 2), "2");
  assert.equal(f.average(1, 3), "0.3");
  assert.equal(f.average(1, 0), "–");
  assert.equal(f.shareOf(660, 663), "99%");
  assert.equal(f.shareOf(663, 663), "100%");
  assert.equal(f.shareOf(1, 1000), "1%");
  assert.equal(f.shareOf(0, 10), "0%");
  assert.equal(f.shareOf(5, 10), "50%");
  assert.equal(f.shareOf(0, 0), "–");
  assert.equal(f.percent(0.4183), "42%");
  assert.equal(f.percent(null), "–");
  assert.equal(f.share(1, 0), null);
  const r = { files_measured: 4, files_rewritten: 1, lines_added: 40, lines_surviving: 30 };
  assert.equal(f.rewriteRate(r), 0.25);
  assert.equal(f.linesKept(r), 0.75);
  assert.equal(f.rewriteRate(null), null);
  assert.equal(f.linesKept({ ...r, lines_added: 0 }), null);
  assert.equal(f.dayLabel("2026-11-13"), "Nov 13");
  assert.equal(f.dayLabel("(unknown)"), "(unknown)");
  assert.equal(f.dateTime(null), "–");
  assert.equal(f.dateTime("not a date"), "–");
});

test("repository names", () => {
  assert.equal(f.repoName("github.com/acme/web"), "acme/web");
  assert.equal(f.repoName("~/src/thing"), "src/thing");
  assert.equal(f.repoName("solo"), "solo");
  assert.equal(f.repoName("~"), "home directory");
  assert.equal(f.repoName(null), "–");
  // the group of the sessions in no repository
  assert.equal(f.repoName("(unknown)"), "no repository");
  // in a list of choices, two that would read the same are named in full
  const choices = ["github.com/acme/web", "gitlab.com/acme/web", "github.com/acme/api", "~/src/web", "~/acme/web"];
  assert.deepEqual(choices.map(f.repoChoiceName(choices)), ["github.com/acme/web", "gitlab.com/acme/web", "acme/api", "src/web", "~/acme/web"]);
  assert.deepEqual(["github.com/acme/web", "(unknown)", "~"].map(f.repoChoiceName(["github.com/acme/web", "(unknown)", "~"])), ["acme/web", "no repository", "home directory"]);
});

test("the cost series is continuous and switches to weeks for long ranges", () => {
  const day = (key: string, cost_usd: number) => ({ key, cost_usd, sessions: 1, sessions_without_cost: 0 });
  const days = f.costSeries([day("2026-11-03", 2), day("2026-11-01", 1), day("(unknown)", 9)]);
  assert.deepEqual(
    days.map((b) => [b.start, b.cost_usd, b.sessions, b.span]),
    [["2026-11-01", 1, 1, "day"], ["2026-11-02", 0, 0, "day"], ["2026-11-03", 2, 1, "day"]],
  );
  assert.deepEqual(f.costSeries([]), []);

  // 2026-06-03 is a Wednesday; its week starts Monday 2026-06-01.
  const weeks = f.costSeries([day("2026-06-03", 1), day("2026-06-07", 2), day("2026-06-08", 4), day("2026-11-13", 8)]);
  assert.equal(weeks[0]!.span, "week");
  assert.deepEqual([weeks[0]!.start, weeks[0]!.cost_usd, weeks[0]!.sessions], ["2026-06-01", 3, 2]);
  assert.deepEqual([weeks[1]!.start, weeks[1]!.cost_usd], ["2026-06-08", 4]);
  assert.equal(weeks[weeks.length - 1]!.cost_usd, 8);
  assert.ok(weeks.length <= 26);
  assert.equal(weeks.reduce((sum, b) => sum + b.cost_usd, 0), 15);
});

test("a session's calls by tool: failed as the header counts them, and apart those that came to no result", () => {
  const calls = [
    { tool: "Bash", status: "ok", duration_ms: 1000 },
    { tool: "Bash", status: "failed", duration_ms: 500 },
    { tool: "Bash", status: "interrupted" },
    { tool: "Edit", status: "denied", duration_ms: 20 },
    { tool: "Edit", status: "failed" },
    { tool: "Bash", status: "no_result" },
    { status: "rejected" },
  ] as const;
  assert.deepEqual(f.toolRows(calls), [
    { tool: "Bash", calls: 4, failed: 1, unfinished: 2, ms: 1500 },
    { tool: "Edit", calls: 2, failed: 1, unfinished: 1, ms: 20 },
    { tool: "?", calls: 1, failed: 0, unfinished: 1, ms: 0 },
  ]);
  // the failed add up to what the session counts as failed
  assert.equal(f.toolRows(calls).reduce((n, r) => n + r.failed, 0), 2);
  assert.deepEqual(f.toolRows(undefined), []);
});

test("shell commands by what a model said they were doing", () => {
  const said = (labels: string[] | null) => ({ labels, confidence: 0.9, model: "command-activity-1" });
  const calls = [
    { tool: "Bash", status: "ok", duration_ms: 100, activity: said(["git"]) },
    { tool: "Bash", status: "failed", duration_ms: 900, activity: said(["test", "git"]) },
    { tool: "Shell", status: "ok", duration_ms: 50, activity: said(["explore"]) },
    // Not sure enough to say, and one no model looked at.
    { tool: "Bash", status: "ok", activity: said(null) },
    { tool: "Bash", status: "ok" },
    { tool: "Read", status: "ok" },
  ] as const;
  assert.deepEqual(f.activityRows(calls), {
    rows: [
      { activity: "git", commands: 2, failed: 1, ms: 1000 },
      { activity: "explore", commands: 1, failed: 0, ms: 50 },
      { activity: "test", commands: 1, failed: 1, ms: 900 },
    ],
    named: 3,
    unnamed: 2,
    models: ["command-activity-1"],
  });
  // No command was looked at: nothing to show, which is not the same as none named.
  assert.equal(f.activityRows([{ tool: "Bash", status: "ok" }]), null);
  assert.equal(f.activityRows(undefined), null);
});

test("axis ticks are round and cover the maximum", () => {
  assert.deepEqual(f.ticks(140), [0, 50, 100, 150]);
  assert.deepEqual(f.ticks(1), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual(f.ticks(0), [0, 1]);
  const t = f.ticks(2059.68);
  assert.ok(t[t.length - 1]! >= 2059.68 && t.length <= 6, String(t));
});

test("what was kept at a fixed age, and of how many sessions", () => {
  const kept = { lines_added: 200, lines_surviving: 182, sessions_reached: 12, sessions_total: 40 };
  assert.equal(f.keptAt(kept), "91%");
  assert.equal(f.keptOf(kept), "12 of 40 sessions");
  // no session has reached the age: a dash, and still how many there are
  const none = { lines_added: 0, lines_surviving: 0, sessions_reached: 0, sessions_total: 1 };
  assert.equal(f.keptAt(none), "–");
  assert.equal(f.keptOf(none), "0 of 1 session");
  assert.equal(f.keptAt(undefined), "–");
  assert.equal(f.keptOf(null), "");
  // below 10 sessions reached, as the comparison has it: too few for a share
  const few = { lines_added: 200, lines_surviving: 178, sessions_reached: 3, sessions_total: 40 };
  assert.equal(f.keptAt(few), "too few");
  assert.equal(f.keptAt({ ...few, sessions_reached: 10 }), "89%");
  assert.equal(f.keptOf(few), "3 of 40 sessions");
  // no session at all: the cell reads as a dash, with nothing to say it is of
  const nothing = { lines_added: 0, lines_surviving: 0, sessions_reached: 0, sessions_total: 0 };
  assert.equal(f.keptAt(nothing) + f.keptOf(nothing), "–");
  const noOutcomes = { sessions_reached: 0, sessions_total: 0, sessions_with_fix: 0, sessions_reverted: 0 } as any;
  assert.equal(f.fixedAt(noOutcomes) + f.keptOf(noOutcomes), "–");
  assert.equal(f.revertedAt(noOutcomes) + f.keptOf(noOutcomes), "–");
});

test("the dashboard's least number of sessions and pull requests for a share is the comparison's", () => {
  assert.deepEqual([f.MIN_SESSIONS, MIN_PULLS], [MIN_N, MIN_N]);
});

test("what later commits did: of the sessions counted at an age, and per session in a few words", () => {
  const at = { sessions_reached: 8, sessions_total: 20, lines_tracked: 400, sessions_with_fix: 2, fix_commits: 3, likely_fix_commits: 1, lines_fixed: 6, sessions_reverted: 1, revert_commits: 1, lines_reverted: 40, rework_commits: 4, lines_reworked: 9, by_agent: [] };
  // below 10 sessions counted, a count and "too few"; none of them a dash
  assert.equal(f.fixedAt(at), "2 (too few)");
  assert.equal(f.fixedAt({ ...at, sessions_with_fix: 0 }), "–");
  assert.equal(f.revertedAt({ ...at, sessions_reverted: 0 }), "–");
  assert.equal(f.fixedAt({ ...at, sessions_with_fix: 0, sessions_reached: 10 }), "0%");
  assert.equal(f.fixedAt({ ...at, sessions_reached: 10 }), "20%");
  // per 1,000 too, only from 10 sessions
  assert.equal(f.fixedPerThousand(at), "");
  assert.equal(f.fixedPerThousand({ ...at, sessions_reached: 10 }), "15.0 lines changed by fixes per 1,000 tracked");
  assert.equal(f.fixedPerThousand({ lines_fixed: 0, lines_tracked: 0, sessions_reached: 20 }), "");
  // which agents' sessions made the fixes, and the rest
  assert.equal(f.fixesBy(at), "");
  assert.equal(f.fixesBy({ ...at, by_agent: [{ source: "cursor", fix_commits: 2 }, { source: "codex", fix_commits: 0 }] }), "2 by Cursor, 1 by no agent known");
  assert.equal(f.fixesBy({ fix_commits: 1, by_agent: [{ source: "claude-code", fix_commits: 1 }] }), "1 by Claude Code");
  // an agent of any name is named as it is, whatever an object has of its own
  assert.equal(f.fixesBy({ fix_commits: 1, by_agent: [{ source: "constructor", fix_commits: 1 }] }), "1 by constructor");
  assert.equal(f.revertedAt(at), "1 (too few)");
  assert.equal(f.revertedAt({ ...at, sessions_reached: 20 }), "5%");
  assert.equal(f.keptOf(at), "8 of 20 sessions");
  const none = { ...at, sessions_reached: 0 };
  assert.equal(f.fixedAt(none), "–");
  assert.equal(f.revertedAt(undefined), "–");

  // what a server from before outcomes kept may be anything: nothing counted, and no failure
  for (const odd of ["none", {}, [null, 5]]) assert.deepEqual(f.laterAges(odd as any).map((a) => a.counted), [false, false, false]);
  // and an age of anything: its counts numbers, and of its agents the entries that are ones
  const odd = f.laterAges([
    { checkpoint: "1d", fix_commits: 1, by_agent: [null, 5, "cursor", { source: "cursor", fix_commits: 1 }] },
    { checkpoint: "7d", fix_commits: 1, by_agent: "x" },
    { checkpoint: "30d", fix_commits: "3", rework_commits: {}, revert_commits: Infinity, relanded: "yes", age_seconds: "x" },
  ] as any);
  assert.deepEqual(
    odd.map((a) => [a.name, a.later, a.late, a.counted]),
    [
      ["1d", "1 fix (1 by Cursor)", null, true],
      ["7d", "1 fix", null, true],
      ["30d", "nothing", null, true],
    ],
  );

  const day = 86_400;
  const ages = f.laterAges([
    { checkpoint: "7d", fix_commits: 2, rework_commits: 1, age_seconds: 9 * day, by_agent: [{ source: "cursor", fix_commits: 1 }] },
    { checkpoint: "1d", age_seconds: day },
    { checkpoint: "30d", revert_commits: 1, relanded: true, age_seconds: 30 * day },
  ]);
  assert.deepEqual(
    ages.map((a) => [a.name, a.later, a.late]),
    [
      ["1d", "nothing", null],
      ["7d", "2 fixes (1 by Cursor, 1 by no agent known), 1 rework", 9],
      ["30d", "reverted, relanded", null],
    ],
  );
  assert.deepEqual(f.laterAges(undefined).map((a) => a.later), ["–", "–", "–"]);
  // its lines in no commit read: nothing could change them, which is not that nothing did
  const unlanded = f.laterAges([
    { checkpoint: "1d", lines_tracked: 40, lines_landed: 0, age_seconds: day },
    { checkpoint: "7d", lines_tracked: 40, lines_landed: 12, age_seconds: 7 * day },
    // a collector that did not say
    { checkpoint: "30d", lines_tracked: 40, lines_landed: null, age_seconds: 30 * day },
  ]);
  assert.deepEqual(unlanded.map((a) => a.later), ["its lines were not found in the history read", "nothing", "nothing"]);
  assert.equal(f.laterWords({ checkpoint: "7d", lines_landed: "0" } as any), "nothing");
  // an agent named with anything but a string is none, and no failure
  const unnamed = f.laterAges([{ checkpoint: "7d", fix_commits: 1, by_agent: [{ source: { toString: 1 }, fix_commits: 1 }, { source: ["cursor"], fix_commits: 1 }] }] as any);
  assert.deepEqual(unnamed.map((a) => a.later), ["–", "1 fix", "–"]);
});

test("a session's lines at each age: a dash where it was not measured, and the day where that was late", () => {
  const day = 86_400;
  const ages = f.keptAges([
    { checkpoint: "7d", added: 20, surviving: 15, age_seconds: 7 * day + 3600 },
    { checkpoint: "1d", added: 20, surviving: 19, age_seconds: 3 * day },
  ]);
  assert.deepEqual(ages.map((age) => [age.name, age.kept, age.late, age.lines]), [
    ["1d", "95%", 3, 20],
    ["7d", "75%", null, 20],
    ["30d", "–", null, null],
  ]);
  assert.deepEqual(f.keptAges(undefined).map((age) => age.kept), ["–", "–", "–"]);
  // what a server from before checkpoints kept may be anything: nothing measured, and no failure
  for (const odd of ["none", {}, [null, 5]]) assert.deepEqual(f.keptAges(odd as any).map((age) => age.lines), [null, null, null]);
  // and an age of anything: its counts numbers
  const odd = f.keptAges([
    { checkpoint: "1d", added: {}, surviving: 3, age_seconds: "x" },
    { checkpoint: "7d", added: 20, surviving: "15", age_seconds: Infinity },
  ] as any);
  assert.deepEqual(odd.map((age) => [age.name, age.kept, age.late, age.lines]), [
    ["1d", "–", null, 0],
    ["7d", "0%", null, 20],
    ["30d", "–", null, null],
  ]);
  assert.equal(f.takenLate(30 * day, 30), null);
  assert.equal(f.takenLate(31 * day, 30), 31);
});

test("a count is said with its word, one of it without the s", () => {
  assert.deepEqual([0, 1, 2, 1284].map((n) => f.counted(n, "prompt")), ["0 prompts", "1 prompt", "2 prompts", "1,284 prompts"]);
  assert.equal(f.counted(1, "tool call"), "1 tool call");
  assert.deepEqual([1, 3].map((n) => f.counted(n, "session has", "sessions have")), ["1 session has", "3 sessions have"]);
});

test("a session and an active hour cost what the sessions with a cost figure did, over those alone", () => {
  const total = { cost_usd: 50, sessions: 20, sessions_without_cost: 10, active_ms_with_cost: 10 * 3_600_000, cost_usd_active: 50 };
  // ten at $5 an hour each, and ten with no figure: not $2.50 a session, nor an hour
  assert.deepEqual(f.costRates(total), { priced: 10, session: 5, hour: 5, floor: false });
  assert.deepEqual(f.costRates({ ...total, sessions_without_cost: 0 }), { priced: 20, session: 2.5, hour: 5, floor: false });
  // one of them leaves requests out: both are floors
  assert.deepEqual(f.costRates({ ...total, sessions_with_cost_partial: 1 }), { priced: 10, session: 5, hour: 5, floor: true });
  // ten more with a cost and no active time recorded: in a session's cost, and not in an hour's
  assert.deepEqual(f.costRates({ ...total, cost_usd: 100, sessions: 30 }), { priced: 20, session: 5, hour: 5, floor: false });
  // none with a figure: no cost to show, not one of nothing
  const none = { cost_usd: 0, sessions: 3, sessions_without_cost: 3, active_ms_with_cost: 0, cost_usd_active: 0 };
  assert.deepEqual(f.costRates(none), { priced: 0, session: null, hour: null, floor: false });
  assert.deepEqual(f.costRates({ ...none, sessions: 0, sessions_without_cost: 0 }), { priced: 0, session: null, hour: null, floor: false });
  // and no hour where they have no active time
  assert.deepEqual(f.costRates({ ...total, active_ms_with_cost: 0, cost_usd_active: 0 }), { priced: 10, session: 5, hour: null, floor: false });
});

test("a column of the cost chart whose sessions all lack a cost figure has no cost, not one of nothing", () => {
  const day = (key: string, cost_usd: number, sessions: number, sessions_without_cost: number) => ({ key, cost_usd, sessions, sessions_without_cost });
  const [first, gap, last] = f.costSeries([day("2026-11-01", 0, 3, 3), day("2026-11-03", 4, 2, 1)]);
  assert.deepEqual([first!, gap!, last!].map((b) => [b.sessions_without_cost, f.groupCost(b)]), [[3, "–"], [0, "$0.00"], [1, "$4.00"]]);
  assert.deepEqual([first!, gap!, last!].map(f.unpriced), [true, false, false]);
  // and one with a session that leaves requests out is a floor
  const [week] = f.costSeries([{ ...day("2026-11-01", 6.52, 2, 1), sessions_with_cost_partial: 1 }]);
  assert.equal(f.groupCost(week!), "at least $6.52");
  // a day whose sessions have no cost figure, spent on by one that started before: what was spent, a floor if that one is
  const [spent] = f.costSeries([{ ...day("2026-11-02", 3, 1, 1), sessions_with_cost_partial: 1 }]);
  assert.equal(f.unpriced(spent!), false);
  assert.equal(f.groupCost(spent!), "at least $3.00");
});

test("the headline cost says at least when a session of it leaves requests out", () => {
  const total = { cost_usd: 12_940, sessions: 20, sessions_without_cost: 0, active_ms_with_cost: 0, cost_usd_active: 0 };
  assert.deepEqual(f.headlineCost(total), { figure: "$12.9K", floor: false, title: "$12,940.00" });
  assert.deepEqual(f.headlineCost({ ...total, sessions_with_cost_partial: 2 }), { figure: "$12.9K", floor: true, title: "at least $12,940.00" });
  // none with a figure: no cost to show, and nothing to be at least
  assert.deepEqual(f.headlineCost({ ...total, cost_usd: 0, sessions_without_cost: 20, sessions_with_cost_partial: 0 }), { figure: "–", floor: false, title: null });
  // where the cost went: each part is at least what it shows, as the whole is
  assert.equal(f.atLeast(true, 4.5), "at least $4.50");
  assert.equal(f.atLeast(false, 4.5), "$4.50");
});
