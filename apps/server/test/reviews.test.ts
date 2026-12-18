import assert from "node:assert/strict";
import { test } from "node:test";
import type { LocalReviewRun, PullFeedback, ReviewPrice, RoundAuthor } from "@sessionly/schema";
import { mergeHours, reviewSplit, reviewValue, summarizeReviewers, type Months, type ValueOf } from "../src/reviews.ts";

// Minutes after the pull request was opened.
const at = (minutes: number) => new Date(Date.parse("2026-11-10T12:00:00Z") + minutes * 60_000).toISOString();

const BOT = "coderabbitai[bot]";
const inline = (author: string, minutes: number, reply = false): PullFeedback => ({
  kind: "inline", url: null, author, bot: author.endsWith("[bot]"), at: at(minutes), path: "src/a.ts", line: 1, reply,
});
const review = (author: string, minutes: number, state = "commented"): PullFeedback => ({
  kind: "review", url: null, author, bot: author.endsWith("[bot]"), at: at(minutes), state,
});
const said = (author: string, minutes: number): PullFeedback => ({
  kind: "conversation", url: null, author, bot: author.endsWith("[bot]"), at: at(minutes),
});

type More = { rounds?: number; said?: RoundAuthor[][] | null; says?: boolean; author?: string };
// As an Action that says whose feedback each round followed has it when `said`, and as one from before otherwise.
const split = (feedback: PullFeedback[] | null, more: More = {}) =>
  reviewSplit({
    author: more.author ?? "ann",
    feedback,
    reviewRounds: more.rounds ?? 0,
    roundAuthors: more.said ?? null,
    says: more.says ?? more.said != null,
  });
const who = (...logins: string[]): RoundAuthor[] => logins.map((author) => ({ author, bot: author.endsWith("[bot]") }));
const known = (rounds: { bots: number; people: number; both: number }, authors: RoundAuthor[][]) => ({ rounds, round_authors: authors, unknown: null });
const unknown = (why: string) => ({ rounds: null, round_authors: null, unknown: why });
const rest = ({ reviewers: _, author: __, ...others }: ReturnType<typeof reviewSplit>) => others;
const none = known({ bots: 0, people: 0, both: 0 }, []);

test("no reviews and comments: no reviewers and no rounds", () => {
  assert.deepEqual(split([]), { reviewers: [], author: null, ...none });
  assert.deepEqual(split([], { said: [] }), { reviewers: [], author: null, ...none });
});

test("the Action says whose feedback each round followed: that is the split", () => {
  const feedback = [inline(BOT, 5), review("bob", 6), inline(BOT, 30)];
  const said = [who(BOT), who("bob", BOT), who("bob")];
  const found = split(feedback, { rounds: 3, said });
  assert.deepEqual(rest(found), known({ bots: 1, people: 1, both: 1 }, said));
  assert.deepEqual(found.reviewers.map((r) => r.author), [BOT, "bob"]);
  // a round is of bots when all who asked are, of people when none is, and of both otherwise
  assert.deepEqual(split([], { rounds: 2, said: [who(BOT, "sonarcloud[bot]"), who("bob", "cy")] }).rounds, { bots: 1, people: 1, both: 0 });
  // whoever is kept among the reviews and comments: the commits' own times are not the server's to doubt
  assert.deepEqual(rest(split(null, { rounds: 3, said })), known({ bots: 1, people: 1, both: 1 }, said));
});

test("an Action from before it said: no round is none, and whose feedback any round followed is not known", () => {
  const feedback = [inline(BOT, 5), review("bob", 6)];
  assert.deepEqual(rest(split(feedback)), none);
  // the times its reports arrived are not gone by: feedback between a commit and its push would be put in the wrong round
  const found = split(feedback, { rounds: 1 });
  assert.deepEqual(rest(found), unknown("action_did_not_say"));
  assert.deepEqual(found.reviewers.map((r) => r.author), [BOT, "bob"]);
});

