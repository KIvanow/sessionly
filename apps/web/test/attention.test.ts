import assert from "node:assert/strict";
import { test } from "node:test";
import type { Attention, SpendOutliers } from "@sessionly/schema";
import { attentionFailed, costMark, current, dayLink, hasAttention, notListed, spendRule, timesMedian } from "../src/attention.ts";

const none = <T,>(floor: number, times: number): SpendOutliers<T> => ({
  floor_usd: floor, times_median: times, median_usd: 3.5, threshold_usd: 35, over: 0, top: [],
});
const quiet: Attention = { unpriced_models: [], sessions: none(25, 10), days: none(100, 3) };

test("nothing needs attention: the section is not shown", () => {
  assert.equal(hasAttention(quiet), false);
  assert.equal(hasAttention({ ...quiet, sessions: { ...quiet.sessions, over: 1 } }), true);
  assert.equal(hasAttention({ ...quiet, days: { ...quiet.days, over: 1 } }), true);
  const model = { model: "claude-fable-5-2", requests: 1324, sessions: 1, people: 1, last_seen: "2026-10-06T10:30:00.000Z" };
  assert.equal(hasAttention({ ...quiet, unpriced_models: [model] }), true);
});

test("the rule, said as it is applied", () => {
  assert.equal(
    spendRule({ ...quiet.sessions, median_usd: 3.5, threshold_usd: 35 }, "session"),
    "A session is listed when it cost at least 10 times the median session here ($3.50), and at least $25.00: from $35.00.",
  );
  assert.equal(
    spendRule({ ...quiet.days, median_usd: 3.5, threshold_usd: 100 }, "day"),
    "A day is listed when it cost at least 3 times the median day here ($3.50), and at least $100.00: from $100.00.",
  );
});

test("how far above the median", () => {
  assert.equal(timesMedian(263.71), "264× the median");
  assert.equal(timesMedian(14.62), "15× the median");
  assert.equal(timesMedian(3.25), "3.3× the median");
  assert.equal(timesMedian(0), "");
});

test("an estimate, and a cost some requests are missing from, are marked", () => {
  assert.deepEqual(costMark({ cost_usd: 923, estimated: false, partial: false }), { cost: "$923.00", note: "" });
  assert.deepEqual(costMark({ cost_usd: 923, estimated: true, partial: false }), { cost: "~$923.00", note: "estimate" });
  assert.deepEqual(costMark({ cost_usd: 923, estimated: true, partial: true }), { cost: "at least ~$923.00", note: "estimate; some requests have no price" });
  assert.deepEqual(costMark({ cost_usd: 64, estimated: false, partial: true }), { cost: "at least $64.00", note: "some requests have no price" });
});

test("what was loaded for another scope is not shown while this one's loads", () => {
  const loaded = { data: quiet, dataPath: "/attention?period=30d" };
  assert.equal(current(loaded, "/attention?period=30d"), quiet);
  assert.equal(current(loaded, "/attention?period=7d"), null);
  assert.equal(current({ data: null, dataPath: "/attention?period=7d" }, "/attention?period=7d"), null);
});

test("a costly day on which no session started leads to the session that spent the most on it", () => {
  const top = { machine_id: "m1", source: "codex", session_id: "s1", cost_usd: 240 };
  const day = { day: "2026-11-09", cost_usd: 300, sessions: 1, estimated: false, partial: false, times_median: 5, started: 0, top_session: top };
  assert.deepEqual(dayLink(day), { session: top, note: "spent by a session that started on an earlier day" });
  assert.deepEqual(dayLink({ ...day, sessions: 3 }), { session: top, note: "spent by 3 sessions that started on earlier days: this one spent the most" });
  // a session started on it: the day is picked, as on the chart
  assert.deepEqual(dayLink({ ...day, started: 2 }), { session: null, note: null });
  // none to lead to: the day is picked
  assert.deepEqual(dayLink({ ...day, top_session: null }), { session: null, note: null });
});

test("a section that could not be loaded says so", () => {
  assert.equal(attentionFailed("The server could not be reached."), "Needs attention could not be loaded: The server could not be reached.");
});

test("how many more there are than are listed", () => {
  assert.equal(notListed(5, 5, "session"), "");
  assert.equal(notListed(6, 5, "session"), "1 more session is over it.");
  assert.equal(notListed(8, 5, "day"), "3 more days are over it.");
});
