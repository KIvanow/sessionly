// Who reviewed a pull request on GitHub, and whose feedback each of its
// rounds of review followed; and the same over many pull requests. Nothing
// here reads or writes: `keepReviewSplit` in pulls.ts hands it what is kept
// of the pull request, and stores what it returns.
import { MIN_N } from "@sessionly/schema";
import type {
  CommentOutcomes,
  LocalReviewRun,
  MergeHours,
  PullFeedback,
  PullReviewer,
  ReviewerSummary,
  ReviewPrice,
  ReviewSplit,
  ReviewValueRow,
  RoundAuthor,
} from "@sessionly/schema";

/** What a pull request's split is worked out from. */
export interface SplitOf {
  /** Who opened it. */
  author: string;
  /** Its reviews and comments as kept. */
  feedback: PullFeedback[] | null;
  /** The rounds its last report counted, by commit. */
  reviewRounds: number;
  /** Whose feedback each of them followed, when that report said and it is kept. */
  roundAuthors: RoundAuthor[][] | null;
  /**
   * Whether that report was from an Action that says whose feedback each
   * round followed (0.4.0 and later). One from before counted the rounds
   * and said no more.
   */
  says: boolean;
}

/** The order logins are listed in, wherever they are: by code unit, the same on every machine. */
export const byLogin = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const items = (r: PullReviewer): number => r.reviews + r.inline + r.replies + r.conversation;

/**
 * Everyone in the reviews and comments, with what each did: the author
 * (null with nothing of their own), and everyone else. The one place that
 * says what is a review, a reply, a comment on the diff and a bot.
 */
function countedBy(author: string, feedback: PullFeedback[]): { own: PullReviewer | null; others: PullReviewer[] } {
  const found = new Map<string, PullReviewer>();
  for (const f of feedback) {
    let one = found.get(f.author);
    if (!one) {
      one = { author: f.author, bot: false, reviews: 0, changes_requested: 0, inline: 0, replies: 0, conversation: 0, first_at: f.at, last_at: f.at };
      found.set(f.author, one);
    }
    if (f.bot) one.bot = true;
    if (f.kind === "review") {
      one.reviews += 1;
      if (f.state === "changes_requested") one.changes_requested += 1;
    } else if (f.kind === "conversation") one.conversation += 1;
    else if (f.reply) one.replies += 1;
    else one.inline += 1;
    if (Date.parse(f.at) < Date.parse(one.first_at)) one.first_at = f.at;
    if (Date.parse(f.at) > Date.parse(one.last_at)) one.last_at = f.at;
  }
  const own = found.get(author) ?? null;
  found.delete(author);
  const others = [...found.values()].sort(
    (a, b) => Number(b.bot) - Number(a.bot) || items(b) - items(a) || byLogin(a.author, b.author),
  );
  return { own, others };
}

type Unknown = NonNullable<ReviewSplit["unknown"]>;

/**
 * The rounds as the last report has them, or why they are not known.
 *
 * Whose feedback each followed, when the report said so of as many as it
 * counted. Without that, an Action from before it said (`says` is false)
 * that counted no round is taken at its word: there are none. One that
 * counted some did not say whose feedback they followed, and nothing else
 * here can: when a commit was made is known only to the Action, and the
 * times its reports arrived put feedback given between a commit and its
 * push in the wrong round.
 *
 * And an Action that says, with nothing of it kept: the report went to a
 * server from before this that kept none of it, or was the one `backfill`
 * makes up of how the pull request began, which says nothing of its
 * rounds. Not even no rounds are known then, until its next report.
 */
export function saidRounds(of: Pick<SplitOf, "reviewRounds" | "roundAuthors" | "says">): RoundAuthor[][] | Unknown {
  if (of.roundAuthors != null && of.roundAuthors.length === of.reviewRounds) return of.roundAuthors;
  if (of.says) return "not_kept";
  return of.reviewRounds === 0 ? [] : "action_did_not_say";
}

/**
 * A pull request's reviewers and its rounds by who asked.
 *
 * The reviewers, and the author's own answers beside them, are counted
 * from whatever reviews and comments are kept.
 * The rounds are the Action's (`saidRounds`), from the commits' own times,
 * or not known, with why. A round is of bots when all who asked before it
 * are bots, of people when none is, and of both otherwise.
 *
 * In whatever order `feedback` comes.
 */