test("an Action that says, with nothing of it kept: not known, not even that there are none", () => {
  // stored by a server from before this, or the report backfill makes up of how the pull request began
  assert.deepEqual(rest(split([inline(BOT, 5)], { says: true })), unknown("not_kept"));
  assert.deepEqual(rest(split([inline(BOT, 5)], { rounds: 2, says: true })), unknown("not_kept"));
  // (not as many as it counted cannot be stored; if it were, it is not gone by)
  assert.deepEqual(rest(split([], { rounds: 2, said: [who(BOT)] })), unknown("not_kept"));
});

test("the author's own comments and replies make them no reviewer, and are counted in a row of their own", () => {
  const own = split([inline("ann", 5), inline("ann", 6, true), review("ann", 7, "changes_requested"), said("ann", 8)]);
  const row = { author: "ann", bot: false, reviews: 1, changes_requested: 1, inline: 1, replies: 1, conversation: 1, first_at: at(5), last_at: at(8) };
  assert.deepEqual(own, { reviewers: [], author: row, ...none });
  // nothing of the author's: no row
  assert.equal(split([review("bob", 6)]).author, null);
  assert.equal(split(null).author, null);
  // a bot that opened the pull request is its author
  const bot = split([inline(BOT, 5), review("bob", 6)], { author: BOT });
  assert.deepEqual([bot.reviewers.map((r) => r.author), bot.author?.author, bot.author?.bot, bot.author?.inline], [["bob"], BOT, true, 1]);
});

test("comments in the conversation and approvals count for the reviewer", () => {
  const found = split([said("bob", 5), review("bob", 6, "approved"), said(BOT, 7), review("cy", 8, "dismissed")]);
  assert.deepEqual(found.reviewers.map((r) => [r.author, r.reviews, r.conversation]), [[BOT, 0, 1], ["bob", 1, 1], ["cy", 1, 0]]);
});

test("each reviewer's reviews and comments, replies apart, bots first and the busiest first", () => {
  const found = split(
    [
      inline(BOT, 1), inline(BOT, 2), inline(BOT, 9, true),
      review("bob", 3, "changes_requested"), review("bob", 30, "approved"), inline("bob", 4), said("bob", 5),
      inline("cy", 6), inline("al", 7),
      inline("dependabot[bot]", 8),
    ],
  );
  assert.deepEqual(found.reviewers, [
    { author: BOT, bot: true, reviews: 0, changes_requested: 0, inline: 2, replies: 1, conversation: 0, first_at: at(1), last_at: at(9) },
    { author: "dependabot[bot]", bot: true, reviews: 0, changes_requested: 0, inline: 1, replies: 0, conversation: 0, first_at: at(8), last_at: at(8) },
    { author: "bob", bot: false, reviews: 2, changes_requested: 1, inline: 1, replies: 0, conversation: 1, first_at: at(3), last_at: at(30) },
    { author: "al", bot: false, reviews: 0, changes_requested: 0, inline: 1, replies: 0, conversation: 0, first_at: at(7), last_at: at(7) },
    { author: "cy", bot: false, reviews: 0, changes_requested: 0, inline: 1, replies: 0, conversation: 0, first_at: at(6), last_at: at(6) },
  ]);
});

