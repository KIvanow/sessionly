// A pull request's page: where it is, how current its figures are, and its
// reviews and comments counted by whose they are.
import { costIsFloor as costIsFloorOf, MIN_N, type CiState, type CommentOutcomes, type FindingOutcomes, type LocalReviewRun, type LocalReviews, type MergeHours, type ReviewValueRow, type OutcomeAge, type OutcomeKind, type PullCi, type PullCost, type PullDetail, type PullFeedback, type PullHead, type PullMatches, type PullOutcomeCommit, type PullOutcomes, type PullOutcomesAt, type PullOutcomesCi, type PullOutcomeWindow, type PullReviewer, type PullRow, type PullSession, type ReviewSplit } from "@sessionly/schema";
import { cost, count, dateTime, usd, usdEach } from "./format.ts";

/** Whether a cost is a floor: a session of it has no cost figure, or one that leaves requests out. */
export const costIsFloor = (c: Pick<PullCost, "sessions_without_cost" | "sessions_with_cost_partial">): boolean =>
  c.sessions_without_cost + c.sessions_with_cost_partial > 0;

/** A cost as a headline has it: under a cent, the digits that say something, and never "$0.0000" for one that is not nothing. */
const usdOf = (n: number): string => (n > 0 && n < 0.01 ? usdEach(n) : usd(n));

/** What is not sure about a figure, before it: "at least " for a floor, "~" for an estimate. */
const unsure = (floor: boolean, estimated: boolean, word = "at least "): string => `${floor ? word : ""}${estimated ? "~" : ""}`;

/** A cost in a few words: "~" before an estimate, `floor` before one that is a floor, a dash for none. */
export function costText(cost: number | null, estimated: boolean, floor: boolean, word?: string): string {
  if (cost == null) return "–";
  return `${unsure(floor, estimated, word)}${usdOf(cost)}`;
}

/** What a run was pointed at, in words, where the record says: Codex's `/review`, or a pull request of another repository. "" otherwise. */
export function reviewTarget(target: string | null | undefined): string {
  if (!target) return "";
  const known: Record<string, string> = {
    base_branch: "the changes against a branch",
    uncommitted_changes: "the uncommitted changes",
    commit: "a commit",
    custom: "what it was told to",
    other_repository: "a pull request in another repository",
  };
  return known[target] ?? target.replaceAll("_", " ");
}

/**
 * How long after the run before it each review run started, in milliseconds:
 * the time one iteration took. Null for the first, and where a time is missing.
 */
export function reviewGaps(each: readonly Pick<LocalReviewRun, "at">[]): (number | null)[] {
  return each.map((run, i) => {
    const before = i > 0 ? each[i - 1]!.at : null;
    if (!run.at || !before) return null;
    const gap = Date.parse(run.at) - Date.parse(before);
    return Number.isFinite(gap) && gap >= 0 ? gap : null;
  });
}

/**
 * The review runs of a pull request's sessions in a sentence: "Reviewed 3 times
 * before and during review (2 xhigh, 1 high), 1 of them in the cloud. Review
 * subagents: $12.40 of the $85.43." `spent` is the pull request's cost.
 */
export function localReviewsLine(r: LocalReviews | null): string {
  if (!r) return "No session of it is known.";
  const unknown =
    r.sessions_unknown > 0
      ? ` Not known for ${count(r.sessions_unknown)} of its sessions: deleted since, captured by an older Sessionly, which did not count reviews, or a Codex session whose own record of them was not there to read.`
      : "";
  if (r.runs === 0) return `No review command ran in its sessions.${unknown}`;
  const efforts = Object.entries(r.by_effort)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([effort, n]) => `${count(n)} ${effort}`);
  const parts = [`Reviewed ${r.runs === 1 ? "once" : `${count(r.runs)} times`} before and during review${efforts.length ? ` (${efforts.join(", ")})` : ""}`];
  if (r.cloud > 0) parts.push(`${count(r.cloud)} of them in the cloud`);
  let line = `${parts.join(", ")}.`;
  if (r.findings != null) line += ` ${count(r.findings)} findings reported.`;
  if (r.cost_usd != null) line += ` Review subagents: ${usdOf(r.cost_usd)}.`;
  if (r.shared_with > 0)
    line += ` Some of those ran in sessions it shares with ${count(r.shared_with)} other pull ${r.shared_with === 1 ? "request" : "requests"}, and name none: they may be counted on those too.`;
  return line + unknown;
}

/** What a pull request's sessions cost it. */
export function pullCost(c: Pick<PullCost, "usd" | "estimated" | "sessions_without_cost" | "sessions_with_cost_partial"> | null, word?: string): string {
  return c ? costText(c.usd, c.estimated, costIsFloor(c), word) : "–";
}

