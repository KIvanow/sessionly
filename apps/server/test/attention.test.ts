import assert from "node:assert/strict";
import { test } from "node:test";
import type { UnpricedModel } from "@sessionly/schema";
import { needsAttention, type CostRow } from "../src/attention.ts";

let n = 0;
/** A session with a cost, on a day: recorded, fully priced, one file changed. */
const session = (cost: number | null, more: Partial<CostRow> = {}): CostRow => ({
  machine_id: "m",
  source: "claude-code",
  session_id: `s${++n}`,
  owner_email: "ann@example.com",
  title: null,
  repo: "github.com/acme/web",
  day: "2026-11-10",
  cost_usd: cost,
  cost_source: cost === null ? null : "recorded",
  unpriced_requests: 0,
  files_changed: 1,
  ...more,
});
const costs = (list: { cost_usd: number }[]) => list.map((s) => s.cost_usd);

test("nothing to say: no sessions, no models", () => {
  const found = needsAttention({ models: [], sessions: [] });
  assert.deepEqual(found.unpriced_models, []);
  assert.deepEqual(found.sessions, { floor_usd: 25, times_median: 10, median_usd: null, threshold_usd: null, over: 0, top: [] });
  assert.deepEqual(found.days, { floor_usd: 100, times_median: 3, median_usd: null, threshold_usd: null, over: 0, top: [] });
});

test("a session is far above the usual at 10 times the median, and at $25 at least", () => {
  // Most a few dollars; one of $923 and one of $64 that changed one file.
  const found = needsAttention({
    models: [],
    sessions: [2, 3, 3, 4, 5].map((c) => session(c)).concat(session(923, { session_id: "big" }), session(64, { session_id: "one-file" })),
  });
  // Sorted: 2 3 3 4 5 64 923, so the median is 4 and the threshold max(25, 40) = 40.
  assert.equal(found.sessions.median_usd, 4);
  assert.equal(found.sessions.threshold_usd, 40);
  assert.equal(found.sessions.over, 2);
  assert.deepEqual(found.sessions.top.map((s) => [s.session_id, s.cost_usd, s.times_median, s.files_changed]), [
    ["big", 923, 230.75, 1],
    ["one-file", 64, 16, 1],
  ]);
  // The days: one, so none is far above the others.
  assert.equal(found.days.over, 0);
});

test("the floor: cheap sessions are not news however many times the median they are", () => {
  // Median 0.5, ten times that is 5, but below $25 nothing is listed.
  const found = needsAttention({ models: [], sessions: [0.4, 0.5, 0.6, 20].map((c) => session(c)) });
  assert.equal(found.sessions.median_usd, 0.55);
  assert.equal(found.sessions.threshold_usd, 25);
  assert.equal(found.sessions.over, 0);
  // At the threshold is over it.
  assert.equal(needsAttention({ models: [], sessions: [1, 1, 1, 25].map((c) => session(c)) }).sessions.over, 1);
});

test("one session alone is not far above itself", () => {
  const found = needsAttention({ models: [], sessions: [session(900)] });
  assert.equal(found.sessions.median_usd, 900);
  assert.equal(found.sessions.threshold_usd, 9000);
  assert.equal(found.sessions.over, 0);
  assert.equal(found.days.over, 0);
});

test("a session with no cost figure is in no median and never listed; a cost below nothing is none", () => {
  const found = needsAttention({
    models: [],
    sessions: [session(null), session(null), session(1), session(-5), session(3), session(100, { session_id: "x" })],
  });
  // Of 0 1 3 100: the median is 2.
  assert.equal(found.sessions.median_usd, 2);
  assert.deepEqual(found.sessions.top.map((s) => s.session_id), ["x"]);
});

test("estimates and costs with unpriced requests are marked", () => {
  const found = needsAttention({
    models: [],
    sessions: [
      ...[1, 1, 1, 1, 1, 1, 1].map((c) => session(c)),
      session(300, { session_id: "estimated", cost_source: "estimated" }),
      session(200, { session_id: "partial", cost_source: "partial_estimate" }),
      session(100, { session_id: "unpriced", cost_source: "recorded", unpriced_requests: 3 }),
    ],
  });
  assert.deepEqual(
    found.sessions.top.map((s) => [s.session_id, s.estimated, s.partial]),
    [
      ["estimated", true, false],
      ["partial", true, true],
      ["unpriced", false, true],
    ],
  );
});

test("at most five sessions, the costliest first, and how many there are in all", () => {
  const found = needsAttention({
    models: [],
    sessions: [...Array(20)].map(() => session(1)).concat([50, 90, 70, 60, 80, 40, 30].map((c) => session(c))),
  });
  assert.equal(found.sessions.over, 7);
  assert.deepEqual(costs(found.sessions.top), [90, 80, 70, 60, 50]);
});