test("reviewers over many pull requests: a row a bot, one for all people, and a round a bot's alone only when no one else asked", () => {
  const other = "sonarcloud[bot]";
  const first = split(
    [inline(BOT, 1), inline(BOT, 2), inline(other, 3), review("bob", 15, "changes_requested"), inline(BOT, 25), inline("cy", 26), inline(BOT, 35)],
    { rounds: 4, said: [who(BOT, other), who("bob"), who(BOT, "cy"), who(BOT)] },
  );
  const second = split([inline(BOT, 5), said("bob", 6), inline(BOT, 7, true), said("vercel[bot]", 8)], { rounds: 1, said: [who(BOT)] });
  // its rounds are not known: its comments count, its rounds do not
  const third = split([inline(BOT, 5), review("dee", 6)], { rounds: 1 });
  assert.deepEqual(summarizeReviewers([first, second, third, null, split([])]), [
    { author: BOT, pulls: 3, reviews: 0, changes_requested: 0, inline: 6, replies: 1, conversation: 0, rounds_alone: 2, rounds_shared: 2, pulls_with_rounds_known: 2 },
    { author: other, pulls: 1, reviews: 0, changes_requested: 0, inline: 1, replies: 0, conversation: 0, rounds_alone: 0, rounds_shared: 1, pulls_with_rounds_known: 1 },
    // bob only commented in the conversation of the second, and vercel's bot only ever did: neither reviewed it
    { author: null, pulls: 2, reviews: 2, changes_requested: 1, inline: 1, replies: 0, conversation: 0, rounds_alone: 1, rounds_shared: 1, pulls_with_rounds_known: 1 },
  ]);
  // no one reviewed: no row, not one of noughts
  assert.deepEqual(summarizeReviewers([split([]), null, split([said("vercel[bot]", 1), said("bob", 2)])]), []);
  assert.deepEqual(summarizeReviewers([split([inline(BOT, 1)])]).map((r) => r.author), [BOT]);
  // one a round followed, by the Action's word, whose comments are among those no longer kept: it has its part
  const cut = split([inline("bob", 50)], { rounds: 1, said: [who(BOT, "cy")] });
  assert.deepEqual(summarizeReviewers([cut]).map((r) => [r.author, r.pulls, r.rounds_alone, r.rounds_shared, r.pulls_with_rounds_known]), [[BOT, 1, 0, 1, 1], [null, 1, 0, 1, 1]]);
});

// A local review run of a pull request, as its page lists it.
const run = (key: string, more: Partial<LocalReviewRun> = {}): LocalReviewRun => ({
  key, at: at(60), command: "code-review", effort: "high", ran: "local", via: "skill", status: "ok", target: null,
  names_pull: true, subagents: 1, cost_usd: null, findings: null, outcomes: null, machine_id: "m", source: "claude-code", session_id: "s", ...more,
});
const seat: ReviewPrice = { login: BOT, per: "seat_month", usd: 24, seats: 2, since: "2026-10-01T00:00:00.000Z" };

// Three pull requests: two in November, one in December.
const reviewed = (): ValueOf[] => [
  {
    created_at: "2026-11-03T10:00:00Z",
    split: split([inline(BOT, 1), inline(BOT, 2), inline(BOT, 3), review("bob", 4), inline("bob", 5), inline(BOT, 6, true)], { rounds: 2, said: [who(BOT), who("bob")] }),
    outcomes: { [BOT]: { changed: 1, applied: 1, unchanged: 1, unknown: 0 }, bob: { changed: 1, applied: 0, unchanged: 0, unknown: 0 } },
    runs: [],
  },
  // its last report was from an Action that did not say what followed
  { created_at: "2026-11-20T10:00:00Z", split: split([inline(BOT, 1), inline(BOT, 2)], { rounds: 1, said: [who(BOT, "bob")] }), outcomes: null, runs: [] },
  {
    created_at: "2026-12-01T10:00:00Z",
    split: split([inline(BOT, 1)]),
    outcomes: { [BOT]: { changed: 1, applied: 0, unchanged: 0, unknown: 0 } },
    runs: [
      run("k1", { cost_usd: 0.5, findings: 4, outcomes: { changed: 2, unchanged: 1, unknown: 1 } }),
      // in the cloud, and from before the Action said: cost and outcomes not known
      run("k2", { command: "ultrareview", effort: "ultra", ran: "cloud", findings: 2 }),
      // how many it found is not known
      run("k3", { effort: "xhigh", cost_usd: 0.25 }),
    ],
  },
];
// In all repositories: 8 opened in November, 4 of them reviewed by the bot; 2 in December, 1.
const months: Months = new Map([
  ["2026-11", { pulls: 8, reviewed: new Map([[BOT, 4]]) }],
  ["2026-12", { pulls: 2, reviewed: new Map([[BOT, 1]]) }],
]);
const notPriced = { applied_suggestions: 0, cost_usd: null, cost_per_reviewed_pull_usd: null, cost_per_month_pull_usd: null, cost_per_change_usd: null, cost_is_floor: false, price_since: null };