export function reviewSplit(of: SplitOf): ReviewSplit {
  const { own, others: reviewers } = of.feedback ? countedBy(of.author, of.feedback) : { own: null, others: [] };
  const found = saidRounds(of);
  if (typeof found === "string") return { reviewers, author: own, rounds: null, round_authors: null, unknown: found };
  const rounds = { bots: 0, people: 0, both: 0 };
  for (const authors of found) {
    const bots = authors.some((a) => a.bot);
    const people = authors.some((a) => !a.bot);
    // (A round nobody is named for cannot be: the Action names who it followed.)
    rounds[bots && people ? "both" : bots ? "bots" : "people"] += 1;
  }
  return { reviewers, author: own, rounds, round_authors: found, unknown: null };
}

const emptyRow = (author: string | null): ReviewerSummary => ({
  author,
  pulls: 0,
  reviews: 0,
  changes_requested: 0,
  inline: 0,
  replies: 0,
  conversation: 0,
  rounds_alone: 0,
  rounds_shared: 0,
  pulls_with_rounds_known: 0,
});

/** To review is to submit a review or to comment on the diff: a comment in the conversation alone is not. */
const reviewed = (r: PullReviewer): boolean => r.reviews + r.inline + r.replies > 0;

/**
 * The reviewers of many pull requests, summed: one row for each bot, and
 * one for all people together. Only those who reviewed: a bot that posts
 * its build's address in the conversation is no reviewer. A round is a
 * bot's alone when no one else's feedback came before it, and the people's
 * alone when only people's did; any other round it was part of is shared.
 * Rounds are counted only over the pull requests where they are known, and
 * each row says of how many of its pull requests that is.
 *
 * Bots first, most comments on the diff first and then by login; the
 * people's row last. A pull request with no split (null) has no part.
 */
export function summarizeReviewers(splits: (ReviewSplit | null)[]): ReviewerSummary[] {
  const bots = new Map<string, ReviewerSummary>();
  const people = emptyRow(null);
  const rowOf = (author: string): ReviewerSummary => {
    const row = bots.get(author) ?? emptyRow(author);
    bots.set(author, row);
    return row;
  };
  for (const split of splits) {
    if (!split) continue;
    // Who has a part in this one: those who reviewed, and whoever a round followed
    // (named by the Action, though their comments are among those no longer kept).
    const botsHere = new Set<string>();
    let peopleHere = false;
    for (const r of split.reviewers) {
      if (!reviewed(r)) continue;
      if (r.bot) botsHere.add(r.author);
      else peopleHere = true;
      const row = r.bot ? rowOf(r.author) : people;
      row.reviews += r.reviews;
      row.changes_requested += r.changes_requested;
      row.inline += r.inline;
      row.replies += r.replies;
      row.conversation += r.conversation;
    }
    for (const authors of split.round_authors ?? []) {
      const persons = authors.filter((a) => !a.bot).length;
      if (persons > 0) {
        peopleHere = true;
        people[persons === authors.length ? "rounds_alone" : "rounds_shared"] += 1;
      }
      for (const a of authors) {
        if (!a.bot) continue;
        botsHere.add(a.author);
        rowOf(a.author)[authors.length === 1 ? "rounds_alone" : "rounds_shared"] += 1;
      }
    }
    for (const row of [...[...botsHere].map(rowOf), ...(peopleHere ? [people] : [])]) {
      row.pulls += 1;
      if (split.round_authors) row.pulls_with_rounds_known += 1;
    }
  }
  const rows = [...bots.values()].sort((a, b) => b.inline - a.inline || byLogin(a.author!, b.author!));
  return people.pulls > 0 ? [...rows, people] : rows;
}

/** What one pull request brings to the review value rows (`reviewValue`). */
export interface ValueOf {
  /** When it was opened. */
  created_at: string | null;
  /** When it was merged. */
  merged_at?: string | null;
  split: ReviewSplit | null;
  /** What followed each reviewer's comments, as the Action last said. Null when it did not say. */
  outcomes: Record<string, CommentOutcomes> | null;
  /** Its local review runs, each with what followed its findings. */
  runs: LocalReviewRun[];
}

/** For each month (`YYYY-MM`, of when pull requests were opened, in UTC), in all repositories: how many were opened, and how many of those each bot reviewed. */
export type Months = Map<string, { pulls: number; reviewed: Map<string, number> }>;

/** The month a pull request was opened in, as `Months` has it. */
export const monthOf = (at: string | null): string | null => {
  const time = at == null ? NaN : Date.parse(at);
  return Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 7);
};

const dollars = (usd: number): number => Math.round(usd * 1e6) / 1e6;

/** The efforts in the order they rise: a row of a command is in this order, one with none first. */
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "ultra"];

type Row = ReviewValueRow & { months: Map<string, number> };