test("a day is far above the usual at 3 times the median day, and at $100 at least", () => {
  const on = (day: string, ...list: number[]) => list.map((c) => session(c, { day: `2026-11-0${day}` }));
  const found = needsAttention({
    models: [],
    sessions: [
      ...on("1", 40),
      ...on("2", 50, 10),
      ...on("3", 45),
      session(400, { day: "2026-11-04", session_id: "d4a" }),
      session(404, { day: "2026-11-04", session_id: "d4b" }),
      ...on("5", 55),
      // No cost figure: not a day with a cost.
      session(null, { day: "2026-11-06" }),
    ],
  });
  // Days 40 60 45 804 55: the median is 55, the threshold max(100, 165) = 165.
  assert.equal(found.days.median_usd, 55);
  assert.equal(found.days.threshold_usd, 165);
  assert.equal(found.days.over, 1);
  assert.deepEqual(found.days.top, [
    {
      day: "2026-11-04", cost_usd: 804, sessions: 2, started: 2,
      top_session: { machine_id: "m", source: "claude-code", session_id: "d4b", cost: 404 },
      estimated: false, partial: false, times_median: 14.62,
    },
  ]);
  // The sessions of that day are each no more than eight times the median session (50).
  assert.equal(found.sessions.over, 0);
});

test("a day's cost is what was spent on it, as the cost chart has it: a session that went on for days is not all of the day it started", () => {
  const on = (day: string, cost: number) => session(cost, { day: `2026-11-0${day}` });
  const found = needsAttention({
    models: [],
    sessions: [
      on("1", 40),
      on("2", 40),
      on("3", 40),
      on("4", 40),
      // $300 over three days, started on the 5th
      session(300, {
        session_id: "long",
        day: "2026-11-05",
        spent: [
          { day: "2026-11-05", part: 1 / 3 },
          { day: "2026-11-06", part: 1 / 3 },
          { day: "2026-11-07", part: 1 / 3 },
        ],
      }),
    ],
  });
  // Days 40 40 40 40 100 100 100: the median is 40, the threshold max(100, 120) = 120, and no day is over it.
  assert.equal(found.days.median_usd, 40);
  assert.equal(found.days.threshold_usd, 120);
  assert.equal(found.days.over, 0);

  // A day it spent on is a day of its own, and how many sessions spent on it.
  const heavy = needsAttention({
    models: [],
    sessions: [on("1", 10), on("2", 10), on("3", 10), session(400, { session_id: "big", day: "2026-11-04", spent: [{ day: "2026-11-04", part: 0.2 }, { day: "2026-11-05", part: 0.8 }] }), on("5", 10)],
  });
  // Started on it: the one of $10 alone. The most spent on it: the long one's $320.
  assert.deepEqual(heavy.days.top, [{
    day: "2026-11-05", cost_usd: 330, sessions: 2, started: 1,
    top_session: { machine_id: "m", source: "claude-code", session_id: "big", cost: 320 },
    estimated: false, partial: false, times_median: 33,
  }]);
  // Those that started on a day with no cost figure are counted too, where they are given.
  const counted = needsAttention({
    models: [],
    sessions: [on("1", 10), on("2", 10), on("3", 10), session(400, { session_id: "big", day: "2026-11-03", spent: [{ day: "2026-11-04", part: 1 }] })],
    started: { "2026-11-01": 1, "2026-11-02": 1, "2026-11-03": 4 },
  });
  assert.deepEqual(counted.days.top.map((d) => [d.day, d.started]), [["2026-11-04", 0]]);
  const busy = needsAttention({ models: [], sessions: [on("1", 1), on("2", 1), on("3", 400)], started: { "2026-11-03": 3 } });
  assert.deepEqual(busy.days.top.map((d) => [d.day, d.sessions, d.started]), [["2026-11-03", 1, 3]]);
});

test("a day with an estimate or an unpriced request is marked so", () => {
  const found = needsAttention({
    models: [],
    sessions: [
      session(10, { day: "2026-11-01" }),
      session(10, { day: "2026-11-02" }),
      session(10, { day: "2026-11-03" }),
      session(100, { day: "2026-11-04", cost_source: "estimated" }),
      session(100, { day: "2026-11-04", unpriced_requests: 2 }),
    ],
  });
  assert.deepEqual(found.days.top.map((d) => [d.day, d.estimated, d.partial]), [["2026-11-04", true, true]]);
});

test("unpriced models: most requests first, then by name", () => {
  const model = (name: string, requests: number): UnpricedModel => ({
    model: name, requests, sessions: 1, people: 1, last_seen: "2026-11-10T10:00:00.000Z",
  });
  const found = needsAttention({
    models: [model("gpt-6.3-astra", 12), model("claude-fable-5-2", 1324), model("a-model", 12)],
    sessions: [],
  });
  assert.deepEqual(found.unpriced_models.map((m) => m.model), ["claude-fable-5-2", "a-model", "gpt-6.3-astra"]);
});