test("review value: a row a bot, a command at an effort, and the people; outcomes, rounds alone and a seat spread both ways", () => {
  const rows = reviewValue(reviewed(), [seat], months);
  assert.deepEqual(rows, [
    // 2 seats at $24 is $48 a month: half of November's (2 of the 4 it reviewed), all of December's
    {
      reviewer: { kind: "bot", login: BOT }, pulls: 3, items: 6, items_known: true, changed: 2, applied_suggestions: 1, unchanged: 1, unknown: 2, rounds_alone: 1, pulls_with_rounds_known: 3,
      // a change is one someone made or the bot's suggestion applied: 3 of them
      cost_usd: 72, cost_per_reviewed_pull_usd: 24, cost_per_month_pull_usd: 9.6, cost_per_change_usd: 24, cost_is_floor: false, too_few: true, price_since: seat.since,
    },
    { ...notPriced, reviewer: { kind: "local", command: "code-review", effort: "high" }, pulls: 1, items: 4, changed: 2, unchanged: 1, unknown: 1, rounds_alone: null, pulls_with_rounds_known: null, items_known: true, cost_usd: 0.5, cost_per_reviewed_pull_usd: 0.5, cost_per_change_usd: 0.25, cost_is_floor: true, too_few: true },
    { ...notPriced, reviewer: { kind: "local", command: "code-review", effort: "xhigh" }, pulls: 1, items: 0, items_known: false, changed: 0, unchanged: 0, unknown: 0, rounds_alone: null, pulls_with_rounds_known: null, cost_usd: 0.25, cost_per_reviewed_pull_usd: 0.25, cost_is_floor: true, too_few: true },
    { ...notPriced, reviewer: { kind: "local", command: "ultrareview", effort: "ultra" }, pulls: 1, items: 2, items_known: true, changed: 0, unchanged: 0, unknown: 2, rounds_alone: null, pulls_with_rounds_known: null, cost_is_floor: true, too_few: true },
    // bob reviewed the first, and the second's round followed him and the bot together
    { ...notPriced, reviewer: { kind: "people" }, pulls: 2, items: 1, items_known: true, changed: 1, unchanged: 0, unknown: 0, rounds_alone: 1, pulls_with_rounds_known: 2, too_few: true },
  ]);
});

test("review value: a price by the pull request, no price, and not as many months as the bot reviewed in", () => {
  const each: ReviewPrice = { login: BOT, per: "pull_request", usd: 15, since: "2026-10-01T00:00:00.000Z" };
  const [bot] = reviewValue(reviewed(), [each], months);
  assert.deepEqual(
    [bot!.cost_usd, bot!.cost_per_reviewed_pull_usd, bot!.cost_per_month_pull_usd, bot!.cost_per_change_usd, bot!.price_since],
    [45, 15, null, 15, each.since],
  );
  // never guessed: no price is a cost not known, not none
  const [unpriced] = reviewValue(reviewed(), [{ ...each, login: "sonarcloud[bot]" }], months);
  assert.deepEqual([unpriced!.cost_usd, unpriced!.cost_per_reviewed_pull_usd, unpriced!.cost_per_change_usd, unpriced!.price_since], [null, null, null, null]);
  // with no counts of all repositories, the pull requests here are all there are; one seat when not said
  const [alone] = reviewValue(reviewed(), [{ ...seat, seats: null }]);
  assert.deepEqual([alone!.cost_usd, alone!.cost_per_reviewed_pull_usd, alone!.cost_per_month_pull_usd], [48, 16, 16]);
});