const valueRow = (reviewer: ReviewValueRow["reviewer"]): Row => ({
  reviewer,
  pulls: 0,
  items: 0,
  changed: 0,
  applied_suggestions: 0,
  unchanged: 0,
  unknown: 0,
  rounds_alone: reviewer.kind === "local" ? null : 0,
  pulls_with_rounds_known: reviewer.kind === "local" ? null : 0,
  items_known: reviewer.kind !== "local",
  cost_usd: null,
  cost_per_reviewed_pull_usd: null,
  cost_per_month_pull_usd: null,
  cost_per_change_usd: null,
  cost_is_floor: false,
  too_few: false,
  price_since: null,
  months: new Map(),
});

/**
 * What each reviewer's comments or findings led to, and what it cost, over
 * many pull requests: one row for each bot, one for each local review
 * command at each effort, and one for all people.
 *
 * - A reviewer's pull requests are those it reviewed or has a round in, as
 *   `summarizeReviewers` counts them; a command's are those it ran on.
 * - Its items are its comments on the diff that start a thread (as the
 *   Action counted them where it said what followed, else as kept), or its
 *   findings. Each is followed by a change, by a change the bot made itself,
 *   by none, or not known: all of a pull request's are not known when its
 *   last report did not say.
 * - A local run's cost and what it found count once, the first time it is
 *   seen; the pull requests are every one it ran on. Where its pull requests
 *   say different things followed it, they are not known.
 * - Cost is never guessed. A bot's is its price: by the pull request, that
 *   many times; by the seat, each month's seats spread over the pull
 *   requests it reviewed that month (`months`, in all repositories), the
 *   share of these. That price is also given spread over every pull request
 *   opened in those months, in all repositories. One whose pull requests are
 *   not all of a known month has a cost by the seat that is not known. A bot with no price, and people, have a cost that is
 *   not known. A local command's is what its runs' subagents cost: a floor,
 *   and not known for a run in the cloud.
 * - Too few: fewer pull requests than the comparison takes (`MIN_N`).
 *
 * Bots first, most items first and then by login; then the commands by
 * name and effort; the people's row last.
 */