/** The small print under a pull request's cost: what a line cost, and what the figure leaves out. */
export function pullCostNote(c: PullCost | null): string {
  if (!c) return "not known: its sessions were not kept at its last report";
  const opened = unsure(c.opened_is_floor, c.opened_estimated);
  // Review replaced every agent line it was opened with, or every one of a session with a cost: what
  // those cost is in no other figure here.
  const left = c.opened_surviving_lines ?? 0;
  const gone =
    c.opened_usd == null || c.per_surviving_line_usd != null
      ? null
      : left === 0
        ? `none of the agent lines it was opened with is left: they cost ${opened}${usdOf(c.opened_usd)}`
        : `none of the agent lines it was opened with that have a cost is left: they cost ${opened}${usdOf(c.opened_usd)}; ${count(left)} of sessions with none ${left === 1 ? "is" : "are"}`;
  if (c.sessions === 0) return gone ?? "no session was matched to its lines";
  // What its first version cost, where review rounds cost more since: the rest of the cost is theirs.
  const first =
    c.usd != null && c.opened_usd != null && c.opened_usd < c.usd ? `${opened}${usdOf(c.opened_usd)} of it for its first version, the rest in review` : null;
  const without = c.sessions_without_cost - c.sessions_uncounted;
  const missing = [
    without > 0 ? `${count(without)} of ${count(c.sessions)} ${c.sessions === 1 ? "session" : "sessions"} ${without === 1 ? "has" : "have"} no cost figure` : null,
    c.sessions_uncounted > 0
      ? `the share of ${count(c.sessions_uncounted)} ${c.sessions_uncounted === 1 ? "session is" : "sessions is"} still being worked out since the upgrade`
      : null,
  ]
    .filter(Boolean)
    .join("; ");
  const partial =
    c.sessions_with_cost_partial > 0
      ? `the cost of ${count(c.sessions_with_cost_partial)} ${c.sessions_with_cost_partial === 1 ? "session leaves" : "sessions leave"} requests out`
      : null;
  // Matching again says which lines are whose. One last reported before what it is matched by was kept needs a report.
  const how =
    c.sessions_unshared_for_good > 0
      ? "one of those has to be reported again by the Action before they can be shared out"
      : "match those again to share them out";
  const unshared =
    c.sessions_unshared > 0
      ? `${count(c.sessions_unshared)} ${c.sessions_unshared === 1 ? "session has" : "sessions have"} lines in other pull requests, perhaps these: ${how}`
      : null;
  const each = [
    // A cost that leaves requests out, over all of that session's lines, is a floor for each.
    c.per_agent_line_usd != null ? `${unsure(c.sessions_with_cost_partial > 0, c.estimated)}${usdEach(c.per_agent_line_usd)} per agent line` : null,
    // There when the cost now is not: the lines with a cost went, and ones without stayed.
    c.per_surviving_line_usd != null
      ? `${unsure(c.per_surviving_line_is_floor, c.opened_estimated)}${usdEach(c.per_surviving_line_usd)} per line that survived review`
      : null,
  ];
  return [...each, first, gone, missing, partial, unshared].filter(Boolean).join("; ");
}

/**
 * A session's cost in a pull request, as its row has it: "~" before an
 * estimate, null where there is none, and why, where the figure alone does
 * not say.
 */
export function sessionShare(s: Pick<PullSession, "cost_share_usd" | "uncounted" | "unshared" | "session">): { text: string | null; why: string | null } {
  if (s.uncounted) return { text: null, why: "its share is still being worked out since the upgrade" };
  if (!s.session || s.cost_share_usd == null) return { text: null, why: null };
  const estimated = s.session.cost_source !== "recorded" || s.unshared;
  return {
    text: `${estimated ? "~" : ""}${usdEach(s.cost_share_usd)}`,
    why: s.unshared ? "it has lines in other pull requests, perhaps these: an estimate until they are shared out" : null,
  };
}

/**
 * What a session cost in all, beside its share: "at least" where it leaves
 * requests out, a partial estimate or one with requests it could not price.
 */
export function sessionWhole(s: Pick<NonNullable<PullSession["session"]>, "cost_usd" | "cost_source" | "unpriced_requests"> | null): string {
  if (!s) return "–";
  return cost(s.cost_usd, s.cost_source, usd, costIsFloorOf({ source: s.cost_source, unpriced_requests: s.unpriced_requests }));
}

/** The small print under the cost of several pull requests. */
export function pullsCostNote(total: {
  cost_usd: number | null;
  pulls_with_cost_missing: number;
  pulls_closed_with_cost: number;
  per_surviving_line_usd: number | null;
  per_surviving_line_is_floor: boolean;
  per_surviving_line_estimated: boolean;
}): string {
  const missing = total.pulls_with_cost_missing;
  const floor = missing > 0 ? `not known in full for ${count(missing)} ${missing === 1 ? "pull request" : "pull requests"}` : null;
  // Those closed without merging have a cost in the list below and none here.
  const closed = total.pulls_closed_with_cost > 0 ? `without the ${count(total.pulls_closed_with_cost)} closed unmerged` : null;
  const each =
    total.per_surviving_line_usd != null
      ? `${unsure(total.per_surviving_line_is_floor, total.per_surviving_line_estimated)}${usdEach(total.per_surviving_line_usd)} per agent line that survived review`
      : null;
  if (total.cost_usd == null) {
    const why = floor ? `${floor}: their sessions have no cost figure, or were not kept at their last report` : null;
    return [each, why, closed].filter(Boolean).join("; ") || "no session was matched to their lines";
  }
  return [each, floor ?? "what the sessions that gave them lines cost, review rounds included", closed].filter(Boolean).join("; ");
}

const once = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/**
 * How many lines that survived the cost per line divides by, each counted
 * once, and why that is not how many survived: shown only when it is not.
 * Null too when there is no cost per line to explain.
 */
export function survivingOnce(total: {
  agent_lines_surviving: number;
  agent_lines_surviving_once: number;
  per_surviving_line_usd: number | null;
}): { text: string; why: string } | null {
  if (total.per_surviving_line_usd == null || total.agent_lines_surviving_once === total.agent_lines_surviving) return null;
  return {
    text: `${once.format(total.agent_lines_surviving_once)} counted once for cost`,
    why:
      "What the cost per agent line that survived review divides by. A line opened in more than one pull request counts in part in " +
      "each, as its cost does, and survives in all of them while any one keeps it: fewer than the count beside it where those " +
      "pull requests are all here, more where only some are. Only pull requests with a cost are in it.",
  };
}

/** Where a pull request's page is: the repository's name has slashes, so it goes in as one part. */
export function pullHref(p: { repo: string; number: number }): string {
  return `#/pull/${encodeURIComponent(p.repo)}/${p.number}`;
}