test("review value: a run's cost and findings count once, and its command counts every pull request it ran on", () => {
  const shared = run("same", { findings: 1, cost_usd: 1, outcomes: { changed: 1, unchanged: 0, unknown: 0 } });
  const rows = reviewValue([
    { created_at: null, split: null, outcomes: null, runs: [shared] },
    { created_at: null, split: null, outcomes: null, runs: [shared] },
  ], []);
  assert.deepEqual(rows.map((r) => [r.pulls, r.items, r.cost_usd]), [[2, 1, 1]]);
  // one pull request has only the shared run, the other that run and another of the same command: both orders count two
  const extra = run("other", { findings: 3, cost_usd: 2, outcomes: { changed: 0, unchanged: 3, unknown: 0 } });
  const only = { created_at: null, split: null, outcomes: null, runs: [shared] };
  const both = { created_at: null, split: null, outcomes: null, runs: [shared, extra] };
  for (const order of [[only, both], [both, only]] as const) {
    const [row] = reviewValue([...order], []);
    assert.deepEqual([row!.pulls, row!.items, row!.cost_usd, row!.changed, row!.unchanged], [2, 4, 3, 1, 3]);
  }
  const many = Array.from({ length: 10 }, () => ({ created_at: null, split: split([inline(BOT, 1)]), outcomes: null, runs: [] }));
  assert.deepEqual(reviewValue(many, []).map((r) => [r.pulls, r.unknown, r.too_few]), [[10, 10, false]]);
  // only those who reviewed: a comment in the conversation is no item
  assert.deepEqual(reviewValue([{ created_at: null, split: split([said(BOT, 1), said("bob", 2)]), outcomes: null, runs: [] }], []), []);
});

test("hours from opening to merging, of those a bot reviewed and of the others", () => {
  const merged = (hours: number, feedback: PullFeedback[]) => ({ created_at: at(0), merged_at: at(hours * 60), split: split(feedback) });
  const found = mergeHours([
    merged(2, [inline(BOT, 1)]), merged(5, [inline(BOT, 1), review("bob", 2)]), merged(30, [review("bob", 2)]),
    merged(1, []), merged(4, []),
    // not merged, or not worked out yet: in neither
    { created_at: at(0), merged_at: null, split: split([inline(BOT, 1)]) },
    { created_at: at(0), merged_at: at(60), split: null },
  ]);
  assert.deepEqual(found, { bot_reviewed: { pulls: 2, median_hours: 3.5 }, not_bot_reviewed: { pulls: 3, median_hours: 4 } });
});

test("review value: a login an object has already, a run two pull requests disagree about, and a seat over a month not known", () => {
  // `constructor` reviewed with nothing said of it: its comments are not known, and no row turns to nothing
  const said = { [BOT]: { changed: 1, applied: 0, unchanged: 0, unknown: 0 } };
  const odd = reviewValue([{ created_at: null, split: split([inline("constructor", 1), inline(BOT, 2)]), outcomes: JSON.parse(JSON.stringify(said)), runs: [] }], []);
  assert.deepEqual(odd.map((r) => [r.reviewer.kind, r.items, r.changed, r.unknown]), [["bot", 1, 1, 0], ["people", 1, 0, 1]]);
  // the same run, followed from two pull requests, said to be changed in one and not in the other
  const shared = (outcomes: LocalReviewRun["outcomes"]) => run("same", { findings: 2, outcomes });
  const [both] = reviewValue([
    { created_at: null, split: null, outcomes: null, runs: [shared({ changed: 2, unchanged: 0, unknown: 0 })] },
    { created_at: null, split: null, outcomes: null, runs: [shared({ changed: 0, unchanged: 2, unknown: 0 })] },
  ], []);
  assert.deepEqual([both!.changed, both!.unchanged, both!.unknown], [0, 0, 2]);
  // a pull request opened at no known time: what share of a seat it carries is not known
  const [seated] = reviewValue([{ created_at: null, split: split([inline(BOT, 1)]), outcomes: null, runs: [] }, ...reviewed().slice(0, 1)], [seat], months);
  assert.deepEqual([seated!.cost_usd, seated!.cost_per_reviewed_pull_usd, seated!.cost_per_month_pull_usd, seated!.price_since], [null, null, null, seat.since]);
});