export function reviewValue(pulls: ValueOf[], prices: ReviewPrice[], months: Months = new Map()): ReviewValueRow[] {
  const bots = new Map<string, Row>();
  const people = valueRow({ kind: "people" });
  const local = new Map<string, Row>();
  const botRow = (login: string): Row => {
    const row = bots.get(login) ?? valueRow({ kind: "bot", login });
    bots.set(login, row);
    return row;
  };
  const counted = new Set<string>();
  // A run counted in two pull requests is followed from each: where the two say different things, it is not known.
  const saidOf = new Map<string, string>();
  const disagreed = new Set<string>();
  for (const pull of pulls) {
    for (const run of pull.runs) {
      const said = JSON.stringify(run.outcomes ?? null);
      if (saidOf.has(run.key) && saidOf.get(run.key) !== said) disagreed.add(run.key);
      saidOf.set(run.key, said);
    }
  }
  for (const pull of pulls) {
    const month = monthOf(pull.created_at);
    const split = pull.split;
    if (split) {
      const botsHere = new Set<string>();
      let peopleHere = false;
      for (const r of split.reviewers) {
        if (!reviewed(r)) continue;
        const row = r.bot ? botRow(r.author) : people;
        if (r.bot) botsHere.add(r.author);
        else peopleHere = true;
        // Its own entry only: a login may be any name an object has already (`constructor`).
        const said = pull.outcomes && Object.hasOwn(pull.outcomes, r.author) ? pull.outcomes[r.author] : undefined;
        if (said) {
          row.items += said.changed + said.applied + said.unchanged + said.unknown;
          row.changed += said.changed;
          row.applied_suggestions += said.applied;
          row.unchanged += said.unchanged;
          row.unknown += said.unknown;
        } else {
          row.items += r.inline;
          row.unknown += r.inline;
        }
      }
      for (const authors of split.round_authors ?? []) {
        const persons = authors.filter((a) => !a.bot).length;
        if (persons > 0) {
          peopleHere = true;
          if (persons === authors.length) people.rounds_alone! += 1;
        }
        for (const a of authors) {
          if (!a.bot) continue;
          botsHere.add(a.author);
          if (authors.length === 1) botRow(a.author).rounds_alone! += 1;
        }
      }
      for (const row of [...[...botsHere].map(botRow), ...(peopleHere ? [people] : [])]) {
        row.pulls += 1;
        if (split.round_authors) row.pulls_with_rounds_known! += 1;
        if (month) row.months.set(month, (row.months.get(month) ?? 0) + 1);
      }
    }
    const commandsHere = new Set<Row>();
    for (const run of pull.runs) {
      const effort = run.effort && EFFORT_ORDER.includes(run.effort) ? run.effort : null;
      const key = `${run.command}\n${effort ?? ""}`;
      const row = local.get(key) ?? valueRow({ kind: "local", command: run.command, effort });
      local.set(key, row);
      // Every pull request the command ran on, including one whose run was already counted on another.
      commandsHere.add(row);
      if (counted.has(run.key)) continue;
      counted.add(run.key);
      row.cost_is_floor = true;
      if (run.cost_usd != null) row.cost_usd = (row.cost_usd ?? 0) + run.cost_usd;
      if (run.findings == null) continue;
      row.items_known = true;
      const o = run.outcomes && !disagreed.has(run.key) ? run.outcomes : { changed: 0, unchanged: 0, unknown: run.findings };
      row.items += o.changed + o.unchanged + o.unknown;
      row.changed += o.changed;
      row.unchanged += o.unchanged;
      row.unknown += o.unknown;
    }
    for (const row of commandsHere) row.pulls += 1;
  }

  const priceOf = new Map(prices.map((p) => [p.login, p]));
  for (const [login, row] of bots) {
    const price = priceOf.get(login);
    if (!price) continue;
    row.price_since = price.since;
    if (price.per === "pull_request") {
      row.cost_usd = price.usd * row.pulls;
      continue;
    }
    // By the seat: each month's seats, of which these pull requests carry their share. Of one opened at no
    // known time, the month is not known, nor so what share of which it carries.
    if ([...row.months.values()].reduce((sum, n) => sum + n, 0) < row.pulls) continue;
    const month = price.usd * (price.seats ?? 1);
    let cost = 0;
    let spent = 0;
    let all = 0;
    for (const [m, here] of row.months) {
      const that = months.get(m);
      cost += (month * here) / Math.max(here, that?.reviewed.get(login) ?? 0);
      spent += month;
      all += Math.max(here, that?.pulls ?? 0);
    }
    row.cost_usd = cost;
    row.cost_per_month_pull_usd = all > 0 ? dollars(spent / all) : null;
  }

  const finish = (row: Row): ReviewValueRow => {
    const { months: _, ...out } = row;
    if (out.cost_usd != null) {
      out.cost_per_reviewed_pull_usd = out.pulls > 0 ? dollars(out.cost_usd / out.pulls) : null;
      // A change is one someone made or the bot's own suggestion applied: both followed it.
      const changes = out.changed + out.applied_suggestions;
      out.cost_per_change_usd = changes > 0 ? dollars(out.cost_usd / changes) : null;
      out.cost_usd = dollars(out.cost_usd);
    }
    out.too_few = out.pulls < MIN_N;
    return out;
  };
  const effortAt = (row: Row) => (row.reviewer.kind === "local" && row.reviewer.effort ? EFFORT_ORDER.indexOf(row.reviewer.effort) : -1);
  const commandOf = (row: Row) => (row.reviewer.kind === "local" ? row.reviewer.command : "");
  const botRows = [...bots.values()].sort((a, b) => b.items - a.items || byLogin((a.reviewer as { login: string }).login, (b.reviewer as { login: string }).login));
  const localRows = [...local.values()].sort((a, b) => byLogin(commandOf(a), commandOf(b)) || effortAt(a) - effortAt(b));
  return [...botRows, ...localRows, ...(people.pulls > 0 ? [people] : [])].map(finish);
}

/** The middle of some numbers: the mean of the two middle ones of an even count. Null with none. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}

/**
 * Hours from opening to merging of the merged pull requests among
 * `pulls`, apart for those a bot reviewed (`reviewed`, as in
 * `summarizeReviewers`) and the others. One whose reviewers are not worked
 * out yet is in neither. To a tenth of an hour.
 */
export function mergeHours(pulls: Pick<ValueOf, "created_at" | "merged_at" | "split">[]): { bot_reviewed: MergeHours; not_bot_reviewed: MergeHours } {
  const hours = { bot: [] as number[], none: [] as number[] };
  for (const pull of pulls) {
    if (!pull.split || pull.merged_at == null || pull.created_at == null) continue;
    const took = (Date.parse(pull.merged_at) - Date.parse(pull.created_at)) / 3_600_000;
    if (!Number.isFinite(took) || took < 0) continue;
    const bot = pull.split.reviewers.some((r) => r.bot && reviewed(r)) || (pull.split.round_authors ?? []).some((round) => round.some((a) => a.bot));
    hours[bot ? "bot" : "none"].push(took);
  }
  const of = (list: number[]): MergeHours => {
    const middle = median(list);
    return { pulls: list.length, median_hours: middle == null ? null : Math.round(middle * 10) / 10 };
  };
  return { bot_reviewed: of(hours.bot), not_bot_reviewed: of(hours.none) };
}