/** A link is only followed to a web address. */
export const web = (url: string | null | undefined): string | undefined => (url && /^https?:\/\//i.test(url) ? url : undefined);

/** At most five names, then how many are left: `a, b, c, d, e and 2 more`. */
export function nameSome(names: string[]): string {
  const shown = names.slice(0, 5);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  if (shown.length <= 1) return shown[0] ?? "";
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

const STATES: Record<string, string> = {
  approved: "approved",
  changes_requested: "asked for changes",
  commented: "commented",
  dismissed: "dismissed",
};

/** What a review or comment was, in a few words. Never what it said: that is not kept. */
export function feedbackLabel(f: PullFeedback): string {
  if (f.kind === "review") return `Review: ${STATES[f.state ?? ""] ?? "submitted"}`;
  if (f.kind === "conversation") return "Comment in the conversation";
  const where = f.path ? ` on ${f.path}${f.line ? `:${f.line}` : ""}` : "";
  return `${f.reply ? "Reply" : "Comment"}${where}`;
}

/**
 * Whose a review or comment is: the pull request's author's, a bot's, or
 * another person's. A bot that opened the pull request is its author there,
 * as the Action and the server have it: what it says on its own pull request
 * is no review.
 */
export type By = "people" | "bots" | "author";
export const byOf = (f: PullFeedback, author: string): By => (f.author === author ? "author" : f.bot ? "bots" : "people");

/** What one person or bot did on a pull request. */
export type FeedbackRow = Pick<PullReviewer, "author" | "reviews" | "changes_requested" | "inline" | "replies" | "conversation">;

export interface FeedbackCount {
  by: By;
  /** Who they were, most active first, then by name. None for a group nobody is in. */
  rows: FeedbackRow[];
}

/**
 * A pull request's reviews and comments by whose they are, one row each:
 * reviewers who are people, bots, and the author (whose own comments are
 * answers, not review). All as the server counted them (`ReviewSplit`), in
 * its order: nothing is counted here. Nobody, from a server from before it
 * did (null).
 */
export function countFeedback(split: Pick<ReviewSplit, "reviewers" | "author"> | null): FeedbackCount[] {
  const shown = ({ author, reviews, changes_requested, inline, replies, conversation }: FeedbackRow): FeedbackRow => ({ author, reviews, changes_requested, inline, replies, conversation });
  const reviewers = split?.reviewers ?? [];
  return [
    { by: "people", rows: reviewers.filter((r) => !r.bot).map(shown) },
    { by: "bots", rows: reviewers.filter((r) => r.bot).map(shown) },
    { by: "author", rows: split?.author ? [shown(split.author)] : [] },
  ];
}

type Rounds = NonNullable<ReviewSplit["rounds"]>;
const roundsWord = (n: number): string => (n === 1 ? "round" : "rounds");

/** Rounds by whose feedback they followed: "2 after bots only, 1 after people only, 1 after both". Those with none are left out. */
export function roundsByWho(rounds: Rounds): string {
  return [
    rounds.bots > 0 && `${count(rounds.bots)} after bots only`,
    rounds.people > 0 && `${count(rounds.people)} after people only`,
    rounds.both > 0 && `${count(rounds.both)} after both`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The split of a pull request's rounds, when it is known and is of the
 * rounds shown: the server keeps one only when it comes to as many, and one
 * that does not (a server and a page of different versions) is not shown
 * beside another number.
 */
function splitOf(p: Pick<PullRow, "review_rounds" | "review_split">): Rounds | null {
  const rounds = p.review_split?.rounds;
  return rounds && rounds.bots + rounds.people + rounds.both === p.review_rounds ? rounds : null;
}

type Reviewed = Pick<PullRow, "review_comments" | "bot_review_comments" | "review_rounds" | "review_split">;

/**
 * Under the review comments: how many by people and by bots, in how many
 * rounds, and whose feedback the rounds followed when that is known.
 */
export function reviewNote(p: Reviewed): string {
  const start = `${count(p.review_comments)} by people, ${count(p.bot_review_comments)} by bots, in ${count(p.review_rounds)} ${roundsWord(p.review_rounds)}`;
  const rounds = splitOf(p);
  return rounds && p.review_rounds > 0 ? `${start}: ${roundsByWho(rounds)}` : `${start} of review`;
}

/** The same split for the rounds of a pull request in a list, as a title. Nothing where there are no rounds. */
export function roundsTitle(p: Pick<PullRow, "review_rounds" | "review_split">): string | undefined {
  if (p.review_rounds === 0) return undefined;
  const rounds = splitOf(p);
  if (!rounds) return "Whose feedback they followed is not known";
  return roundsByWho(rounds);
}

/** Why the rounds' split is not known, as the server says it (`ReviewSplit.unknown`), and what would make it known. */
const UNKNOWN_ROUNDS: Record<NonNullable<ReviewSplit["unknown"]>, string> = {
  action_did_not_say:
    "Not known: its last report was from an Action that counts the rounds and does not say whose feedback each followed. A report from version 0.4.0 of the Action or later says it.",
  not_kept:
    "Not known: what its Action said of them was not kept when it was last reported. Its next report brings it: run its workflow again. (Never on one with more than 300 rounds, 50 names in one round or 2,000 in all: the Action names none for it.)",
};

/**
 * Whose feedback a pull request's rounds followed, as a sentence for its
 * page; and when that is not known, why not, and what would make it known.
 */
export function roundsLine(p: Pick<PullDetail, "review_rounds" | "review_split">): string {
  const rounds = splitOf(p);
  const split = p.review_split;
  if (rounds && p.review_rounds === 0) return "No round: no feedback was followed by a commit.";
  if (rounds) return `${roundsByWho(rounds)}.`;
  if (!split) return "Not worked out yet.";
  return (split.unknown && UNKNOWN_ROUNDS[split.unknown]) || "Not known.";
}

/**
 * How current a pull request's figures are: when the Action last reported
 * it, and when its lines were matched to sessions if that was later. `when`
 * writes a time out.
 */
export function matchedLine(
  p: Pick<PullRow, "updated_at" | "matched_at" | "matchable">,
  when: (iso: string | null) => string = dateTime,
): string {
  const reported = `Last reported by the Action ${when(p.updated_at)}`;
  if (!p.matchable) {
    return `${reported}, before what its lines are matched by was kept: sessions uploaded since then count with its next report.`;
  }
  // A report matches the lines as it is stored: the two times are then one.
  const since = p.matched_at != null && Date.parse(p.matched_at) - Date.parse(p.updated_at) > 1000;
  return since
    ? `${reported}; its lines were matched to sessions again ${when(p.matched_at)}.`
    : `${reported}. Sessions uploaded since then are not counted yet.`;
}

/**
 * Match again every pull request the filters choose. The server does some
 * at a time: `send` is asked until none remain, and `progress` hears how
 * many are done after each answer.
 */
export async function matchAll(
  send: (body: Record<string, string | undefined>) => Promise<PullMatches>,
  filters: { repo?: string; state?: string; since?: string },
  progress: (done: number) => void = () => {},
): Promise<{ matched: number; needs_report: number; failed: number }> {
  let matched = 0;
  let started: string | undefined;
  let left = Infinity;
  for (;;) {
    const answer = await send({ ...filters, started });
    matched += answer.matched;
    started = answer.started;
    progress(matched);
    // An answer that got no further would be asked for forever: what remains could not be matched.
    const stuck = answer.matched === 0 && answer.remaining >= left;
    if (answer.remaining === 0 || stuck) return { matched, needs_report: answer.needs_report, failed: answer.remaining };
    left = answer.remaining;
  }
}

const HISTORY_EVENTS: Record<string, string> = {
  opened: "Opened",
  synchronize: "Pushed",
  reopened: "Reopened",
  ready_for_review: "Marked ready",
  closed: "Closed",
  review: "Reviewed",
  review_comment: "Commented",
  manual: "Reported by hand",
  settled: "Reported again after opening",
  match: "Matched again",
};

/** What prompted a report, in the words the history shows. */
export function historyEvent(event: string): string {
  return HISTORY_EVENTS[event] ?? event.replaceAll("_", " ");
}

/** The part of a history reason that sits beside the headline figure. */
export function figureBecause(reason: string): string {
  return (reason.split(":")[0] ?? reason).trim();
}

/**
 * The sentence beside the agent figure when that figure moved: what it was
 * until this report, and why. Null when there is nothing earlier, or when
 * the agent lines are the same as then.
 */
export function figureShift(
  history: readonly { at: string; agent_lines: number; change: { reason: string | null } }[],
  when: (iso: string) => string,
  amount: (n: number) => string,
): string | null {
  const latest = history[0];
  const previous = history[1];
  if (!latest?.change.reason || !previous || previous.agent_lines === latest.agent_lines) return null;
  return `Was ${amount(previous.agent_lines)} until ${when(latest.at)}: ${figureBecause(latest.change.reason)}.`;
}

type AfterMerge = { checkpoint: "7d" | "30d"; agent_lines: number; surviving: number; age_seconds: number };
const AFTER_DAYS = { "7d": 7, "30d": 30 } as const;

/**
 * A pull request's reports and the counts made after it was merged, as one
 * list by time, newest first: two kinds of thing, shown in one table. A
 * count made at the same moment as a report comes after it.
 */
export function timeline<R extends { at: string }, C extends { at: string }>(
  history: readonly R[],
  counts: readonly C[] | null | undefined,
): ({ at: string; report: R; count?: undefined } | { at: string; count: C; report?: undefined })[] {
  return [...history.map((report) => ({ at: report.at, report })), ...(counts ?? []).map((count) => ({ at: count.at, count }))].sort(
    (a, b) => Date.parse(b.at) - Date.parse(a.at) || Number("count" in a) - Number("count" in b),
  );
}

/** What a count after merging is called in the list: "7 days after merge". */
export const afterMergeName = (row: Pick<AfterMerge, "checkpoint">): string => `${AFTER_DAYS[row.checkpoint]} days after merge`;

/**
 * A count after merging, in words: "30 days after merge: 498 of 520 agent
 * lines still there". One counted a day or more late says on which day.
 */
export function afterMergeLine(row: AfterMerge, amount: (n: number) => string = String): string {
  const days = AFTER_DAYS[row.checkpoint];
  const day = Math.floor(row.age_seconds / 86_400);
  const late = day > days ? ` (counted on day ${day})` : "";
  return `${days} days after merge: ${amount(row.surviving)} of ${amount(row.agent_lines)} agent ${row.agent_lines === 1 ? "line" : "lines"} still there${late}`;
}

/**
 * The tile of a merged pull request's agent lines 30 days on: the share,
 * and what it is of. Until that count is made, a dash, with the count at 7
 * days if there is one, or when the first is to come.
 */
export function afterMergeTile(
  rows: readonly AfterMerge[] | null | undefined,
  mergedAt: string | null,
  share: (part: number, whole: number) => string,
  amount: (n: number) => string = String,
  now: number = Date.now(),
): { value: string; part: number | null; note: string } {
  const at = (age: "7d" | "30d") => (rows ?? []).find((row) => row.checkpoint === age);
  const of = (row: AfterMerge) => `${amount(row.surviving)} of ${amount(row.agent_lines)} agent lines`;
  const seven = at("7d");
  const thirty = at("30d");
  if (thirty) {
    const day = Math.floor(thirty.age_seconds / 86_400);
    return {
      value: share(thirty.surviving, thirty.agent_lines),
      part: thirty.agent_lines > 0 ? thirty.surviving / thirty.agent_lines : null,
      note: `${of(thirty)}${day > 30 ? `, counted on day ${day}` : ""}${seven ? `; ${share(seven.surviving, seven.agent_lines)} at 7 days` : ""}`,
    };
  }
  const age = mergedAt ? (now - Date.parse(mergedAt)) / 86_400_000 : NaN;
  if (seven) {
    // Past day 30 with no count is not waiting for the day: no run has counted it.
    const thirtieth = age >= 30 ? "not counted at 30 days" : "not 30 days yet";
    return { value: "–", part: null, note: `${thirtieth}; at 7 days ${share(seven.surviving, seven.agent_lines)}, ${of(seven)}` };
  }
  if (age < 7) return { value: "–", part: null, note: "counted 7 and 30 days after it was merged" };
  return { value: "–", part: null, note: "not counted: a scheduled run of the Action does it, for lines whose sessions are kept" };
}

/** Below this many pull requests reached, no rate is shown beside another's: too few to compare. The comparison's least number. */
export const MIN_PULLS = MIN_N;

const SIGNALS: Record<string, string> = {
  revert_sha: "names the merge commit",
  revert_pull: "its pull request reverts this one",
  revert_bulk: "a revert, taking most of the lines",
  fix_message: "fix word in the subject",
  fix_conventional: "fix: type",
  fix_branch: "fix/ branch",
  fix_pr_title: "fix word in the pull request's title",
  bug_issue: "closes an issue labelled a bug",
};

/** Why a later commit is the kind it is, in words. */
export const signalName = (id: string): string => SIGNALS[id] ?? id;

/** What a later commit is to the pull request, in a word or two. */
export function laterKind(c: Pick<PullOutcomeCommit, "kind" | "likely" | "relanded_at">): string {
  if (c.kind === "revert") return c.relanded_at ? "revert, relanded" : "revert";
  if (c.kind === "fix") return c.likely ? "likely fix" : "changed by a fix";
  return "rework";
}

/** What later commits did by one age, in a few words: "reverted", "2 fixes, 1 rework", "nothing". */
export function laterWindow(w: PullOutcomeWindow): string {
  const parts: string[] = [];
  if (w.revert_commits > 0) parts.push(w.reverted ? "reverted" : "reverted, relanded");
  if (w.fix_commits > 0) parts.push(`${count(w.fix_commits)} ${w.fix_commits === 1 ? "fix" : "fixes"}`);
  if (w.rework_commits > 0) parts.push(`${count(w.rework_commits)} rework`);
  return parts.length ? parts.join(", ") : "nothing";
}

/**
 * The tile of what later commits did to a merged pull request's lines, by 7
 * days after merging (the merge clock): a dash until that is read, and why.
 */
export function laterTile(outcomes: PullOutcomes | null | undefined, mergedAt: string | null, now: number = Date.now()): { value: string; note: string } {
  const age = mergedAt ? (now - Date.parse(mergedAt)) / 86_400_000 : NaN;
  if (!outcomes) return { value: "–", note: "not read: a scheduled run of the Action 0.5.0 or later reads them" };
  const seven = outcomes.windows["7d"];
  const thirty = outcomes.windows["30d"];
  if (thirty.reached) return { value: laterWindow(thirty), note: `in the 30 days after merging; by day 7: ${laterWindow(seven)}` };
  if (seven.reached) return { value: laterWindow(seven), note: "in the 7 days after merging; 30 days not read yet" };
  if (age < 7) return { value: "–", note: "read 1, 7 and 30 days after it was merged" };
  return { value: "–", note: outcomes.scanned_until ? `read up to ${dateTime(outcomes.scanned_until)}` : "not read yet: a scheduled run of the Action reads them" };
}

/** A count as a server sent it, or 0 for one that is no number. */
const sent = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);
const thing = (value: unknown): value is Record<string, unknown> => value != null && typeof value === "object";
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

const WINDOW_COUNTS = ["revert_commits", "agent_lines_reverted", "fix_commits", "likely_fix_commits", "agent_lines_fixed", "rework_commits", "agent_lines_reworked"] as const;
const AT_COUNTS = ["pulls_reached", "pulls_total", "agent_lines", "pulls_reverted", "sessions_fixed", ...WINDOW_COUNTS] as const;
const KINDS: readonly OutcomeKind[] = ["revert", "fix", "rework"];

/**
 * A pull request's later commits as the page reads them: null when what a
 * server sent has not all three ages, and of its commits only those that are
 * ones. Whatever is sent, the page does not break on it.
 */
export function laterOf(outcomes: unknown): PullOutcomes | null {
  if (!thing(outcomes) || !thing(outcomes.windows)) return null;
  const windows = outcomes.windows;
  const ages = (["1d", "7d", "30d"] as const).map((age) => windows[age]);
  if (!ages.every(thing)) return null;
  const window = (w: Record<string, unknown>): PullOutcomeWindow => ({
    reached: w.reached === true,
    reverted: w.reverted === true,
    ...(Object.fromEntries(WINDOW_COUNTS.map((name) => [name, sent(w[name])])) as Record<(typeof WINDOW_COUNTS)[number], number>),
  });
  const commits = (Array.isArray(outcomes.commits) ? outcomes.commits : []).filter(
    (c): c is Record<string, unknown> => thing(c) && typeof c.sha === "string" && typeof c.landed_at === "string",
  );
  return {
    scanned_until: text(outcomes.scanned_until),
    windows: { "1d": window(ages[0]!), "7d": window(ages[1]!), "30d": window(ages[2]!) },
    commits: commits.map((c): PullOutcomeCommit => ({
      sha: c.sha as string,
      url: text(c.url),
      kind: KINDS.includes(c.kind as OutcomeKind) ? (c.kind as OutcomeKind) : "rework",
      signals: (Array.isArray(c.signals) ? c.signals : []).filter((s): s is string => typeof s === "string"),
      landed_at: c.landed_at as string,
      by_pull: typeof c.by_pull === "number" ? c.by_pull : null,
      lines: sent(c.lines),
      agent_lines: sent(c.agent_lines),
      counted: c.counted === true,
      likely: c.likely === true,
      relanded_at: text(c.relanded_at),
      sessions: (Array.isArray(c.sessions) ? c.sessions : [])
        .filter((s): s is Record<string, unknown> => thing(s) && [s.machine_id, s.source, s.session_id].every((v) => typeof v === "string"))
        .map((s) => ({ machine_id: s.machine_id as string, source: s.source as string, session_id: s.session_id as string, lines: sent(s.lines) })),
    })),
  };
}

/** Counts a server from before them does not send: left out, not taken for 0, so what needs them is not shown. */
const AT_LATER = ["pulls_fixed", "pulls_likely_fixed", "fix_commits_split", "rework_commits_split", "pulls_mixed"] as const;

/** Of `names`, those a server sent as numbers: the others left out, not taken for 0. */
const sentOnly = (value: Record<string, unknown>, names: readonly string[]) =>
  Object.fromEntries(names.filter((name) => typeof value[name] === "number" && Number.isFinite(value[name])).map((name) => [name, value[name]]));

/** One age's counts of a summary as a server sent it, or null for none. */
function atOf(value: unknown): PullOutcomesAt | null {
  if (!thing(value)) return null;
  return {
    ...Object.fromEntries(AT_COUNTS.map((name) => [name, sent(value[name])])),
    ...sentOnly(value, AT_LATER),
  } as unknown as PullOutcomesAt;
}

/**
 * Of `/prs/outcomes/summary` as a server sent it, one age's rows: each
 * group's and the total, as counts. Null when there is no total; a group
 * with nothing for that age is left out.
 */
export function outcomeRows(summary: unknown, age: OutcomeAge): { groups: { key: string; at: PullOutcomesAt }[]; total: PullOutcomesAt } | null {
  if (!thing(summary) || !thing(summary.total)) return null;
  const total = atOf(summary.total[`outcomes_${age}`]);
  if (!total) return null;
  const groups = (Array.isArray(summary.groups) ? summary.groups : []).flatMap((g) => {
    const at = thing(g) && typeof g.key === "string" ? atOf(g[`outcomes_${age}`]) : null;
    return at ? [{ key: (g as { key: string }).key, at }] : [];
  });
  return { groups, total };
}

const tenth = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/** Lines that are shares of lines, split over sessions: to a tenth, a whole number as one. "2", "1.5". */
export const tenths = (n: number): string => tenth.format(n);

/** Of an age's pull requests, how many reached it: "4 of 9". */
export const reachedOf = (at: Pick<PullOutcomesAt, "pulls_reached" | "pulls_total">): string => `${count(at.pulls_reached)} of ${count(at.pulls_total)}`;

/**
 * A count per 1,000 agent lines of the pull requests that reached an age,
 * to one decimal; a dash with no lines, and "too few" below `MIN_PULLS`
 * reached, where a rate says little and is not to be set beside another.
 */
export function perThousand(n: number, at: Pick<PullOutcomesAt, "pulls_reached" | "agent_lines">): string {
  if (at.pulls_reached === 0 || at.agent_lines <= 0) return "–";
  if (at.pulls_reached < MIN_PULLS) return "too few";
  return ((n / at.agent_lines) * 1000).toFixed(1);
}

/** Of the pull requests that reached an age, the share reverted by then and not relanded. */
export function revertedShare(at: Pick<PullOutcomesAt, "pulls_reached" | "pulls_reverted">): string {
  if (at.pulls_reached === 0) return "–";
  if (at.pulls_reached < MIN_PULLS) return `${count(at.pulls_reverted)} (too few)`;
  return `${Math.round((at.pulls_reverted / at.pulls_reached) * 100)}% (${count(at.pulls_reverted)})`;
}

const CI_STATES: readonly CiState[] = ["pending", "success", "failure", "none", "unknown"];

/** What CI said of a commit, as a server sent it: null for none, or for one that is no answer. */
export function ciOf(value: unknown): PullCi | null {
  if (!thing(value) || !CI_STATES.includes(value.state as CiState)) return null;
  const maybe = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) ? n : null);
  const names = (Array.isArray(value.failed_checks) ? value.failed_checks : []).filter((n): n is string => typeof n === "string");
  return {
    state: value.state as CiState,
    failed: maybe(value.failed),
    total: maybe(value.total),
    cancelled: maybe(value.cancelled),
    checked_at: text(value.checked_at),
    ...(names.length > 0 ? { failed_checks: names } : {}),
  };
}

/** A pull request's heads as a server sent them, those that are ones; and undefined from a server before them, which is told apart. */
export function headsOf(value: unknown): PullHead[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((head): PullHead[] => {
    if (!thing(head) || typeof head.sha !== "string") return [];
    return [{ sha: head.sha, first_reported_at: text(head.first_reported_at) ?? "", ci: ciOf(head.ci) ?? { state: "unknown", failed: null, total: null, cancelled: null, checked_at: null } }];
  });
}

const checksOf = (n: number | null) => (n == null ? "" : `${count(n)} ${n === 1 ? "check" : "checks"}`);

/** Read as still running, and not read since: `none` with checks counted, which a read of nothing never has. */
const agedPending = (ci: PullCi): boolean => ci.state === "none" && ci.total != null && ci.total > 0;

/** What CI said of a commit, in a few words: "red, 1 of 3 checks failed", "green, 3 checks", "still running", "none to go by", "not read", "not known". */
export function ciWords(ci: PullCi | null | undefined): string {
  if (!ci) return "not known";
  if (ci.state === "failure") return ci.failed != null && ci.total != null ? `red, ${count(ci.failed)} of ${checksOf(ci.total)} failed` : "red";
  if (ci.state === "success") return ci.total != null ? `green, ${checksOf(ci.total)}` : "green";
  if (ci.state === "pending") return ci.total != null ? `still running (${checksOf(ci.total)} so far)` : "still running";
  if (ci.state === "unknown") return "not read";
  if (agedPending(ci)) return `still running when last read (${checksOf(ci.total)} so far), not read since`;
  return ci.cancelled ? `none to go by, ${checksOf(ci.cancelled)} cancelled` : "none to go by";
}

/** The days after a merge commit was first reported in which the Action is asked for its CI (the server's `PENDING_DAYS`). */
const MERGE_CI_DAYS = 7;

/**
 * What CI said of the commit a pull request was merged as, as a sentence
 * for its page. With no merge commit known (reported merged by an Action
 * from before 0.5.0) it is not known, and nothing reads it; one not read in
 * the days it was asked for (`knownAt`, when its merge commit was first
 * reported) is not known either, and no longer asked for.
 */
export function mergeCiWords(ci: PullCi | null, mergeCommitKnown: boolean, knownAt: string | null = null, now: number = Date.now()): string {
  if (!mergeCommitKnown) return "Not known: it was reported merged by an Action from before 0.5.0, which named no merge commit.";
  if (!ci || ci.state === "unknown") {
    const asked = knownAt == null || now < Date.parse(knownAt) + MERGE_CI_DAYS * 86_400_000;
    return asked
      ? "Not read yet: the Action reads the checks the push of the commit it was merged as started."
      : `Not known: no run of the Action read the checks on the commit it was merged as in the ${MERGE_CI_DAYS} days after it was reported, and it is not asked for any more.`;
  }
  const names = ci.failed_checks ? ` (${ci.failed_checks.join(", ")})` : "";
  if (ci.state === "failure") return `The base branch was red: ${ci.failed != null && ci.total != null ? `${count(ci.failed)} of ${checksOf(ci.total)} failed` : "checks failed"}${names}.`;
  if (ci.state === "success") return `The base branch was green${ci.total != null ? ` (${checksOf(ci.total)})` : ""}.`;
  if (ci.state === "pending") return `The merge commit's checks were still running when last read${ci.total != null ? ` (${checksOf(ci.total)} so far)` : ""}.`;
  if (agedPending(ci)) return `The merge commit's checks were still running when last read (${checksOf(ci.total)} so far), and were not read since.`;
  return ci.cancelled ? `No checks to go by on the commit it was merged as: ${checksOf(ci.cancelled)} cancelled.` : "No checks to go by on the commit it was merged as.";
}

/** Whether CI was red where a session's lines arrived, in a word; a dash while not known. */
export const arrivalWords = (red: boolean | null | undefined): string => (red == null ? "–" : red ? "red" : "green");

/** A commit's page in the repository the pull request's address names, or null when that is not GitHub's shape. */
export function commitHref(pullUrl: string | null, sha: string): string | null {
  const page = web(pullUrl);
  const found = page && /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/\d+/.exec(page);
  return found ? `${found[1]}/commit/${sha}` : null;
}

const CI_COUNTS = ["heads_with_ci", "heads_failed", "sessions_with_ci", "red_on_arrival_sessions", "pulls_merge_known", "pulls_merge_failed", "pulls_ci_unknown"] as const;

/** A group's CI counts of a summary as a server sent them, or null for none (a server from before them). */
export function outcomeCiOf(value: unknown): PullOutcomesCi | null {
  if (!thing(value)) return null;
  return {
    ...Object.fromEntries(CI_COUNTS.map((name) => [name, sent(value[name])])),
    ...sentOnly(value, ["pulls_arrival_known", "pulls_red_on_arrival", "pulls_mixed"]),
  } as unknown as PullOutcomesCi;
}

/**
 * Of `/prs/outcomes/summary` as a server sent it, the CI counts by group
 * key, and the total; null when the server sent none, and the columns are
 * then not shown.
 */
export function outcomeCiRows(summary: unknown): { groups: Map<string, PullOutcomesCi>; total: PullOutcomesCi } | null {
  if (!thing(summary) || !thing(summary.total)) return null;
  const total = outcomeCiOf(summary.total.ci);
  if (!total) return null;
  const groups = new Map<string, PullOutcomesCi>();
  for (const g of Array.isArray(summary.groups) ? summary.groups : []) {
    const ci = thing(g) && typeof g.key === "string" ? outcomeCiOf(g.ci) : null;
    if (ci) groups.set((g as { key: string }).key, ci);
  }
  return { groups, total };
}

/**
 * A merged pull request's badges in the list, in words, not colour alone:
 * "reverted", "2 fixes" (changed by fix commits: linked, not caused) and
 * "base red" (its merge commit's checks failed). None from a server from
 * before them.
 */
export function rowBadges(p: Pick<PullRow, "later" | "merge_ci_state">): { text: string; title: string }[] {
  const badges: { text: string; title: string }[] = [];
  const later = p.later;
  const by = later?.age === "30d" ? "30 days" : "7 days";
  if (later?.reverted) badges.push({ text: "reverted", title: `Reverted within ${by} of merging, and not relanded` });
  if (later && later.fix_commits > 0) {
    badges.push({
      text: later.fix_commits === 1 ? "1 fix" : `${count(later.fix_commits)} fixes`,
      title: `Fix commits changed its agent lines within ${by} of merging (${count(later.likely_fix_commits)} likely): linked, not caused`,
    });
  }
  if (p.merge_ci_state === "failure") badges.push({ text: "base red", title: "The checks of the commit it was merged as failed: linked, not caused" });
  return badges;
}

/** As `ofKnown`, of a group's figures: below `MIN_PULLS` known, too few for a share to say much. */
export function ofEnough(part: number, known: number): string {
  if (known > 0 && known < MIN_PULLS) return `too few (${count(part)} of ${count(known)})`;
  return ofKnown(part, known);
}

/** A share of those known, "33% (1 of 3)"; a dash where none is known. */
export function ofKnown(part: number, known: number): string {
  if (known <= 0) return "–";
  return `${Math.round((part / known) * 100)}% (${count(part)} of ${count(known)})`;
}

/** Who a review value row is: the bot's login, the command and its effort as typed, or all people. */
export function reviewerName(r: Pick<ReviewValueRow, "reviewer">): string {
  const who = r.reviewer;
  if (who.kind === "bot") return who.login;
  if (who.kind === "local") return `/${who.command}${who.effort ? ` ${who.effort}` : ""}`;
  return "People (all together)";
}

/**
 * How many of a reviewer's comments or findings were followed by a change,
 * its own suggestions applied among them, and what share that is of those
 * whose outcome is known: "3 (60%)". Those not known are left out of the
 * share, so that pull requests from an older Action do not lower it. A dash
 * when none is known, or how many there are is not. The title says the rest.
 */
export function followedCell(o: Pick<ReviewValueRow, "changed" | "applied_suggestions" | "unchanged" | "unknown" | "items_known">): { text: string; title: string } {
  if (!o.items_known) return { text: "–", title: "Not known: none of its runs said how many it found" };
  const changes = o.changed + o.applied_suggestions;
  const known = changes + o.unchanged;
  if (known === 0) return { text: "–", title: o.unknown > 0 ? `Not known for any of them (${count(o.unknown)})` : "None" };
  const parts = [`${count(changes)} of ${count(known)} whose outcome is known`];
  if (o.applied_suggestions > 0) parts.push(`${count(o.applied_suggestions)} of those the bot's own suggestion, applied`);
  if (o.unknown > 0) parts.push(`${count(o.unknown)} not known`);
  return { text: `${count(changes)} (${Math.round((changes / known) * 100)}%)`, title: parts.join("; ") };
}

/** Why a cost of a review value row is not known, for the dash's tooltip. */
function notPriced(r: Pick<ReviewValueRow, "reviewer" | "cost_usd" | "price_since">): string {
  if (r.reviewer.kind === "people") return "People's time is not counted";
  if (r.reviewer.kind === "bot" && r.price_since) return "Not known: a pull request it reviewed was opened at no known time, so its share of a month's seats is not either";
  if (r.reviewer.kind === "bot") return "No price is entered for this bot: an admin can enter one on the Team page";
  return "Not known: a run in the cloud is billed apart, and no run here has a cost";
}

/**
 * A row's four cost figures as cells: each a value, or a dash with why it
 * is not known. A local command's are floors ("at least"); a seat price is
 * spread over the pull requests the bot reviewed, and over every pull
 * request opened that month. The cost of a change is an estimate ("~") where
 * it is of a floor, or some outcomes are not known: those may be changes too.
 */
export function reviewCosts(r: ReviewValueRow): Record<"cost" | "perReviewed" | "perMonth" | "perChange", { text: string; title?: string }> {
  const money = (value: number | null, why: string) => (value == null ? { text: "–", title: why } : { text: costText(value, false, r.cost_is_floor) });
  const none = notPriced(r);
  const since = r.price_since ? `Price entered ${dateTime(r.price_since)}, for the whole period shown` : undefined;
  const changes = r.changed + r.applied_suggestions;
  const unsure = r.cost_is_floor || r.unknown > 0 || !r.items_known;
  return {
    cost: r.cost_usd == null ? { text: "–", title: none } : { text: costText(r.cost_usd, false, r.cost_is_floor), title: r.cost_is_floor ? "A floor: what its subagents cost, without the main thread's own tokens" : since },
    perReviewed: money(r.cost_per_reviewed_pull_usd, none),
    perMonth: money(r.cost_per_month_pull_usd, r.cost_usd == null ? none : "Only a price by the seat is spread over every pull request"),
    perChange:
      r.cost_per_change_usd != null
        ? { text: costText(r.cost_per_change_usd, unsure, false), title: unsure ? "An estimate: its cost is a floor, or some of its outcomes are not known and may be changes too" : undefined }
        : { text: "–", title: r.cost_usd == null ? none : changes === 0 && r.unchanged === 0 ? "Not known: none of its outcomes is known" : "None was followed by a change" },
  };
}

/** A row's applied suggestions in a cell: a bot's own only, and a dash where none of its outcomes is known. */
export function appliedCell(r: Pick<ReviewValueRow, "reviewer" | "changed" | "applied_suggestions" | "unchanged" | "unknown">): { text: string; title?: string } {
  if (r.reviewer.kind !== "bot") return { text: "–", title: "Only a bot's own commit applies its suggestion" };
  if (r.changed + r.applied_suggestions + r.unchanged === 0 && r.unknown > 0) return { text: "–", title: "Not known: none of its outcomes is known" };
  return { text: count(r.applied_suggestions) };
}

/** A row's rounds alone in a cell: a dash where none of its pull requests' rounds is known, and over how many where some are. */
export function roundsAloneCell(r: Pick<ReviewValueRow, "pulls" | "rounds_alone" | "pulls_with_rounds_known">): { text: string; title?: string } {
  if (r.rounds_alone == null) return { text: "–", title: "A local run makes no round" };
  const known = r.pulls_with_rounds_known ?? r.pulls;
  if (known === 0) return { text: "–", title: "Not known: whose feedback its rounds followed was not said (an Action before 0.4.0)" };
  return { text: count(r.rounds_alone), title: known < r.pulls ? `Of the ${count(known)} of its ${count(r.pulls)} pull requests whose rounds are known` : undefined };
}

/** Hours from opening to merging, in words: "median 5.5 hours over 12 merged". */
export function mergeHoursText(h: MergeHours): string {
  if (h.median_hours == null) return "none merged";
  return `median ${tenths(h.median_hours)} ${h.median_hours === 1 ? "hour" : "hours"} over ${count(h.pulls)} merged`;
}

/**
 * What followed a reviewer's comments on one pull request, in a cell: "3 of 5
 * (1 a suggestion applied, 1 not known)", its own suggestions applied among
 * the changes. A dash when no report said.
 */
export function commentOutcomesText(o: CommentOutcomes | null | undefined): string {
  if (!o) return "–";
  const all = o.changed + o.applied + o.unchanged + o.unknown;
  if (all > 0 && o.unknown === all) return `not known (${count(all)})`;
  const more = [o.applied > 0 ? `${count(o.applied)} ${o.applied === 1 ? "a suggestion" : "suggestions"} applied` : "", o.unknown > 0 ? `${count(o.unknown)} not known` : ""].filter(Boolean);
  return `${count(o.changed + o.applied)} of ${count(all)}${more.length ? ` (${more.join(", ")})` : ""}`;
}

/** What followed a run's findings, in a cell: "2 of 4 (1 not known)". A dash when how many it found is not known. */
export function findingOutcomesText(o: FindingOutcomes | null | undefined): string {
  if (!o) return "–";
  const all = o.changed + o.unchanged + o.unknown;
  if (all > 0 && o.unknown === all) return `not known (${count(all)})`;
  return `${count(o.changed)} of ${count(all)}${o.unknown > 0 ? ` (${count(o.unknown)} not known)` : ""}`;
}
