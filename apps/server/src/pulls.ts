// Pull requests reported by the GitHub Action, and which of their lines
// agents wrote. A pull request's added lines arrive as hashes; sessions
// uploaded with line hashes say which lines an agent added to which file.
// Matching the two needs no source code on the server.
import { costIsFloor } from "@sessionly/schema";
import type {
  CiReport,
  CiState,
  CommentOutcomes,
  FileHashes,
  FindingAt,
  FindingOutcomes,
  FindingsToCheck,
  LinesBy,
  LocalReviewRun,
  LocalReviews,
  PullAttribution,
  PullCost,
  PullCloud,
  PullDetail,
  PullFeedback,
  PullFile,
  PullHistory,
  PullHistoryNamedSession,
  PullList,
  PullMatch,
  PullMatches,
  PullReport,
  PullRow,
  PullSession,
  PullSummary,
  PullsByModel,
  ReviewPrice,
  ReviewRounds,
  ReviewRun,
  ReviewSplit,
  RoundAuthor,
} from "@sessionly/schema";
import { createHash, createHmac } from "node:crypto";
import type { OrgDb } from "./db.ts";
import { EFFORTS, belongs } from "./review-runs.ts";
import { byLogin, mergeHours, monthOf, reviewSplit, reviewValue, summarizeReviewers, type Months, type ValueOf } from "./reviews.ts";
import { reviewPrices } from "./review-prices.ts";
import { type Lines, contributedAfter, copiesAt, countLines, lineKey, unionLines } from "./contributed.ts";

export class BadReport extends Error {}

/**
 * The version of the Action whose reports this server understands. The same
 * string as `version` in `action/package.json`: a test fails when the two
 * differ. Bump both with every change to what a report contains.
 */
export const CURRENT_ACTION = "0.7.0";

/** Sessions that started longer than this before a pull request was opened are not looked at. */
const LOOK_BACK_DAYS = 90;
const OTHER_BRANCH_DAYS = 7;
export const MAX_FILES = 5000;
const MAX_FEEDBACK = 2000;
export const HASH = /^[0-9a-f]{16}$/;
/** A full commit SHA: SHA-1 or SHA-256, lowercase hex. */
export const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** What CI may say of a commit (ci.ts). */
export const CI_STATES: readonly CiState[] = ["pending", "success", "failure", "none"];
/** No more commits' CI than this in a report, names of failed checks for one commit, and characters in a name. */
export const MOST_CI = 20;
export const MOST_FAILED_CHECKS = 20;
export const CHECK_NAME_LENGTH = 100;
/** No more heads than this are kept for a pull request: the oldest go. */
export const MOST_HEADS = 100;
/** The largest count of checks kept (a Postgres integer). */
export const MOST_COUNT = 2 ** 31 - 1;
/** What a commit's CI is kept as: a head's, or the merge commit's. */
export type CiChannel = "heads" | "merges";

const num = (value: unknown): number => (value == null ? 0 : Number(value));
/** A time the database gave, as the API says one; null for none. */
export const iso = (value: unknown): string | null =>
  value == null ? null : value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T;

/** Lines an agent added to one file in one session. */
export interface Claim {
  tool: string;
  model: string | null;
  /** As uploaded: relative to the repository, or to the home directory, or absolute. */
  path: string;
  hashes: string[];
  /** When the session started, for telling the latest writer of a line. */
  started: number;
  /** The session, to lead back to it from the pull request. */
  session?: SessionKey;
}

type SessionKey = Pick<PullSession, "machine_id" | "source" | "session_id">;

/** A worktree kept in a `worktrees` or `.worktrees` folder, as agents do: what follows is the path in it. */
export const IN_WORKTREE = /^(?:.*\/)?\.?worktrees\/[^/]+\/(.+)$/;

/**
 * Whether a session's file is this file of the repository. A session that
 * ran in the repository reports the same path. One that ran in a worktree
 * reports the path of the worktree's copy: inside the repository
 * (`.claude/worktrees/<name>/…`), or from the home directory or the root,
 * ending with the repository's path. (One from the root is no longer
 * stored, nor kept of a session stored before: `withinRepository`.)
 */
function samePath(claimed: string, path: string): boolean {
  if (claimed === path || IN_WORKTREE.exec(claimed)?.[1] === path) return true;
  const outside = claimed.startsWith("/") || claimed.startsWith("~/");
  return outside && claimed.endsWith(`/${path}`);
}

export type Writer = { tool: string; model: string | null; session?: SessionKey };

/**
 * A line this many sessions or more added to the same file is a common one
 * (an import, `display: flex;`): that a session added it once says little.
 */
export const COMMON_LINE = 3;

/**
 * For each added line of each file, the agent that wrote it, or null. A
 * common line is put down only to a session that also added a line of the
 * pull request that is not (whether or not that line went to it), or every
 * line of a file of it: without that, it would go to whichever older session
 * last added it, while the one that wrote it has not been uploaded.
 */
export function writers(files: FileHashes[], claims: Claim[]): (Writer | null)[][] {
  return writersOf(files, claims).lines;
}

/** `writers`, and of each file the common lines: those `COMMON_LINE` sessions or more added to it. */
function writersOf(files: FileHashes[], claims: Claim[]): { lines: (Writer | null)[][]; common: Set<string>[] } {
  // Looking only at claims on a file of the same name keeps this quick.
  // A claim that names no session is a session of its own.
  const byName = new Map<string, { claim: Claim; who: string }[]>();
  claims.forEach((claim, i) => {
    const name = claim.path.slice(claim.path.lastIndexOf("/") + 1);
    const who = claim.session ? `${claim.session.machine_id}\n${claim.session.source}\n${claim.session.session_id}` : `#${i}`;
    const list = byName.get(name);
    if (list) list.push({ claim, who });
    else byName.set(name, [{ claim, who }]);
  });
  const pools = files.map((file) => {
    const name = file.path.slice(file.path.lastIndexOf("/") + 1);
    // Per line, who added it: the session that started last comes first.
    const pool = new Map<string, { writer: Writer; who: string }[]>();
    const matching = (byName.get(name) ?? [])
      .filter(({ claim }) => samePath(claim.path, file.path))
      .sort((a, b) => b.claim.started - a.claim.started);
    for (const { claim, who } of matching) {
      for (const hash of claim.hashes) {
        const list = pool.get(hash);
        const added = { writer: { tool: claim.tool, model: claim.model, session: claim.session }, who };
        if (list) list.push(added);
        else pool.set(hash, [added]);
      }
    }
    // Only the pull request's own lines are asked about.
    const common = new Set<string>();
    for (const hash of new Set(file.hashes)) {
      const list = pool.get(hash);
      if (list && new Set(list.map((added) => added.who)).size >= COMMON_LINE) common.add(hash);
    }
    return { pool, common };
  });
  const shown = creditedWithCommon(files, pools);
  // Each line an agent added accounts for one line of the pull request, the
  // session that started last first; a common line only for a session shown.
  const lines = files.map((file, i) => {
    const { pool, common } = pools[i]!;
    return file.hashes.map((hash) => {
      const list = pool.get(hash);
      if (!list) return null;
      const at = common.has(hash) ? list.findIndex((added) => shown.has(added.who)) : 0;
      return at < 0 || at >= list.length ? null : list.splice(at, 1)[0]!.writer;
    });
  });
  return { lines, common: pools.map(({ common }) => common) };
}

/** A pull request's common lines by file, as `pull_requests.common_lines` keeps them. By file in a map: one may be called `constructor`. */
function commonLines(files: FileHashes[], common: Set<string>[]): Lines {
  const byFile = new Map<string, Set<string>>();
  files.forEach((file, i) => {
    if (common[i]!.size === 0) return;
    const set = byFile.get(file.path) ?? new Set<string>();
    for (const hash of common[i]!) set.add(hash);
    byFile.set(file.path, set);
  });
  return Object.fromEntries([...byFile].sort(([a], [b]) => a.localeCompare(b)).map(([path, hashes]) => [path, [...hashes].sort()]));
}

/**
 * The sessions a common line can go to: those that added a line of the pull
 * request that is not common, and those that added every line of one of its
 * files, common or not (a file of nothing but imports is still the work of
 * whoever wrote it), as many times as the file has each.
 */
function creditedWithCommon(
  files: FileHashes[],
  pools: { pool: Map<string, { who: string }[]>; common: Set<string> }[],
): Set<string> {
  const shown = new Set<string>();
  files.forEach((file, i) => {
    const { pool, common } = pools[i]!;
    for (const hash of file.hashes) {
      if (!common.has(hash)) for (const added of pool.get(hash) ?? []) shown.add(added.who);
    }
    if (file.hashes.length === 0 || !file.hashes.every((hash) => common.has(hash))) return;
    // A line three times takes a session that added it three times.
    const needed = new Map<string, number>();
    for (const hash of file.hashes) needed.set(hash, (needed.get(hash) ?? 0) + 1);
    const times = (who: string, hash: string) => pool.get(hash)!.filter((added) => added.who === who).length;
    const [first] = needed.keys();
    for (const who of new Set(pool.get(first!)!.map((added) => added.who))) {
      if ([...needed].every(([line, count]) => times(who, line) >= count)) shown.add(who);
    }
  });
  return shown;
}

function tally<T extends LinesBy>(rows: Map<string, T>, writer: Writer, make: () => T): T {
  const key = `${writer.tool}\n${writer.model ?? ""}`;
  let row = rows.get(key);
  if (!row) rows.set(key, (row = make()));
  return row;
}

const sorted = <T extends LinesBy>(rows: Map<string, T>): T[] =>
  [...rows.values()].sort(
    (a, b) => b.lines - a.lines || a.tool.localeCompare(b.tool) || (a.model ?? "").localeCompare(b.model ?? ""),
  );

/**
 * Which lines of a pull request agents wrote: as it was first reported
 * (`first`), as it is now (`now`), and how many of the agents' first lines
 * are still in it. `lines` are the writers of `now`, and `firstWriters`
 * those of `first`, where they were worked out already.
 */
export function attribute(
  first: FileHashes[],
  now: FileHashes[],
  claims: Claim[],
  lines: (Writer | null)[][] = writers(now, claims),
  firstWriters: (Writer | null)[][] = writers(first, claims),
): Omit<PullAttribution, "from_open" | "cloud"> {
  const count = (files: FileHashes[]) => files.reduce((sum, f) => sum + f.hashes.length, 0);

  const nowBy = new Map<string, LinesBy>();
  let agentNow = 0;
  for (const line of lines.flat()) {
    if (!line) continue;
    agentNow += 1;
    tally(nowBy, line, () => ({ tool: line.tool, model: line.model, lines: 0 })).lines += 1;
  }

  // What is left of each file's lines now, to tick the first lines off against.
  const left = new Map<string, Map<string, number>>();
  for (const file of now) {
    const counts = left.get(file.path) ?? new Map<string, number>();
    for (const hash of file.hashes) counts.set(hash, (counts.get(hash) ?? 0) + 1);
    left.set(file.path, counts);
  }
  const firstBy = new Map<string, LinesBy & { surviving: number }>();
  let agentFirst = 0;
  first.forEach((file, i) => {
    const counts = left.get(file.path);
    file.hashes.forEach((hash, j) => {
      const there = (counts?.get(hash) ?? 0) > 0;
      if (there) counts!.set(hash, counts!.get(hash)! - 1);
      const line = firstWriters[i]![j];
      if (!line) return;
      agentFirst += 1;
      const row = tally(firstBy, line, () => ({ tool: line.tool, model: line.model, lines: 0, surviving: 0 }));
      row.lines += 1;
      if (there) row.surviving += 1;
    });
  });

  return {
    first: { lines: count(first), agent_lines: agentFirst },
    now: { lines: count(now), agent_lines: agentNow, by: sorted(nowBy) },
    by: sorted(firstBy),
  };
}

/** A session as a pull request's lines name it. */
const sessionKey = (s: { machine_id: unknown; source: unknown; session_id: unknown }): string =>
  `${s.machine_id}\n${s.source}\n${s.session_id}`;

/** A session with lines in a pull request, as the pull request keeps it: which one, how many, and which. */
type Wrote = Pick<PullSession, "machine_id" | "source" | "session_id" | "lines"> & { matched: Lines };

/** And which of the lines the pull request was first reported with are its own. */
type Kept = Wrote & { opened_lines: number; opened_matched: Lines };

/**
 * How often each line of each file is in what a pull request was first
 * reported with, and in what it has now: one of a session's that is in its
 * files no more went (see `contributedAfter`).
 */
interface Copies {
  first: Map<string, number>;
  seen: Map<string, number>;
}

/** How often each line of each file is in a pull request's files. */
function copiesIn(files: FileHashes[]): Map<string, number> {
  const copies = new Map<string, number>();
  for (const file of files) for (const hash of file.hashes) copies.set(lineKey(file.path, hash), (copies.get(lineKey(file.path, hash)) ?? 0) + 1);
  return copies;
}

/**
 * A pull request's lines as they are now, file by file and session by
 * session: where its agent lines are, and which sessions they came from.
 * `lines` are its writers, the same ones `attribute` counts.
 */
export function breakdown(now: FileHashes[], lines: (Writer | null)[][]): { files: PullFile[]; sessions: Wrote[] } {
  // By file in a map: a file may be called `constructor`, which every object has already.
  const sessions = new Map<string, Omit<Wrote, "matched"> & { matched: Map<string, string[]> }>();
  const files = now.map((file, i) => {
    let agent = 0;
    lines[i]!.forEach((line, at) => {
      if (!line) return;
      agent += 1;
      const from = line.session;
      if (!from) return;
      const key = sessionKey(from);
      if (!sessions.has(key)) sessions.set(key, { ...from, lines: 0, matched: new Map() });
      const row = sessions.get(key)!;
      row.lines += 1;
      if (!row.matched.has(file.path)) row.matched.set(file.path, []);
      row.matched.get(file.path)!.push(file.hashes[at]!);
    });
    return { path: file.path, lines: file.hashes.length, agent_lines: agent };
  });
  return {
    files: files.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path)),
    sessions: [...sessions.values()]
      .map((row) => ({ ...row, matched: Object.fromEntries(row.matched) }))
      .sort((a, b) => b.lines - a.lines || a.session_id.localeCompare(b.session_id)),
  };
}

/**
 * How many lines a session's lines in each of its pull requests count as,
 * for splitting what it cost. The rows are its pull requests in the order
 * they had their lines (see `weighAgain`). A line that is in several (one stacked on another, a
 * release of what was merged before) counts in the first of them it is in,
 * and in a later one only as often as it has it more: what the first was
 * charged for a line stays there, and a later one is charged for what is
 * new in it. A pull request closed without merging takes nothing from the
 * others: its lines count as if it were one of them, and those of the
 * others as if it were not there. (Where a session is charged, `charge`,
 * such a one is put after the others, so it has only what none of them
 * has.) One whose lines were not kept (`matched` null) counts all of them.
 */
export function weigh(rows: { live: boolean; lines: number; matched: Lines | null }[]): number[] {
  const { counted, pooled } = linesOf(rows);
  return rows.map((row, i) => {
    if (!counted[i]) return row.lines;
    let weight = 0;
    for (const n of pooled(row).own[i]!.values()) weight += n;
    return weight;
  });
}

/** Each line of a row, counted: as often as each of them has it that are its own, and as often as the one that has it most. */
type Owned = { own: (Map<string, number> | null)[]; most: Map<string, number> };

/**
 * Each row's lines, counted, and how many copies of each are its own: those
 * that none of the rows before it has. Of the rows not closed for one that
 * is not, of all of them for one that is (see `weigh`).
 */
function linesOf(rows: { live: boolean; matched: Lines | null }[]) {
  const counted = rows.map((row) => {
    return row.matched ? copiesAt(row.matched) : null;
  });
  const among = (which: (row: { live: boolean }) => boolean): Owned => {
    const most = new Map<string, number>();
    const own = counted.map((counts, i) => {
      if (!counts || !which(rows[i]!)) return null;
      const mine = new Map<string, number>();
      for (const [line, n] of counts) {
        const before = most.get(line) ?? 0;
        mine.set(line, Math.max(0, n - before));
        if (n > before) most.set(line, n);
      }
      return mine;
    });
    return { own, most };
  };
  const live = among((row) => row.live);
  const every = among(() => true);
  return { counted, pooled: (row: { live: boolean }) => (row.live ? live : every) };
}

/**
 * Of what a session's lines that pull requests were opened with count as
 * (`weigh`, of `opened`), what those still there count as: there in any of
 * the pull requests it has lines in now (`now`), not only the one it was
 * opened in. So a line opened in two counts once, in the first, as long as
 * one of them keeps it, wherever it ended up; a line opened more often than
 * it is still there counts for those copies only, in proportion. Null for
 * one whose lines were not kept.
 *
 * With `among`, a line counts as it does between those instead, all alike:
 * what a session contributed to each of its pull requests, which is what its
 * cost is split by (see `charge`), `at` saying which of them each of
 * `opened` is. A line then survives for as much of it as was paid for here.
 */
export function weighKept(
  opened: { live: boolean; matched: Lines | null }[],
  now: { live: boolean; matched: Lines | null }[],
  among?: { matched: Lines | null }[],
  at?: number[],
): (number | null)[] {
  const { counted, pooled } = linesOf(opened);
  const there = linesOf(now).pooled;
  const given = among && linesOf(among.map((row) => ({ live: true, matched: row.matched })));
  const shared = given?.pooled({ live: true });
  return opened.map((row, i) => {
    const counts = counted[i];
    if (!counts) return null;
    const own = pooled(row);
    const kept = there(row).most;
    const where = at ? at[i]! : i;
    let weight = 0;
    for (const [line, n] of counts) {
      // (One whose lines were not kept is in no sharing out: its lines then count as they were opened.)
      const gave = given?.counted[where]?.get(line);
      if (shared && gave) {
        const most = shared.most.get(line)!;
        weight += (n * shared.own[where]!.get(line)! * Math.min(kept.get(line) ?? 0, most)) / (gave * most);
      } else {
        const most = own.most.get(line)!;
        weight += (own.own[i]!.get(line)! * Math.min(kept.get(line) ?? 0, most)) / most;
      }
    }
    return weight;
  });
}

/** How many of the lines `opened` has are in `now` too, a line as often as both have it. */
function keptIn(opened: Lines | null, now: Lines | null): number | null {
  if (!opened || !now) return null;
  let kept = 0;
  for (const [path, hashes] of Object.entries(opened)) {
    const left = new Map<string, number>();
    // (A file may be called `constructor`, which every object has already.)
    for (const hash of Object.hasOwn(now, path) ? now[path]! : []) left.set(hash, (left.get(hash) ?? 0) + 1);
    for (const hash of hashes) {
      const n = left.get(hash) ?? 0;
      if (n === 0) continue;
      left.set(hash, n - 1);
      kept += 1;
    }
  }
  return kept;
}

/** What a session is known to have cost, and where: all a pull request's share of it is worked out from. */
export interface Spent {
  cost_usd: number | null;
  /** Its cost by the branch checked out when it was spent, where its agent says (an upload's `cost.by_branch`). */
  by_branch: { branch?: string | null; usd?: number }[] | null;
}

/** The branch a pull request is taken to be based on when its report did not say. */
const DEFAULT_BASES = ["main", "master"];

/**
 * The way `charge` works now, kept with what each session is charged
 * (`pull_sessions.charged_as`, and what it came to, `charged_as_usd`): one
 * more each time the way changes, so that what was charged before is
 * charged again (see `UNWEIGHED`). 2: one on
 * whose own branch nothing was spent keeps its share by lines where all is
 * more than was spent, and the others are brought down.
 */
export const CHARGED_AS = 2;

/**
 * What a session is charged to each of the pull requests it contributed
 * lines to (`rows`, in the order they had their lines), split between them as
 * the lines it contributed to each at any time (`contributed`) count, a line
 * in several counting in the first of them (see `weigh`): a later one that
 * brings the same lines again, a release of what was merged before, takes
 * nothing from it. One closed without merging comes after the others: it
 * is charged for the lines that no merged or open one has.
 *
 * Having lines in a pull request is what makes a session pay for it. Of a
 * session that says no more than one branch for all of it, or none, all of
 * its cost is shared out so, whatever that branch is: it may have begun on
 * another and its lines came to this one all the same.
 *
 * Where its agent says the branch turn by turn (`by_branch`), what was spent
 * on a branch is the pull requests' whose branch it is. What was spent on
 * one that is no such pull request's and that some are based on (`main`,
 * before the branch was made: the planning, the first edits) is theirs
 * too. A branch may be one's own and the base of others: where its own had
 * its lines first (the others are stacked on it), what was spent there is
 * that one's; where one based on it had its lines first (`develop`, and
 * then a release from it of what they brought), it stays with all of those,
 * and the release is charged for what is new in it. In any of these, a line
 * that an earlier pull request had already is that one's, and what was
 * spent on it with it: what was spent on the branch of one that brings an
 * earlier one's lines again goes to the earlier one. What
 * was spent on any other branch is no pull request's. What was spent on turns that name no branch
 * is shared out between all of them by lines: no name says nothing of where
 * the work went.
 *
 * One of them on whose own branch the session spent nothing (a branch
 * renamed before it was pushed, a detached checkout, lines picked onto
 * another): the names are what is off there and not the work, since its
 * lines are there. It is charged as of a session that names no branches,
 * its share of all the session cost by lines, or what was spent on its base
 * where that is more: a cent spent on `main` does not make the names say
 * what it cost. The others are charged what their branches say. Where all
 * that comes to more than was spent, the names are what is off again: the
 * work of such a one was spent on a branch the names give to another (a
 * worktree on its own branch, its turns run from the checkout of an
 * earlier pull request's: all they name is that one's). Such ones keep
 * their share by lines, and what is left is shared by what the branches
 * say between the others, and what such a one has of its base above its
 * share. (A turn run from such a worktree names its branch, and then it is
 * charged what that says: the names cannot say how much of a pull
 * request's work they missed.) Never more than was spent. Null for a
 * session with no cost figure, or none.
 */
export function charge(
  session: Spent | null,
  rows: { head_ref: string | null; base_ref?: string | null; lines: number; contributed: Lines | null }[],
): (number | null)[] {
  const cost = session?.cost_usd;
  // (A cost that is no amount, of an upload that is off, is none: nothing is charged of it.)
  if (session == null || cost == null || !Number.isFinite(cost) || cost < 0) return rows.map(() => null);
  const named = new Map<string, number>();
  for (const spent of Array.isArray(session.by_branch) ? session.by_branch : []) {
    if (typeof spent?.branch === "string" && typeof spent.usd === "number" && Number.isFinite(spent.usd) && spent.usd > 0) {
      named.set(spent.branch, (named.get(spent.branch) ?? 0) + spent.usd);
    }
  }
  // What was spent on turns that name no branch: that says nothing of where the work went.
  let unnamed = 0;
  for (const spent of Array.isArray(session.by_branch) ? session.by_branch : []) {
    if (typeof spent?.branch !== "string" && typeof spent?.usd === "number" && Number.isFinite(spent.usd) && spent.usd > 0) unnamed += spent.usd;
  }
  const every = rows.map((_, i) => i);
  const { counted } = linesOf(rows.map((row) => ({ live: true, matched: row.contributed })));
  // Shared out between some of them by the lines they have, each line once: and a line that one
  // before them had already, among them or not, is that one's, with what was spent on it.
  const byLines = (spent: number, among: number[], charged: number[]): void => {
    const weights = rows.map(() => 0);
    const most = new Map<string, number>();
    for (const i of among) {
      if (!counted[i]) weights[i]! += rows[i]!.lines;
      else for (const [line, n] of counted[i]) if (n > (most.get(line) ?? 0)) most.set(line, n);
    }
    for (const [line, n] of most) {
      for (let copy = 1; copy <= n; copy++) weights[rows.findIndex((_, i) => (counted[i]?.get(line) ?? 0) >= copy)]! += 1;
    }
    const all = weights.reduce((sum, weight) => sum + weight, 0);
    if (all > 0) weights.forEach((weight, i) => (charged[i]! += (spent * weight) / all));
  };
  // What each would be charged of a session that names no branches.
  const shares = rows.map(() => 0);
  byLines(cost, every, shares);
  const whole = atMost(cost, shares);
  // Turns that name no branch at all say no more than a session that names none.
  if (named.size === 0) return whole;
  const basedOn = (row: (typeof rows)[number], branch: string) => (row.base_ref != null ? row.base_ref === branch : DEFAULT_BASES.includes(branch));
  const charged = rows.map(() => 0);
  for (const [branch, spent] of named) {
    const heads = every.filter((i) => rows[i]!.head_ref === branch);
    const based = every.filter((i) => rows[i]!.head_ref !== branch && basedOn(rows[i]!, branch));
    // Its own pull request's where that one had its lines first: the others are stacked on it.
    // Where one based on it had its lines first, it was spent on those, and stays with all of
    // them when their release from it comes, whichever of them that one has the lines of.
    const stacked = heads.length > 0 && (based.length === 0 || heads[0]! < based[0]!);
    byLines(spent, stacked ? heads : [...based, ...heads], charged);
  }
  byLines(unnamed, every, charged);
  // One with lines of the session's and nothing spent on its own branch: the branches do not say what it cost.
  const kept = rows.map((row, i) => (row.head_ref == null || !named.has(row.head_ref) ? whole[i]! : 0));
  kept.forEach((one, i) => (charged[i] = Math.max(charged[i]!, one)));
  // Never more than was spent, whatever the turns add up to, or with such a one beside them: such a
  // one keeps its share by lines (its work was spent under another's name), and what the branches
  // say beyond it is brought down to what is left. (Its share by lines is of the cost, so never more
  // than it, but for rounding.)
  const total = charged.reduce((sum, one) => sum + one, 0);
  if (total <= cost) return charged;
  const floor = kept.reduce((sum, one) => sum + one, 0);
  if (floor >= cost) return atMost(cost, kept);
  const left = (cost - floor) / (total - floor);
  return atMost(cost, charged.map((one, i) => kept[i]! + (one - kept[i]!) * left));
}

/** These brought down alike to no more than `cost` where they add up to more: by a hair of rounding, say. */
function atMost(cost: number, charged: number[]): number[] {
  const total = charged.reduce((sum, one) => sum + one, 0);
  if (total <= cost) return charged;
  const down = charged.map((one) => (one * cost) / total);
  // (Brought down so, they may still round a hair over: that is taken off the most.)
  const over = down.reduce((sum, one) => sum + one, 0) - cost;
  if (over > 0) {
    const most = down.indexOf(Math.max(...down));
    down[most] = Math.max(0, down[most]! - over);
  }
  return down;
}

const FEEDBACK_KINDS = ["review", "inline", "conversation"];
const REVIEW_STATES = ["approved", "changes_requested", "commented", "dismissed"];
/** `X.Y.Z`, each number at most 9 digits, or that with a pre-release suffix of at most 50 characters. */
const ACTION_VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-[0-9A-Za-z.-]{1,50})?$/;
/** Reports from this client are the Action's. Any other name is not judged. */
const ACTION_REPORTER = "sessionly-action";
/**
 * A reporter that was present but did not fit. Not `''`, which marks rows
 * stored before a report said who sent it, and not the Action: another
 * client, so it is not judged.
 */
export const UNKNOWN_REPORTER = "unknown";

/** The three numbers of an Action version, ignoring a pre-release suffix. */
function actionNumbers(text: string | null): number[] | null {
  const match = text ? ACTION_VERSION.exec(text) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * Whether `version` is older than `current`, number by number. When the
 * numbers are equal, a pre-release is older than the release. One that
 * cannot be read is.
 */
export function olderAction(version: string | null, current: string): boolean {
  const now = actionNumbers(current);
  const then = actionNumbers(version);
  if (!now) return false;
  if (!then) return true;
  for (let i = 0; i < now.length; i++) {
    if (then[i] !== now[i]) return then[i]! < now[i]!;
  }
  // A parsed version has a `-` only as its pre-release suffix.
  return Boolean(version?.includes("-")) && !current.includes("-");
}

/**
 * Whether a stored report counts as an older Action. One that named no
 * reporter does. Another client's does not, including one stored as
 * `unknown` because its reporter was present but did not fit, and neither
 * does a row marked `''` from before reports said who sent them. A
 * `sessionly-action` version this server cannot read does not either: it
 * is not known to be old.
 */
function reportIsOlder(name: string | null, version: string | null): boolean {
  if (name != null && name !== ACTION_REPORTER) return false;
  if (name === ACTION_REPORTER && actionNumbers(version) == null) return false;
  return olderAction(version, CURRENT_ACTION);
}

/** How long a current or newer Action report keeps a repository off the notice. */
const ACTION_WINDOW_DAYS = 30;

/** Who sent one report, and the Action version it named. */
interface StoredReport {
  name: string | null;
  version: string | null;
}

/** Whether a repository reports with an older Action, and the version to quote. */
interface RepoReporter {
  older: boolean;
  version: string | null;
}

/**
 * Each repository's most recent judged report, and whether the repository
 * reports with an older Action. A judged report named the Action, or named
 * no one. Another client's is skipped, and so is a row marked `''` from
 * before reports said who sent them. The repository is older when that most
 * recent report is, and none of its judged reports from the last
 * `ACTION_WINDOW_DAYS` days came from the current Action or a newer one.
 * One with no judged report is not. An exact name, not the list's partial match.
 */
async function repoReporters(db: OrgDb, repos: string[]): Promise<Map<string, RepoReporter>> {
  if (repos.length === 0) return new Map();
  const judged = `org_id = $1 AND repo = ANY($2::text[]) AND (reporter_name IS NULL OR reporter_name = $3)`;
  const [recent, window] = await Promise.all([
    db.query<{ repo: string; reporter_name: unknown; reporter_version: unknown }>(
      `SELECT DISTINCT ON (repo) repo, reporter_name, reporter_version
       FROM pull_requests
       WHERE ${judged}
       ORDER BY repo, updated_at DESC`,
      [db.orgId, repos, ACTION_REPORTER],
    ),
    db.query<{ repo: string; reporter_name: unknown; reporter_version: unknown }>(
      `SELECT DISTINCT repo, reporter_name, reporter_version
       FROM pull_requests
       WHERE ${judged} AND updated_at >= now() - make_interval(days => $4::int)`,
      [db.orgId, repos, ACTION_REPORTER, ACTION_WINDOW_DAYS],
    ),
  ]);
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const reportOf = (row: { reporter_name: unknown; reporter_version: unknown }): StoredReport => ({
    name: text(row.reporter_name),
    version: text(row.reporter_version),
  });
  const inWindow = new Map<string, StoredReport[]>();
  for (const row of window) {
    const repo = String(row.repo);
    const list = inWindow.get(repo);
    const report = reportOf(row);
    if (list) list.push(report);
    else inWindow.set(repo, [report]);
  }
  const byRepo = new Map<string, RepoReporter>();
  for (const row of recent) {
    const repo = String(row.repo);
    const report = reportOf(row);
    const currentSince = (inWindow.get(repo) ?? []).some((one) => !reportIsOlder(one.name, one.version));
    byRepo.set(repo, {
      older: reportIsOlder(report.name, report.version) && !currentSince,
      version: report.version,
    });
  }
  return byRepo;
}

/**
 * Who sent a report. No `reporter`, or `null`, is an Action from before
 * this was sent. One that is present but does not fit is kept as
 * `UNKNOWN_REPORTER`, so it is not read as that older Action. A version
 * that does not fit is left out and the name is still kept.
 */
function checkReporter(value: unknown): PullReport["reporter"] {
  if (value == null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return { name: UNKNOWN_REPORTER };
  const r = value as Record<string, unknown>;
  if (typeof r.name !== "string" || r.name.length < 1 || r.name.length > 50) return { name: UNKNOWN_REPORTER };
  if (typeof r.version === "string" && ACTION_VERSION.test(r.version)) return { name: r.name, version: r.version };
  return { name: r.name };
}

/** A link that can be followed from the dashboard: a web address, and nothing that runs. */
function webAddress(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 500) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * A report's reviews and comments, checked. Only what is named here is kept:
 * anything else sent with one, its text above all, is dropped.
 */
function checkFeedback(value: unknown, fail: (what: string) => never): PullFeedback[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_FEEDBACK) fail(`feedback must be a list of at most ${MAX_FEEDBACK} reviews and comments`);
  return (value as Record<string, unknown>[]).map((f) => {
    const bad = () => fail("each review or comment needs a kind, an author and a time");
    if (!f || typeof f !== "object" || !FEEDBACK_KINDS.includes(f.kind as string)) bad();
    if (typeof f.author !== "string" || f.author === "" || f.author.length > 100) bad();
    if (typeof f.at !== "string" || Number.isNaN(Date.parse(f.at))) bad();
    const kind = f.kind as PullFeedback["kind"];
    const one: PullFeedback = {
      kind,
      url: webAddress(f.url),
      author: f.author as string,
      bot: f.bot === true,
      at: new Date(f.at as string).toISOString(),
    };
    if (kind === "review") one.state = REVIEW_STATES.includes(f.state as string) ? (f.state as string) : null;
    if (kind === "inline") {
      one.path = typeof f.path === "string" && f.path !== "" && f.path.length <= 1000 ? f.path : null;
      one.line = Number.isInteger(f.line) && (f.line as number) > 0 ? (f.line as number) : null;
      one.reply = f.reply === true;
    }
    return one;
  });
}

/**
 * The most rounds a report may name, logins in one, and logins in all: the
 * Action's own limits (action/src/report.mjs), past which it names none.
 * Far more than a pull request has (as many names in all as reviews and
 * comments are kept), and few enough that what is stored of them stays
 * small beside the rest of the row: every one is read where reviewers are
 * summed over many pull requests.
 */
export const MAX_ROUNDS = 300;
export const MAX_ROUND_AUTHORS = 50;
export const MAX_ROUND_NAMES = 2000;

/**
 * Whose feedback each round followed, as the Action says it; nothing when
 * it does not. One that does not fit (not a list of at most 300 rounds,
 * each of 1 to 50 logins with whether it is a bot, at most 2,000 in all,
 * as many rounds as the report counted) is refused, as reviews and
 * comments that do not fit are: taken as not sent, the pull request would
 * say its Action had not said. A login named twice in a round is there
 * once, a bot if either says so.
 */
function checkRoundAuthors(value: unknown, rounds: number): RoundAuthor[][] | undefined {
  if (value === undefined) return undefined;
  const bad = (why: string) => new BadReport(`review_round_authors must be ${why}`);
  if (!Array.isArray(value) || value.length > MAX_ROUNDS) throw bad(`a list of at most ${MAX_ROUNDS} rounds`);
  if (value.length !== rounds) throw bad("as many rounds as review_rounds");
  const checked: RoundAuthor[][] = [];
  let names = 0;
  for (const round of value as unknown[]) {
    if (!Array.isArray(round) || round.length === 0 || round.length > MAX_ROUND_AUTHORS) throw bad(`rounds of 1 to ${MAX_ROUND_AUTHORS} authors`);
    if ((names += round.length) > MAX_ROUND_NAMES) throw bad(`at most ${MAX_ROUND_NAMES} authors in all`);
    const authors = new Map<string, boolean>();
    for (const a of round as Record<string, unknown>[]) {
      if (!a || typeof a !== "object" || typeof a.author !== "string" || a.author === "" || a.author.length > 100 || typeof a.bot !== "boolean") throw bad("rounds of { author, bot }, the author a login of at most 100 characters and bot true or false");
      authors.set(a.author, authors.get(a.author) === true || a.bot === true);
    }
    checked.push([...authors].sort(([a], [b]) => byLogin(a, b)).map(([author, bot]) => ({ author, bot })));
  }
  return checked;
}

/** The most reviewers and runs a report may say what followed of. */
export const MAX_OUTCOMES = 500;

/** A run's key in `run_outcomes`, as the server gives it (`runKey`). */
const RUN_KEY = /^[0-9a-f]{16}$/;

/**
 * What followed reviewers' comments or runs' findings, as the Action says
 * it: undefined when it does not. One that does not fit (not an object of
 * at most 500 entries, each named by a login of at most 100 characters or
 * a run's key, with whole numbers for `counts`) is refused.
 */
function checkOutcomes<T extends string>(value: unknown, field: string, counts: readonly T[], named: (name: string) => boolean): Record<string, Record<T, number>> | undefined {
  if (value === undefined || value === null) return undefined;
  const bad = () => new BadReport(`${field} must be an object of at most ${MAX_OUTCOMES} entries, each with ${counts.join(", ")} as whole numbers`);
  if (typeof value !== "object" || Array.isArray(value)) throw bad();
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_OUTCOMES) throw bad();
  // A login may be any name an object has already (`constructor`): no such name of its own.
  const checked: Record<string, Record<T, number>> = Object.create(null);
  for (const [name, said] of entries) {
    if (!named(name) || !said || typeof said !== "object") throw bad();
    const one = {} as Record<T, number>;
    for (const count of counts) {
      const n = (said as Record<string, unknown>)[count] ?? 0;
      if (!Number.isInteger(n) || (n as number) < 0 || (n as number) > MOST_COUNT) throw bad();
      one[count] = n as number;
    }
    checked[name] = one;
  }
  return checked;
}

/**
 * What CI said of commits, as the Action sends it, checked: each commit
 * once, the first time it is named. Undefined when nothing was sent, which
 * says nothing (an Action from before this, or `ci: false`).
 */
export function checkCi(value: unknown, fail: (what: string) => never, most = MOST_CI): CiReport[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.length > most) fail(`ci must be a list of at most ${most} commits`);
  const seen = new Set<string>();
  const out: CiReport[] = [];
  for (const item of value as Record<string, unknown>[]) {
    if (!item || typeof item !== "object" || typeof item.sha !== "string" || !COMMIT_SHA.test(item.sha)) fail("each commit in ci needs a SHA");
    if (!CI_STATES.includes(item.state as CiState)) fail(`a commit's CI state must be one of ${CI_STATES.join(", ")}`);
    const count = (key: string): number => {
      const n = item[key] ?? 0;
      return Number.isInteger(n) && (n as number) >= 0 && (n as number) <= MOST_COUNT ? (n as number) : fail(`a commit's ${key} must be a whole number of at most ${MOST_COUNT}`);
    };
    const names = item.failed_checks;
    const named =
      names != null &&
      !(Array.isArray(names) && names.length <= MOST_FAILED_CHECKS && names.every((n) => typeof n === "string" && n !== "" && n.length <= CHECK_NAME_LENGTH));
    if (named) fail(`failed_checks must be at most ${MOST_FAILED_CHECKS} names of at most ${CHECK_NAME_LENGTH} characters`);
    const counts = { failed: count("failed"), total: count("total"), cancelled: count("cancelled") };
    if (seen.has(item.sha)) continue;
    seen.add(item.sha);
    out.push({ sha: item.sha, state: item.state as CiState, ...counts, ...(Array.isArray(names) ? { failed_checks: names as string[] } : {}) });
  }
  return out;
}

/** A report as the Action sends it, checked; throws `BadReport` saying what is wrong with it. */
export function checkReport(body: unknown): PullReport {
  const r = body as Record<string, unknown>;
  const fail = (what: string): never => {
    throw new BadReport(what);
  };
  if (!r || typeof r !== "object") fail("the report is not an object");
  const text = (key: string) => (typeof r[key] === "string" && r[key] !== "" ? (r[key] as string) : fail(`${key} is required`));
  const optional = (key: string) => (typeof r[key] === "string" && r[key] !== "" ? (r[key] as string) : null);
  // Whole numbers, as kept: a Postgres integer.
  const whole = (key: string) => {
    const n = r[key] ?? 0;
    return Number.isInteger(n) && (n as number) >= 0 && (n as number) <= MOST_COUNT ? (n as number) : fail(`${key} must be a whole number of at most ${MOST_COUNT}`);
  };
  const when = (key: string, required: boolean) => {
    const value = optional(key);
    if (!value) return required ? fail(`${key} is required`) : null;
    return Number.isNaN(Date.parse(value)) ? fail(`${key} is not a time`) : new Date(value).toISOString();
  };
  if (!Number.isInteger(r.number) || (r.number as number) < 1 || (r.number as number) > MOST_COUNT) fail("number must be a pull request number");
  const state = r.state === "open" || r.state === "merged" || r.state === "closed" ? r.state : fail("state must be open, merged or closed");
  const aliases = r.aliases ?? [];
  if (!Array.isArray(aliases) || aliases.length > 20 || !aliases.every((a) => typeof a === "string" && a !== "")) {
    fail("aliases must be a list of at most 20 repository names");
  }
  const emails = r.commit_emails ?? [];
  if (!Array.isArray(emails) || emails.length > 500 || !emails.every((e) => typeof e === "string")) {
    fail("commit_emails must be a list of at most 500 addresses");
  }
  const files = Array.isArray(r.files) ? r.files : fail("files must be a list");
  if (files.length > MAX_FILES) fail(`a report can list at most ${MAX_FILES} files`);
  for (const file of files as Record<string, unknown>[]) {
    const ok =
      file && typeof file.path === "string" && file.path !== "" && Array.isArray(file.hashes) &&
      file.hashes.every((h) => typeof h === "string" && HASH.test(h));
    if (!ok) fail("each file needs a path and hashes of 16 hex digits");
  }
  const feedback = checkFeedback(r.feedback, fail);
  return {
    repo: text("repo").replace(/\/+$/, ""),
    head_repo: optional("head_repo"),
    aliases: aliases as string[],
    commit_emails: (emails as string[]).map((e) => e.trim().toLowerCase()).filter(Boolean),
    number: r.number as number,
    title: optional("title"),
    url: optional("url"),
    author: text("author"),
    state,
    draft: r.draft === true,
    head_ref: optional("head_ref"),
    base_ref: optional("base_ref"),
    // Left out by an Action before 0.5.0, and one that is not a SHA is too.
    head_sha: COMMIT_SHA.test(optional("head_sha") ?? "") ? optional("head_sha") : null,
    merge_commit_sha: state === "merged" && COMMIT_SHA.test(optional("merge_commit_sha") ?? "") ? optional("merge_commit_sha") : null,
    ci: checkCi(r.ci, fail),
    created_at: when("created_at", true)!,
    merged_at: when("merged_at", false),
    closed_at: when("closed_at", false),
    event: optional("event") ?? "unknown",
    commits: whole("commits"),
    reviews: whole("reviews"),
    changes_requested: whole("changes_requested"),
    review_comments: whole("review_comments"),
    bot_review_comments: whole("bot_review_comments"),
    review_rounds: whole("review_rounds"),
    review_round_authors: checkRoundAuthors(r.review_round_authors, whole("review_rounds")),
    files: (files as FileHashes[]).map((f) => ({ path: f.path, hashes: f.hashes })),
    files_without_diff: whole("files_without_diff"),
    feedback,
    // Never fewer than were sent, whatever the report says.
    feedback_total: feedback && Math.max(feedback.length, r.feedback_total == null ? 0 : whole("feedback_total")),
    reporter: checkReporter(r.reporter),
    review_outcomes: checkOutcomes(r.review_outcomes, "review_outcomes", ["changed", "applied", "unchanged", "unknown"] as const, (login) => login !== "" && login.length <= 100) as
      | Record<string, CommentOutcomes>
      | undefined,
    run_outcomes: checkOutcomes(r.run_outcomes, "run_outcomes", ["changed", "unchanged", "unknown"] as const, (key) => RUN_KEY.test(key)) as Record<string, FindingOutcomes> | undefined,
  };
}

/** What of a pull request says which sessions' lines may be its own. */
type Matched = Pick<PullReport, "repo" | "head_repo" | "aliases" | "commit_emails" | "head_ref" | "created_at"> & {
  /** It had committers, and none of them has a session here: nobody's lines are its own. */
  nobody?: boolean;
};

/**
 * The names a session may know the pull request's repository by: a session
 * names it by its clone's origin, which is the repository itself, a fork the
 * branch is in, or a name it used to have.
 */
const repoNames = (report: Pick<Matched, "repo" | "head_repo" | "aliases">): string[] => [
  ...new Set([report.repo, report.head_repo ?? report.repo, ...(report.aliases ?? [])]),
];

/** Which key a kept committer was made with: the beginning of a hash of it, and nothing the key can be had from. */
const keyName = (key: string): string => createHash("sha256").update(`sessionly committers\n${key}`).digest("hex").slice(0, 8);

/**
 * What is kept of an address a pull request's commits were made with: enough
 * to tell later which of the people with sessions here made them, and not
 * the address. Another organisation's hash of the same address differs.
 *
 * With a `key` (SESSIONLY_HASH_KEY), which the database does not hold, it
 * cannot be made from a guessed address by someone who has only the
 * database, and it begins with the key's name. Without one it is a plain hash.
 */
const committer = (orgId: string, email: string, key?: string): string =>
  key
    ? `${keyName(key)}.${createHmac("sha256", key).update(`${orgId}\n${email}`).digest("hex")}`
    : createHash("sha256").update(`${orgId}\n${email}`).digest("hex");

/** Whether kept committers were made with this key (or, with none, with none): others cannot be told from addresses. */
const keptWith = (kept: string[], key?: string): boolean => {
  const name = key ? keyName(key) : null;
  return kept.every((one) => (one.includes(".") ? one.split(".")[0] : null) === name);
};

/** Whose a session is: the address git was set up with where it ran, or failing that its uploader's. */
const SESSION_EMAIL = `lower(coalesce(nullif(user_email, ''), owner_email))`;

/**
 * The addresses behind a pull request's kept committers, as far as they can
 * be known: those of people with sessions in its repository, and the ones
 * cloud agents commit with. A committer with no session here stays unknown,
 * and has no lines to match either: `nobody` when that is all of them.
 */
async function committersAmong(
  db: OrgDb,
  names: string[],
  kept: string[],
  key?: string,
): Promise<{ emails: string[]; nobody: boolean }> {
  // A report that named no committers has every session in the repository looked at.
  if (kept.length === 0) return { emails: [], nobody: false };
  const params: unknown[] = [db.orgId];
  const rows = await db.query<{ email: string | null }>(
    `SELECT DISTINCT ${SESSION_EMAIL} AS email FROM sessions
     WHERE org_id = $1 AND repo IN (${names.map((name) => `$${params.push(name)}`).join(", ")})`,
    params,
  );
  const known = [...rows.map((row) => row.email), ...Object.keys(CLOUD_COMMITTERS)];
  const theirs = new Set(kept);
  const emails = known.filter((email): email is string => !!email && theirs.has(committer(db.orgId, email, key)));
  return { emails, nobody: emails.length === 0 };
}

/** The identities cloud agents commit with, and the branches they make. */
const CLOUD_COMMITTERS: Record<string, string> = {
  "noreply@anthropic.com": "claude-code",
  "cursoragent@cursor.com": "cursor",
};
const CLOUD_BRANCHES: [RegExp, string][] = [
  [/^cursor\//, "cursor"],
  // Its cloud sessions name their branch either way.
  [/^(claude\/|ccr-[0-9a-f]{8}-)/, "claude-code"],
];

/**
 * Whether a cloud agent worked on the pull request, going by who made its
 * commits and what its branch is called, and how many cloud sessions were
 * uploaded for that branch. Null if nothing points to one.
 */
async function cloudOf(db: OrgDb, report: Matched): Promise<PullCloud | null> {
  const agents = new Set<string>();
  for (const email of report.commit_emails ?? []) {
    const agent = CLOUD_COMMITTERS[email];
    if (agent) agents.add(agent);
  }
  const branch = report.head_ref ?? "";
  for (const [pattern, agent] of CLOUD_BRANCHES) {
    if (pattern.test(branch)) agents.add(agent);
  }
  let sessions = 0;
  if (branch) {
    const params: unknown[] = [db.orgId, branch];
    const names = repoNames(report).map((name) => `$${params.push(name)}`).join(", ");
    const rows = await db.query<{ source: string; n: unknown }>(
      `SELECT source, count(*) AS n FROM sessions
       WHERE org_id = $1 AND runtime = 'cloud' AND branch = $2 AND repo IN (${names}) GROUP BY source`,
      params,
    );
    for (const row of rows) {
      sessions += num(row.n);
      agents.add(String(row.source));
    }
  }
  return agents.size ? { agents: [...agents].sort(), sessions } : null;
}

type ShellCapture = NonNullable<PullAttribution["shell_capture"]>;

async function claimsFor(db: OrgDb, report: Matched, coverage?: Map<string, ShellCapture>): Promise<Claim[]> {
  const since = new Date(Date.parse(report.created_at) - LOOK_BACK_DAYS * 86_400_000).toISOString();
  const names = repoNames(report);
  // Only this organisation's sessions: another's, in the same repository and
  // by the same committer, are not this pull request's.
  const params: unknown[] = [since, db.orgId];
  const list = (values: string[]) => values.map((value) => `$${params.push(value)}`).join(", ");
  // The same line turns up in more than one person's work. Only sessions of
  // the people who committed to the pull request are taken to have written
  // it. A cloud agent commits as itself, so its session is known by where it
  // worked instead: the pull request's own branch.
  const emails = report.commit_emails ?? [];
  // A session without a git email is its uploader's. (Nothing is bound for a
  // condition that is left out: a parameter no statement uses is refused.)
  let by = "";
  if (emails.length || report.nobody) {
    const people = emails.length ? `${SESSION_EMAIL} IN (${list(emails)})` : "FALSE";
    const onBranch = report.head_ref ? ` OR (runtime = 'cloud' AND branch = $${params.push(report.head_ref)})` : "";
    by = `AND (${people}${onBranch})`;
  }
  // An agent may start on main and create the branch later. Keep that
  // work, but don't fill in gaps from weeks-old sessions on other branches.
  if (report.head_ref) {
    const branch = params.push(report.head_ref);
    const recent = params.push(new Date(Date.parse(report.created_at) - OTHER_BRANCH_DAYS * 86_400_000).toISOString());
    by += ` AND (branch IS NULL OR branch = '' OR branch = $${branch}
      OR ended_at IS NULL OR ended_at >= $${recent}::timestamptz)`;
  }
  const rows = await db.query(
    `SELECT machine_id, source, session_id, primary_model, started_at, payload->'lines' AS lines,
            payload #> '{session,counts,shell_capture}' AS capture
     FROM sessions
     WHERE org_id = $2 AND repo IN (${list(names)}) AND payload->'lines' IS NOT NULL
       AND (started_at IS NULL OR started_at >= $1::timestamptz) ${by}`,
    params,
  );
  if (coverage) {
    for (const row of rows) {
      if (row.source !== "codex" || !row.capture) continue;
      const stats = { starts: 0, missing_ends: 0, recovered: 0, ...json<Partial<ShellCapture>>(row.capture) };
      if ([stats.starts, stats.missing_ends, stats.recovered].every(Number.isSafeInteger) &&
          stats.starts > 0 && stats.recovered >= 0 && stats.recovered <= stats.missing_ends && stats.missing_ends <= stats.starts) {
        coverage.set(sessionKey({ machine_id: row.machine_id, source: row.source, session_id: row.session_id }), stats);
      }
    }
  }
  return rows.flatMap((row) =>
    (json<{ path?: string; model?: string | null; hashes?: string[] }[]>(row.lines) ?? []).map((lines) => ({
      tool: String(row.source),
      model: lines.model ?? (row.primary_model as string | null) ?? null,
      path: lines.path ?? "",
      hashes: lines.hashes ?? [],
      started: row.started_at == null ? 0 : new Date(row.started_at as string).getTime(),
      session: { machine_id: String(row.machine_id), source: String(row.source), session_id: String(row.session_id) },
    })),
  );
}

/**
 * Which lines of a pull request agents wrote, going by the sessions held
 * now: the figures, and the page's files and sessions. `first` and `now` are
 * its lines as first reported and as last.
 */
async function match(
  db: OrgDb,
  about: Matched,
  first: FileHashes[],
  now: FileHashes[],
  firstEvent: string,
): Promise<{ attribution: PullAttribution; files: PullFile[]; sessions: Kept[]; copies: Copies; common: Lines }> {
  const coverage = new Map<string, ShellCapture>();
  const claims = await claimsFor(db, about, coverage);
  // Worked out once, for the figures and for the page: the two then agree.
  const { lines, common } = writersOf(now, claims);
  const firstLines = writers(first, claims);
  const { files, sessions: wrote } = breakdown(now, lines);
  const capture = { starts: 0, missing_ends: 0, recovered: 0 };
  for (const writer of wrote) {
    const stats = coverage.get(sessionKey(writer));
    if (!stats) continue;
    capture.starts += stats.starts;
    capture.missing_ends += stats.missing_ends;
    capture.recovered += stats.recovered;
  }
  // The sessions it was opened with, beside the ones it has now: one whose lines all went in review is kept by them.
  const opened = new Map(breakdown(first, firstLines).sessions.map((s) => [sessionKey(s), s]));
  const sessions: Kept[] = wrote.map((s) => {
    const then = opened.get(sessionKey(s));
    return { ...s, opened_lines: then?.lines ?? 0, opened_matched: then?.matched ?? {} };
  });
  const there = new Set(wrote.map(sessionKey));
  for (const [key, s] of opened) {
    if (!there.has(key)) sessions.push({ machine_id: s.machine_id, source: s.source, session_id: s.session_id, lines: 0, matched: {}, opened_lines: s.lines, opened_matched: s.matched });
  }
  return {
    attribution: {
      ...attribute(first, now, claims, lines, firstLines),
      ...(capture.starts ? { shell_capture: capture } : {}),
      from_open: firstEvent === "opened",
      cloud: await cloudOf(db, about),
    },
    files,
    sessions,
    copies: { first: copiesIn(first), seen: copiesIn(now) },
    common: commonLines(now, common),
  };
}

/** How many reports of one pull request are kept. The oldest past this are dropped. */
const HISTORY_KEPT = 50;

/**
 * One request stores or matches a pull request at a time, its first too,
 * when there is no row yet to hold. The later one then sees what the earlier
 * left. The same lock a report takes, so a rematch waits for it.
 */
export async function holdPull(db: OrgDb, repo: string, number: number): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`sessionly-pull:${db.orgId}:${repo}#${number}`]);
}

/** A session's key and its lines in a pull request, as a history row stores them. */
interface ReportSession {
  machine_id: string;
  source: string;
  session_id: string;
  lines: number;
}

/** The figures a history row is compared by. The version is kept, and is not one of them. */
interface HistoryFigures {
  commits: number;
  lines: number;
  agent_lines: number;
  sessions: ReportSession[];
  reporter_version: string | null;
}

function sessionsOf(value: unknown): ReportSession[] {
  const list = json<unknown>(value);
  if (!Array.isArray(list)) return [];
  const sessions: ReportSession[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    if (typeof s.machine_id !== "string" || typeof s.source !== "string" || typeof s.session_id !== "string") continue;
    sessions.push({ machine_id: s.machine_id, source: s.source, session_id: s.session_id, lines: num(s.lines) });
  }
  return sessions;
}

const sessionSignature = (sessions: ReportSession[]): string =>
  sessions.map((s) => `${sessionKey(s)}\n${s.lines}`).sort().join("\n");

const picked = (s: ReportSession): ReportSession => ({
  machine_id: s.machine_id,
  source: s.source,
  session_id: s.session_id,
  lines: s.lines,
});

/** Whether `version` is a newer Action than `before`. One that cannot be read is not. */
function newerAction(before: string | null, version: string | null): boolean {
  if (!version || !actionNumbers(version)) return false;
  return olderAction(before, version);
}

const signed = (n: number): string => `${n > 0 ? "+" : ""}${n}`;
const sessionsWord = (n: number): string => (n === 1 ? "1 session" : `${n} sessions`);
const linesChanged = (n: number): string => (n === 1 ? "1 session's lines changed" : `${n} sessions' lines changed`);

type RawSessionChange = ReportSession & { lines_before: number };

/** A change before each named session is joined to what is known of it now. */
interface RawChange {
  lines_before: number | null;
  agent_lines_before: number | null;
  commits_before: number | null;
  sessions_added: ReportSession[];
  sessions_gone: ReportSession[];
  sessions_changed: RawSessionChange[];
  reason: string | null;
}

/** The words for a newer Action: its version, and the one it replaced when that one can be read. */
function actionReason(before: string | null, version: string): string {
  return before && actionNumbers(before) ? `Action ${version}, was ${before}` : `Action ${version}`;
}

/**
 * What changed between two reports, and the reason in words. New commits
 * first, then fewer commits, then sessions that arrived, then sessions that
 * are gone, then a newer Action, then a session whose line count changed,
 * and otherwise that it was matched again. With no earlier report there is
 * nothing to compare, and no reason.
 */
export function historyChange(now: HistoryFigures, before: HistoryFigures | null): RawChange {
  if (!before) {
    return {
      lines_before: null,
      agent_lines_before: null,
      commits_before: null,
      sessions_added: [],
      sessions_gone: [],
      sessions_changed: [],
      reason: null,
    };
  }
  const prev = new Map(before.sessions.map((s) => [sessionKey(s), s]));
  const next = new Map(now.sessions.map((s) => [sessionKey(s), s]));
  const added: ReportSession[] = [];
  const gone: ReportSession[] = [];
  const changed: RawSessionChange[] = [];
  for (const [key, s] of next) {
    const was = prev.get(key);
    if (!was) added.push(s);
    else if (was.lines !== s.lines) changed.push({ ...s, lines_before: was.lines });
  }
  for (const [key, s] of prev) {
    if (!next.has(key)) gone.push(s);
  }
  const byLines = (a: ReportSession, b: ReportSession) => b.lines - a.lines || a.session_id.localeCompare(b.session_id);
  added.sort(byLines);
  gone.sort(byLines);
  changed.sort(byLines);

  const commits = now.commits - before.commits;
  const dropped = -commits;
  const delta = signed(now.agent_lines - before.agent_lines);
  let reason = "matched again, nothing new";
  if (commits > 0) reason = commits === 1 ? "1 new commit" : `${commits} new commits`;
  else if (commits < 0) reason = dropped === 1 ? "1 commit removed" : `${dropped} commits removed`;
  else if (added.length > 0) reason = `${sessionsWord(added.length)} uploaded since: ${delta} agent lines`;
  else if (gone.length > 0) reason = `${sessionsWord(gone.length)} no longer matched: ${delta} agent lines`;
  else if (newerAction(before.reporter_version, now.reporter_version) && now.reporter_version) {
    reason = actionReason(before.reporter_version, now.reporter_version);
  } else if (changed.length > 0) reason = `${linesChanged(changed.length)}: ${delta} agent lines`;

  return {
    lines_before: before.lines,
    agent_lines_before: before.agent_lines,
    commits_before: before.commits,
    sessions_added: added,
    sessions_gone: gone,
    sessions_changed: changed,
    reason,
  };
}

/**
 * Keep the figures of a report, in the same transaction as the pull request.
 * A row is written when the lines, the agent lines, the commits or the set
 * of sessions and their line counts differ from the latest one, and when a
 * newer Action reports the same figures. That row keeps the version that
 * produced it; the one before it is left as it was, so a later change is
 * not explained by a version that already had a row. Only the latest
 * `HISTORY_KEPT` stay.
 */
async function recordReport(
  db: OrgDb,
  report: HistoryFigures & { repo: string; number: number; event: string },
): Promise<void> {
  const [latest] = await db.query<{
    id: unknown;
    event: unknown;
    commits: unknown;
    lines: unknown;
    agent_lines: unknown;
    sessions: unknown;
    reporter_version: unknown;
  }>(
    `SELECT id, event, commits, lines, agent_lines, sessions, reporter_version
     FROM pull_request_reports
     WHERE org_id = $1 AND repo = $2 AND number = $3
     ORDER BY at DESC, id DESC
     LIMIT 1`,
    [db.orgId, report.repo, report.number],
  );
  const version = latest && typeof latest.reporter_version === "string" ? latest.reporter_version : null;
  const same =
    latest != null &&
    num(latest.commits) === report.commits &&
    num(latest.lines) === report.lines &&
    num(latest.agent_lines) === report.agent_lines &&
    sessionSignature(sessionsOf(latest.sessions)) === sessionSignature(report.sessions);
  // Same figures, and not a newer Action: the row already there still says
  // which version produced it.
  if (same && !newerAction(version, report.reporter_version)) return;
  // Matched again after being matched again, and no report between: one row
  // says what it came to. A session still going is uploaded at every turn,
  // and would otherwise push the reports out of what is kept.
  // (A report since, with figures that moved nothing, wrote no row: it is not merged past.)
  // pull_requests.updated_at is the report clock: only storePull sets it, and
  // matching again (rematchPull) or anything else that updates the row must not.
  const reportedSince = async () => {
    const [pull] = await db.query<{ later: boolean }>(
      `SELECT updated_at > (SELECT at FROM pull_request_reports WHERE org_id = $1 AND id = $4) AS later
       FROM pull_requests WHERE org_id = $1 AND repo = $2 AND number = $3`,
      [db.orgId, report.repo, report.number, latest!.id],
    );
    return pull?.later === true;
  };
  if (latest?.event === "match" && report.event === "match" && !(await reportedSince())) {
    // Back to what the row before it says: then nothing moved, and it goes.
    const [before] = await db.query<{ commits: unknown; lines: unknown; agent_lines: unknown; sessions: unknown }>(
      `SELECT commits, lines, agent_lines, sessions FROM pull_request_reports
       WHERE org_id = $1 AND repo = $2 AND number = $3 AND id <> $4
       ORDER BY at DESC, id DESC LIMIT 1`,
      [db.orgId, report.repo, report.number, latest.id],
    );
    const back =
      before != null &&
      num(before.commits) === report.commits &&
      num(before.lines) === report.lines &&
      num(before.agent_lines) === report.agent_lines &&
      sessionSignature(sessionsOf(before.sessions)) === sessionSignature(report.sessions);
    if (back) {
      await db.query(`DELETE FROM pull_request_reports WHERE org_id = $1 AND id = $2`, [db.orgId, latest.id]);
      return;
    }
    await db.query(
      `UPDATE pull_request_reports SET at = clock_timestamp(), commits = $2, lines = $3, agent_lines = $4, sessions = $5::jsonb, reporter_version = $6
       WHERE org_id = $1 AND id = $7`,
      [db.orgId, report.commits, report.lines, report.agent_lines, JSON.stringify(report.sessions.map(picked)), report.reporter_version, latest.id],
    );
    return;
  }
  await db.query(
    `INSERT INTO pull_request_reports
       (org_id, repo, number, event, commits, lines, agent_lines, sessions, reporter_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
    [
      db.orgId,
      report.repo,
      report.number,
      report.event,
      report.commits,
      report.lines,
      report.agent_lines,
      JSON.stringify(report.sessions.map(picked)),
      report.reporter_version,
    ],
  );
  await db.query(
    `DELETE FROM pull_request_reports
     WHERE org_id = $1 AND repo = $2 AND number = $3
       AND id NOT IN (
         SELECT id FROM pull_request_reports
         WHERE org_id = $1 AND repo = $2 AND number = $3
         ORDER BY at DESC, id DESC
         LIMIT ${HISTORY_KEPT}
       )`,
    [db.orgId, report.repo, report.number],
  );
}

/**
 * The rule `review_split` is worked out by. One more with every change to
 * `reviewSplit` that gives another answer from the same pull request: the
 * server then goes through those it has again when it starts.
 */
const SPLIT_RULE = 1;

/** The first version of the Action that says whose feedback each round followed. */
const SAYS_ROUNDS = "0.4.0";

/**
 * A pull request whose reviewers and rounds by who asked (`review_split`)
 * are to be worked out: never yet, by another rule than this server's, or
 * from before its last report (a server from before this stored that
 * report, beside this one, while it was being replaced). By another rule,
 * later ones too: a server put back to this version after a later one ran
 * serves none of what that one worked out (`SPLIT_NOW`), and would
 * otherwise leave it so for good. Two servers of two rules, side by side
 * while one replaces the other, work out each other's until the older is
 * gone; the one that stays has the last word within the hour. (Nothing of
 * `feedback` is asked here: the server looks for these among every pull
 * request, and must not read each one's reviews and comments to find none.)
 */
export const UNSPLIT = `(review_split_rule IS DISTINCT FROM ${SPLIT_RULE} OR review_split_at IS DISTINCT FROM updated_at)`;

/** What of a pull request's row its split is worked out from (`splitFrom`). */
const SPLIT_FROM = `author, feedback, review_rounds, round_authors, reporter_name, reporter_version,
  round_authors_at IS NOT DISTINCT FROM updated_at AS rounds_current`;

/**
 * A pull request's split from its row (`SPLIT_FROM`), as it is now. What
 * the Action said of the rounds (`round_authors`) is used only if it came
 * with the last report, or `reported`: that report was stored just now. A
 * server from before this stores a report and leaves the rounds of the one
 * before beside it.
 */
function splitFrom(r: Record<string, unknown>, reported = false): ReviewSplit {
  const feedback = r.feedback == null ? null : json<PullFeedback[] | null>(r.feedback);
  const current = reported || r.rounds_current === true;
  const version = typeof r.reporter_version === "string" ? r.reporter_version : null;
  return reviewSplit({
    author: String(r.author),
    feedback: Array.isArray(feedback) ? feedback : null,
    reviewRounds: num(r.review_rounds),
    roundAuthors: current && r.round_authors != null ? json<RoundAuthor[][]>(r.round_authors) : null,
    says: r.reporter_name === ACTION_REPORTER && actionNumbers(version) != null && !olderAction(version, SAYS_ROUNDS),
  });
}

/**
 * Work out who reviewed a pull request and whose feedback its rounds
 * followed (`reviewSplit`), from what is kept of it now, and store it with
 * the rule and the report it is from. Called once the pull request and its
 * history have the report that prompted it, by whoever holds the pull
 * request (`holdPull`).
 *
 * `reported` when that report was stored just now, by `storePull`: what it
 * said of the rounds (`round_authors`) is then that report's (`splitFrom`).
 */
async function keepReviewSplit(db: OrgDb, repo: string, number: number, { reported = false }: { reported?: boolean } = {}): Promise<void> {
  const [r] = await db.query(`SELECT ${SPLIT_FROM} FROM pull_requests WHERE org_id = $1 AND repo = $2 AND number = $3`, [db.orgId, repo, number]);
  if (!r) return;
  const split = splitFrom(r, reported);
  await db.query(
    `UPDATE pull_requests SET review_split = $4::jsonb, review_split_rule = $5, review_split_at = updated_at,
            round_authors_at = CASE WHEN $6::boolean THEN updated_at ELSE round_authors_at END
     WHERE org_id = $1 AND repo = $2 AND number = $3`,
    [db.orgId, repo, number, JSON.stringify(split), SPLIT_RULE, reported],
  );
}

/**
 * A pull request's `review_split` where it is of its last report and by
 * this server's rule, and null otherwise: one left behind by a report that
 * a server from before this stored, or written by another rule in a shape
 * this one does not know, is not served as current. A pull request's own
 * page then has it worked out as it is read (`getPull`); a list says the
 * rounds are not worked out, and the reviewers' sums leave it out.
 */
const SPLIT_NOW = `CASE WHEN review_split_rule = ${SPLIT_RULE} AND review_split_at IS NOT DISTINCT FROM updated_at THEN review_split END`;

/** A pull request's place among those to go through, by repository and number. */
export type PullAt = { repo: string; number: number };

/**
 * Some of the pull requests whose `review_split` is to be worked out
 * (`UNSPLIT`): those after `after`, in order. Whoever goes through them
 * takes each in a transaction of its own (`splitReviews`) and goes on from
 * the last, so that one that fails holds up no other and is not met again
 * in the same pass.
 */
export async function unsplitPulls(db: OrgDb, after: PullAt | null = null, atOnce = 50): Promise<PullAt[]> {
  const some = await db.query<{ repo: string; number: unknown }>(
    `SELECT repo, number FROM pull_requests
     WHERE org_id = $1 AND ${UNSPLIT} AND ($2::text IS NULL OR (repo, number) > ($2::text, $3::integer))
     ORDER BY repo, number LIMIT $4`,
    [db.orgId, after?.repo ?? null, after?.number ?? null, atOnce],
  );
  return some.map((pull) => ({ repo: pull.repo, number: num(pull.number) }));
}

/**
 * Work out one pull request's `review_split` from what is already here,
 * with no report from GitHub. It is held as a report holds it: one arriving
 * meanwhile waits, and writes its own after. Asked again once it is held
 * whether it is still to be worked out: a report, or another server going
 * through the same ones, may have done it since it was listed.
 */
export async function splitReviews(db: OrgDb, repo: string, number: number): Promise<void> {
  await holdPull(db, repo, number);
  const [still] = await db.query(`SELECT 1 FROM pull_requests WHERE org_id = $1 AND repo = $2 AND number = $3 AND ${UNSPLIT}`, [db.orgId, repo, number]);
  if (still) await keepReviewSplit(db, repo, number);
}

/**
 * Store a report, replacing the last one for the pull request, and work out
 * which of its lines agents wrote. The lines of the first report are kept
 * for good: they are what review started from.
 */
export async function storePull(db: OrgDb, report: PullReport, key?: string): Promise<PullAttribution> {
  // One report of a pull request at a time, its first too, when there is no
  // row yet to hold: the later one then sees what the earlier left, the state
  // and the lines it was first reported with. Held until the history is written.
  await holdPull(db, report.repo, report.number);
  // Before the sessions are read: a session stored meanwhile then either is
  // read here, or is looked for in this pull request once this is committed
  // (`pullsAddedTo` waits for it).
  await holdPullSessions(db);
  const [existing] = await db.query<{ first_files: unknown; first_event: string; last_event: string; state: string; head_ref: string | null; base_ref: string | null; merged_at: unknown; last_files: unknown; head_sha: string | null }>(
    `SELECT first_files, first_event, last_event, state, head_ref, base_ref, merged_at, last_files, head_sha FROM pull_requests WHERE org_id = $1 AND repo = $2 AND number = $3 FOR UPDATE`,
    [db.orgId, report.repo, report.number],
  );
  const first = existing ? json<FileHashes[]>(existing.first_files) : report.files;
  // Reported again a while after it was opened, by the run that opened it: nothing happened to it, and where
  // another run reported it meanwhile (a review), what it was last reported as stays that.
  const lastEvent = report.event === "settled" && existing && existing.last_event !== "opened" ? existing.last_event : report.event;
  const { attribution, files, sessions, copies, common } = await match(db, report, first, report.files, existing?.first_event ?? report.event);
  const columns: Record<string, unknown> = {
    org_id: db.orgId,
    repo: report.repo,
    number: report.number,
    head_repo: report.head_repo,
    title: report.title,
    url: report.url,
    author: report.author,
    state: report.state,
    draft: report.draft,
    head_ref: report.head_ref,
    base_ref: report.base_ref,
    head_sha: report.head_sha ?? null,
    merge_commit_sha: report.merge_commit_sha ?? null,
    // When the commit it was merged as was first known: kept from the first report that named it.
    merge_known_at: report.state === "merged" && report.merge_commit_sha ? new Date().toISOString() : null,
    created_at: report.created_at,
    merged_at: report.merged_at,
    closed_at: report.closed_at,
    last_event: lastEvent,
    commits: report.commits,
    reviews: report.reviews,
    changes_requested: report.changes_requested,
    review_comments: report.review_comments,
    bot_review_comments: report.bot_review_comments,
    review_rounds: report.review_rounds,
    // Whose feedback each round followed. Null from an Action that did not say: never the ones from a report before.
    round_authors: report.review_round_authors ? JSON.stringify(report.review_round_authors) : null,
    files_without_diff: report.files_without_diff,
    last_files: JSON.stringify(report.files),
    attribution: JSON.stringify(attribution),
    detail: JSON.stringify({ files }),
    // Which of its lines a later commit that removes only them does not count by (outcomes.ts).
    common_lines: JSON.stringify(common),
    // Kept to match its lines again later, when more sessions are held.
    committers: JSON.stringify((report.commit_emails ?? []).map((email) => committer(db.orgId, email, key))),
    aliases: JSON.stringify(report.aliases ?? []),
    // An Action from before these were sent says nothing of them: what is here stays.
    feedback: report.feedback ? JSON.stringify(report.feedback) : null,
    feedback_total: report.feedback ? (report.feedback_total ?? report.feedback.length) : null,
    // Who sent this report. Null, never '', when it named no one: '' is only
    // the mark on rows stored before a report said who sent it, and those are
    // not judged. The version is the Action's, and only then. A missing name
    // still counts as an older Action, so it replaces a version that was stored.
    reporter_name: report.reporter?.name || null,
    reporter_version: report.reporter?.name === ACTION_REPORTER ? (report.reporter.version ?? null) : null,
    // What followed its reviews, as this report says; what it leaves out is kept from those before (`set` below).
    review_outcomes: report.review_outcomes ? JSON.stringify(report.review_outcomes) : null,
    run_outcomes: report.run_outcomes ? JSON.stringify(report.run_outcomes) : null,
    // only used when the row is new
    first_event: report.event,
    first_files: JSON.stringify(first),
  };
  const names = Object.keys(columns);
  const casts: Record<string, string> = {
    last_files: "::jsonb",
    first_files: "::jsonb",
    attribution: "::jsonb",
    detail: "::jsonb",
    common_lines: "::jsonb",
    feedback: "::jsonb",
    round_authors: "::jsonb",
    review_outcomes: "::jsonb",
    run_outcomes: "::jsonb",
    committers: "::jsonb",
    aliases: "::jsonb",
  };
  const kept = ["org_id", "repo", "number", "first_event", "first_files"];
  // Reviews and comments, and how many there are, stay as they are when a report has none.
  const set = (name: string) =>
    // What followed review, by reviewer and by run: each one a report says replaces what was there, and the
    // others stay, as a report leaves out what it could not work out (GitHub would not compare commits then).
    name === "review_outcomes" || name === "run_outcomes"
      ? `CASE WHEN EXCLUDED.${name} IS NULL THEN pull_requests.${name} ELSE coalesce(pull_requests.${name}, '{}'::jsonb) || EXCLUDED.${name} END`
      : name === "feedback" || name === "feedback_total"
      ? `CASE WHEN EXCLUDED.feedback IS NULL THEN pull_requests.${name} ELSE EXCLUDED.${name} END`
      : // An Action before 0.5.0 names neither: what a later one said stays. A merged one stays merged as it was.
        name === "head_sha"
        ? `coalesce(EXCLUDED.head_sha, pull_requests.head_sha)`
        : name === "merge_commit_sha"
          ? `CASE WHEN EXCLUDED.state = 'merged' THEN coalesce(EXCLUDED.merge_commit_sha, pull_requests.merge_commit_sha) END`
          : name === "merge_known_at"
            ? `CASE WHEN EXCLUDED.state = 'merged' THEN coalesce(pull_requests.merge_known_at, EXCLUDED.merge_known_at) END`
            : `EXCLUDED.${name}`;
  await db.query(
    `INSERT INTO pull_requests (${names.join(", ")})
     VALUES (${names.map((name, i) => `$${i + 1}${casts[name] ?? ""}`).join(", ")})
     ON CONFLICT (org_id, repo, number) DO UPDATE SET
       ${names
         .filter((name) => !kept.includes(name))
         .map((name) => `${name} = ${set(name)}`)
         .join(", ")},
       updated_at = clock_timestamp(), matched_at = clock_timestamp(), -- the report clock: see recordReport
       -- when what a comment says became other than it was, as matching again keeps it (rematchPull): by when
       -- this statement began, which is never after the report clock beside it, so that a comment written
       -- from this report is not behind as it is written
       attribution_at = CASE WHEN pull_requests.attribution IS DISTINCT FROM EXCLUDED.attribution
                               OR pull_requests.files_without_diff IS DISTINCT FROM EXCLUDED.files_without_diff
                             THEN statement_timestamp() ELSE pull_requests.attribution_at END`,
    Object.values(columns),
  );
  // Closing without merging, or opening again, changes what its lines take from other pull requests.
  const turned = existing != null && (existing.state === "closed") !== (report.state === "closed");
  // Its branch, or the one it is based on, is another (one stacked on a pull request that was merged
  // is based on what that one was): what its sessions spent on which branch is its own is another too.
  const moved = existing != null && ((existing.head_ref ?? null) !== (report.head_ref ?? null) || (existing.base_ref ?? null) !== (report.base_ref ?? null));
  // Merged where it was open, or the other way, or merged at another time than was known: it had
  // its lines before those that are open still, and after those merged before it (see
  // `weighAgain`), so which of them a line in several is in may be another.
  const at = (when: unknown) => (when == null ? null : new Date(when as string).getTime());
  const ended = existing != null && (existing.state !== report.state || at(existing.merged_at) !== at(report.merged_at));
  await keepSessions(db, report.repo, report.number, sessions, turned || moved || ended, copies);
  await recordReport(db, {
    repo: report.repo,
    number: report.number,
    event: lastEvent,
    commits: report.commits,
    lines: attribution.now.lines,
    agent_lines: attribution.now.agent_lines,
    sessions: sessions.filter((s) => s.lines > 0).map(picked),
    reporter_version: typeof columns.reporter_version === "string" ? columns.reporter_version : null,
  });
  await keepReviewSplit(db, report.repo, report.number, { reported: true });
  // The head it is at, when no report named it before, and what CI said of its commits.
  await keepHead(db, report, existing ?? null);
  if (report.ci) await applyCi(db, report.repo, report.number, report.ci);
  return attribution;
}

/**
 * A head a report names that no report named before is kept, with the
 * lines new at it: those of the report's files that the head reported
 * before did not have, by file, a line as often as it is there beyond how
 * often it was. The first head known has all of them (a report from an
 * Action that named no head counts as none before). No more heads than
 * `MOST_HEADS` a pull request: the oldest go. Where a session's lines
 * arrived is read from these (ci.ts).
 */
async function keepHead(
  db: OrgDb,
  report: Pick<PullReport, "repo" | "number" | "head_sha" | "files">,
  before: { last_files: unknown; head_sha: string | null } | null,
): Promise<void> {
  if (!report.head_sha) return;
  const [known] = await db.query(`SELECT 1 FROM pull_heads WHERE org_id = $1 AND repo = $2 AND number = $3 AND sha = $4`, [
    db.orgId, report.repo, report.number, report.head_sha,
  ]);
  if (known) return;
  const had = copiesAt(linesOfFiles(before?.head_sha ? json<FileHashes[]>(before.last_files) : []));
  // (A map: a file may be called `constructor`, which every object has already, or `__proto__`.)
  const fresh = new Map<string, string[]>();
  for (const file of report.files) {
    const left = new Map<string, number>();
    for (const hash of file.hashes) left.set(hash, (left.get(hash) ?? 0) + 1);
    const hashes = fresh.get(file.path) ?? [];
    for (const [hash, n] of left) for (let i = had.get(lineKey(file.path, hash)) ?? 0; i < n; i += 1) hashes.push(hash);
    if (hashes.length > 0) fresh.set(file.path, hashes);
  }
  await db.query(
    `INSERT INTO pull_heads (org_id, repo, number, sha, hashes) VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT (org_id, repo, number, sha) DO NOTHING`,
    [db.orgId, report.repo, report.number, report.head_sha, JSON.stringify(Object.fromEntries(fresh))],
  );
  await db.query(
    `DELETE FROM pull_heads WHERE org_id = $1 AND repo = $2 AND number = $3 AND sha IN (
       SELECT sha FROM pull_heads WHERE org_id = $1 AND repo = $2 AND number = $3 ORDER BY first_reported_at DESC, sha OFFSET ${MOST_HEADS})`,
    [db.orgId, report.repo, report.number],
  );
}

/** A report's files as lines by file. */
function linesOfFiles(files: FileHashes[]): Lines {
  const lines = new Map<string, string[]>();
  for (const file of files ?? []) lines.set(file.path, [...(lines.get(file.path) ?? []), ...(file.hashes ?? [])]);
  return Object.fromEntries(lines);
}

/**
 * Keep what CI said of commits of a pull request, where the commit is one
 * of its heads or the one it was merged as (or only the one `channel`
 * names: a commit that is both is read for each apart); a commit that is
 * neither is passed over. A state that came out one way or the other is not put back
 * to pending, nor to none (a run that read an earlier attempt, or found
 * nothing), but is put right by a later read that came out the other way
 * (a re-run, or a read that left out what it should not have). The names of
 * failed checks are kept only with a failure. How many heads, and whether
 * the merge commit, were changed.
 */
export async function applyCi(db: OrgDb, repo: string, number: number, ci: CiReport[], channel: CiChannel | null = null): Promise<{ heads: number; merges: number }> {
  let heads = 0;
  let merges = 0;
  for (const c of ci) {
    const names = c.state === "failure" && c.failed_checks && c.failed_checks.length > 0 ? c.failed_checks : null;
    const changed = channel === "merges" ? [] : await db.query(
      `UPDATE pull_heads SET ci_state = $5, ci_failed = $6, ci_total = $7, ci_cancelled = $8, ci_checked_at = clock_timestamp(), failed_checks = $9::jsonb
       WHERE org_id = $1 AND repo = $2 AND number = $3 AND sha = $4 AND NOT ($5 IN ('pending', 'none') AND ci_state IN ('success', 'failure'))
       RETURNING sha`,
      [db.orgId, repo, number, c.sha, c.state, c.failed, c.total, c.cancelled, names ? JSON.stringify(names) : null],
    );
    heads += changed.length;
    const kept = { state: c.state, failed: c.failed, total: c.total, cancelled: c.cancelled, checked_at: new Date().toISOString(), ...(names ? { failed_checks: names } : {}) };
    const merged = channel === "heads" ? [] : await db.query(
      `UPDATE pull_requests SET merge_ci = $5::jsonb
       WHERE org_id = $1 AND repo = $2 AND number = $3 AND state = 'merged' AND merge_commit_sha = $4
         AND (merge_ci IS NULL OR NOT ($6 IN ('pending', 'none') AND merge_ci->>'state' IN ('success', 'failure')))
       RETURNING number`,
      [db.orgId, repo, number, c.sha, JSON.stringify(kept), c.state],
    );
    merges += merged.length;
  }
  return { heads, merges };
}

/**
 * Held until the transaction ends by whoever writes which lines of which
 * sessions a pull request has, one at a time in an organisation: two reports
 * that share a session would each miss the other's lines, and a report and
 * the deleting of a session would each miss the other. A report holds it from
 * before it reads the sessions, so reports in an organisation are matched one
 * at a time, and looking for what an upload adds lines to (`pullsAddedTo`)
 * waits for them.
 */
export async function holdPullSessions(db: OrgDb): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`sessionly-pull-sessions:${db.orgId}`]);
}

/**
 * The sessions with lines in a pull request, in place of the ones before,
 * and beside them those that had lines in it once: what a session
 * contributed to a pull request (`contributed`) only grows, so that what it
 * is charged there does not shrink when review takes its lines out. What
 * each contributed after this match, and which of it went from the files
 * (`gone`), is `contributedAfter`'s to say, from what was kept of them.
 *
 * What their lines count as, and what each session is charged, is worked
 * out again in every pull request those sessions, and the ones before, have
 * lines in: a line now in two is shared.
 */
async function keepSessions(db: OrgDb, repo: string, number: number, sessions: Kept[], turned: boolean, copies: Copies): Promise<void> {
  // Most reports change none of this (a review, a comment, a push of other
  // lines): then nothing is written. (A report holds the lock below from
  // before it reads the sessions, `storePull`; matching again takes it here.)
  // The pull request's own row is held by whoever got here, so these are not
  // changing under it.
  const had = await db.query(
    `SELECT s.machine_id, s.source, s.session_id, s.lines, s.opened_lines, s.matched, s.opened_matched, s.contributed, s.gone, s.gone_opened,
            (${UNWEIGHED}) AS unweighed
     FROM pull_sessions s JOIN pull_requests r USING (org_id, repo, number)
     WHERE s.org_id = $1 AND s.repo = $2 AND s.number = $3`,
    [db.orgId, repo, number],
  );
  const kept = (value: unknown) => (value == null ? null : json<Lines>(value));
  const before = new Map(had.map((row) => [sessionKey(row as never), row]));
  const matched = new Map(sessions.map((s) => [sessionKey(s), s]));
  const after = contributedAfter(
    [...before].map(([key, row]) => ({ key, matched: kept(row.matched), opened_matched: kept(row.opened_matched), contributed: kept(row.contributed), gone: kept(row.gone), gone_opened: kept(row.gone_opened) })),
    [...matched].map(([key, s]) => ({ key, matched: s.matched, opened_matched: s.opened_matched })),
    copies.first,
    copies.seen,
  );
  // (One of before that this match gives no lines stays for those of its own that went.)
  const next = new Map<string, Kept & { contributed: Lines; gone: Lines; gone_opened: Lines }>(
    after.map(({ key, contributed, gone, gone_opened }) => {
      const row = before.get(key)!;
      const s = matched.get(key) ?? {
        machine_id: String(row.machine_id),
        source: String(row.source),
        session_id: String(row.session_id),
        lines: 0,
        matched: {},
        opened_lines: 0,
        opened_matched: {},
      };
      return [key, { ...s, contributed, gone, gone_opened }];
    }),
  );
  const files = (lines: Lines | null) => lines && Object.keys(lines).sort().map((path) => [path, [...lines[path]!].sort()]);
  const said = (s: { lines: unknown; opened_lines: unknown; matched: unknown; opened_matched: unknown; contributed: unknown; gone: unknown; gone_opened: unknown }) =>
    JSON.stringify([
      s.lines == null ? null : num(s.lines),
      s.opened_lines == null ? null : num(s.opened_lines),
      files(kept(s.matched)),
      files(kept(s.opened_matched)),
      files(kept(s.contributed)),
      // (None kept, of one from before they were: none.)
      files(kept(s.gone) ?? {}),
      files(kept(s.gone_opened) ?? {}),
    ]);
  const was = new Map(had.map((row) => [sessionKey(row as never), said(row as never)]));
  // (One kept before what its opening lines still there count as was, or what it contributed, is weighed again.)
  const unweighed = had.some((row) => row.unweighed === true);
  if (!turned && !unweighed && was.size === next.size && [...next].every(([key, s]) => was.get(key) === said(s))) return;
  await holdPullSessions(db);
  const removed = await db.query(
    `DELETE FROM pull_sessions WHERE org_id = $1 AND repo = $2 AND number = $3 RETURNING machine_id, source, session_id`,
    [db.orgId, repo, number],
  );
  if (next.size > 0) {
    // Which lines are kept only of a session that is still here: one deleted
    // since its lines were matched, a moment ago, takes them with it.
    await db.query(
      `INSERT INTO pull_sessions
         (org_id, repo, number, machine_id, source, session_id, lines, weight, matched, opened_lines, opened_weight, opened_matched,
          contributed, gone, gone_opened, contributed_lines)
       SELECT $1, $2, $3, s.machine_id, s.source, s.session_id, s.lines, s.lines, CASE WHEN here.is THEN s.matched END,
              s.opened_lines, s.opened_lines, CASE WHEN here.is THEN s.opened_matched END,
              CASE WHEN here.is THEN s.contributed END, CASE WHEN here.is THEN s.gone END,
              CASE WHEN here.is THEN s.gone_opened END, s.contributed_lines
       FROM jsonb_to_recordset($4::jsonb)
         AS s(machine_id text, source text, session_id text, lines integer, matched jsonb, opened_lines integer, opened_matched jsonb,
              contributed jsonb, gone jsonb, gone_opened jsonb, contributed_lines integer),
       LATERAL (SELECT EXISTS (SELECT 1 FROM sessions x WHERE x.org_id = $1 AND x.machine_id = s.machine_id
                               AND x.source = s.source AND x.session_id = s.session_id) AS is) here`,
      [db.orgId, repo, number, JSON.stringify([...next.values()].map((s) => ({ ...s, contributed_lines: countLines(s.contributed) })))],
    );
  }
  // A file none of its sessions had lines in was not asked for when its later commits were read
  // (outcomes.ts): one that has some now is read again from the merge, no further than its 30 days.
  // Not one merged before those of the organisation are read, nor one merged into a branch that is gone,
  // which would then not be asked for again. The commits kept of it go too: one kept already is kept
  // again with what it did in the new file.
  const inFiles = new Set(had.flatMap((row) => Object.keys(kept(row.matched) ?? {})));
  if ([...next.values()].some((s) => Object.keys(s.matched ?? {}).some((path) => !inFiles.has(path)))) {
    const reset = await db.query(
      `UPDATE pull_requests SET outcomes_scanned_until = NULL, outcomes_held = NULL, outcomes_tips = NULL
       WHERE org_id = $1 AND repo = $2 AND number = $3 AND outcomes_scanned_until IS NOT NULL AND outcomes_gone_at IS NULL
         AND merged_at >= (SELECT outcomes_since FROM orgs WHERE id = $1)
       RETURNING number`,
      [db.orgId, repo, number],
    );
    if (reset.length > 0) {
      await db.query(`DELETE FROM pull_outcome_commits WHERE org_id = $1 AND repo = $2 AND number = $3`, [db.orgId, repo, number]);
    }
  }
  const touched = new Map([...removed, ...next.values()].map((s) => [sessionKey(s as never), { machine_id: s.machine_id, source: s.source, session_id: s.session_id }]));
  await weighAgain(db, [...touched.values()]);
}

/**
 * What these sessions' lines count as in every pull request they have lines
 * in, worked out again from what is kept of them (see `weigh` and
 * `weighKept`), and what each session is charged in each (see `charge`),
 * from what it cost as it is held now. The caller holds `holdPullSessions`,
 * or its shared kind for one session of its own.
 */
async function weighAgain(db: OrgDb, touched: { machine_id: unknown; source: unknown; session_id: unknown }[]): Promise<void> {
  if (touched.length === 0) return;
  const rows = await db.query(
    `SELECT o.repo, o.number, o.machine_id, o.source, o.session_id, o.lines, o.weight, o.matched,
            o.opened_lines, o.opened_weight, o.opened_matched, o.opened_kept, o.opened_here, o.contributed, o.contributed_lines,
            o.charged_usd, o.charged_as, o.charged_as_usd, ${chargedNow("o")} AS charged_now, r.state <> 'closed' AS live, r.first_event = 'opened' AS from_open, r.head_ref, r.base_ref
     FROM jsonb_to_recordset($2::jsonb) AS k(machine_id text, source text, session_id text)
     JOIN pull_sessions o ON o.org_id = $1 AND o.machine_id = k.machine_id AND o.source = k.source AND o.session_id = k.session_id
     JOIN pull_requests r ON r.org_id = o.org_id AND r.repo = o.repo AND r.number = o.number
     ORDER BY CASE r.state WHEN 'merged' THEN 0 WHEN 'closed' THEN 2 ELSE 1 END, r.merged_at NULLS LAST,
              coalesce(r.created_at, r.first_seen_at), o.repo, o.number`,
    [db.orgId, JSON.stringify(touched)],
  );
  if (rows.length === 0) return;
  // What each cost, once for a session however many pull requests it is in: its payload is opened for the turns' branches.
  const held = await db.query(
    `SELECT x.machine_id, x.source, x.session_id, x.cost_usd, x.payload #> '{session,cost,by_branch}' AS by_branch
     FROM jsonb_to_recordset($2::jsonb) AS k(machine_id text, source text, session_id text)
     JOIN sessions x ON x.org_id = $1 AND x.machine_id = k.machine_id AND x.source = k.source AND x.session_id = k.session_id`,
    [db.orgId, JSON.stringify(touched)],
  );
  const spent = new Map<string, Spent>(
    held.map((row) => [
      sessionKey(row as never),
      {
        cost_usd: row.cost_usd == null ? null : Number(row.cost_usd),
        by_branch: row.by_branch == null ? null : json<Spent["by_branch"]>(row.by_branch),
      },
    ]),
  );
  const bySession = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = sessionKey(row as never);
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key)!.push(row);
  }
  const lines = (kept: unknown) => (kept == null ? null : json<Lines>(kept));
  const same = (stored: unknown, now: number) => stored != null && Math.abs(num(stored) - now) < 1e-9;
  const changed: Record<string, unknown>[] = [];
  // (Each session's pull requests in the order they had their lines, as near as is known: the
  // merged ones as they were merged, then the open ones as they were opened. A line gets into
  // another by the one it is in being merged there, a stack merged from the top or a release, so
  // the one merged first had it first. Those closed without merging come last: one done again as
  // another is not what shipped, and keeps only the lines that no other has. A line in several is
  // the first one's.)
  for (const [key, its] of bySession) {
    const weights = weigh(its.map((row) => ({ live: row.live === true, lines: num(row.lines), matched: lines(row.matched) })));
    // The lines each was first reported with count likewise: ones that moved from
    // one pull request to another were opened in both, and paid for once, in the first.
    // Only between those seen from the start: of another, what it was first
    // reported with says nothing, and it takes nothing from them.
    const fromOpen = its.filter((row) => row.from_open === true);
    const openedWith = fromOpen.map((row) => ({ live: row.live === true, lines: num(row.opened_lines), matched: lines(row.opened_matched) }));
    const opened = new Map(weigh(openedWith).map((weight, i) => [fromOpen[i]!, weight]));
    // What it contributed to each, at any time: of one kept before that was, what it has now and was opened with,
    // and of one whose lines were not kept, as many as were counted.
    const gave = its.map((row) => {
      const contributed = lines(row.contributed) ?? unionLines(lines(row.matched), lines(row.opened_matched));
      const counted = contributed ? countLines(contributed) : Math.max(num(row.lines), num(row.opened_lines));
      return { contributed, lines: row.contributed_lines == null ? counted : num(row.contributed_lines) };
    });
    // And of those, what the ones still there, in any of them, count as: a line counted as
    // the session's cost is, between all it contributed to, so that what a line that survived
    // cost divides what was paid for it here.
    const keptWith = weighKept(
      openedWith,
      fromOpen.map((row) => ({ live: row.live === true, matched: lines(row.matched) })),
      gave.map((one) => ({ matched: one.contributed })),
      fromOpen.map((row) => its.indexOf(row)),
    );
    const kept = new Map(keptWith.map((weight, i) => [fromOpen[i]!, weight]));
    const charged = charge(
      spent.get(key) ?? null,
      its.map((row, i) => ({ head_ref: (row.head_ref as string) ?? null, base_ref: (row.base_ref as string) ?? null, lines: gave[i]!.lines, contributed: gave[i]!.contributed })),
    );
    const unchanged = (stored: unknown, now: number | null) => (now == null ? stored == null : same(stored, now));
    its.forEach((row, i) => {
      // From before the lines it was opened with were counted: nothing to say of them.
      const then = row.opened_lines == null ? null : (opened.get(row) ?? num(row.opened_lines));
      const still = then == null ? null : (kept.get(row) ?? null);
      const here = still == null ? null : keptIn(lines(row.opened_matched), lines(row.matched));
      if (
        same(row.weight, weights[i]!) &&
        unchanged(row.opened_weight, then) &&
        unchanged(row.opened_kept, still) &&
        unchanged(row.opened_here, here) &&
        row.contributed_lines != null &&
        unchanged(row.charged_usd, charged[i]!) &&
        row.charged_now === true
      )
        return;
      changed.push({
        repo: row.repo,
        number: row.number,
        machine_id: row.machine_id,
        source: row.source,
        session_id: row.session_id,
        weight: weights[i],
        opened_weight: then,
        opened_kept: still,
        opened_here: here,
        // Kept as it is where it was kept already: only one from before is given what it had.
        contributed: row.contributed_lines == null && row.contributed == null ? gave[i]!.contributed : null,
        contributed_lines: gave[i]!.lines,
        charged_usd: charged[i]!,
        // Of one charged by a later way, the way and what it came to are left as they were: the later
        // server finds what this one charged differs, and charges it again.
        ...(num(row.charged_as) > CHARGED_AS
          ? { charged_as: num(row.charged_as), charged_as_usd: row.charged_as_usd == null ? null : num(row.charged_as_usd) }
          : { charged_as: CHARGED_AS, charged_as_usd: charged[i]! }),
      });
    });
  }
  if (changed.length === 0) return;
  await db.query(
    `UPDATE pull_sessions o SET weight = c.weight, opened_weight = c.opened_weight, opened_kept = c.opened_kept,
            opened_here = c.opened_here, contributed = coalesce(c.contributed, o.contributed),
            contributed_lines = c.contributed_lines, charged_usd = c.charged_usd,
            charged_as = c.charged_as, charged_as_usd = c.charged_as_usd
     FROM jsonb_to_recordset($2::jsonb)
       AS c(repo text, number integer, machine_id text, source text, session_id text, weight double precision,
            opened_weight double precision, opened_kept double precision, opened_here integer, contributed jsonb,
            contributed_lines integer, charged_usd double precision, charged_as integer, charged_as_usd double precision)
     WHERE o.org_id = $1 AND o.repo = c.repo AND o.number = c.number AND o.machine_id = c.machine_id
       AND o.source = c.source AND o.session_id = c.session_id`,
    [db.orgId, JSON.stringify(changed)],
  );
}

/** What these sessions are charged in each of their pull requests, worked out again. The caller holds `holdPullSessions`. */
export async function chargeAgain(db: OrgDb, sessions: SessionKey[]): Promise<void> {
  await weighAgain(db, sessions);
}

/**
 * What one session is charged in each of its pull requests, worked out
 * again: it was stored with another cost, or other branches. After any
 * report that is storing its lines now, and not before another upload:
 * uploads do not wait for each other.
 */
export async function chargeSession(db: OrgDb, key: SessionKey): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`sessionly-pull-sessions:${db.orgId}`]);
  // Two uploads of the one session, one after the other: the later one's cost is the one left.
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`sessionly-charge:${db.orgId}:${sessionKey(key)}`]);
  await weighAgain(db, [key]);
}

/**
 * A session of a pull request (`pull_sessions` as `t`) charged as `charge`
 * works now, and not charged again since by a server from before: that
 * leaves what this one came to (`charged_as_usd`) as it was. Or charged by
 * a later way: that is the later server's to go through again, and this
 * one, a server from before to it, leaves it as it is.
 */
const chargedNow = (t: string) =>
  `coalesce(${t}.charged_as > ${CHARGED_AS} OR (${t}.charged_as = ${CHARGED_AS} AND ${t}.charged_as_usd IS NOT DISTINCT FROM ${t}.charged_usd), false)`;

/** A session of a pull request (`pull_sessions s`) to be charged again: not charged as `chargedNow` says. */
export const UNCHARGED = `NOT ${chargedNow("s")}`;

/**
 * A session of a pull request (`pull_sessions s`, of `pull_requests r`) kept
 * before something `weighAgain` works out was: what its opening lines still
 * there count as, or what it contributed and is charged, or charged as
 * `UNCHARGED` says.
 */
export const UNWEIGHED = `(r.first_event = 'opened' AND s.opened_matched IS NOT NULL AND s.opened_kept IS NULL) OR s.contributed_lines IS NULL
  OR ${UNCHARGED}`;

/** A session, as `weighKeptSome` goes through them in order. */
export type SessionAt = { machine_id: string; source: string; session_id: string };

/**
 * Some of the sessions of pull requests that were kept before what their
 * opening lines still there count as was (`opened_kept`), or before what
 * they contributed and are charged was (`contributed_lines`), or charged
 * another way than now (`charged_as`), weighed and charged again: those
 * after `after`, in order, one transaction a time, so that the
 * organisation's reports wait for no more than one. The last one
 * taken, for the next call to go on from, or null when none is left. One
 * that weighing leaves as it was is not met again. Those `which` says
 * are of these, `UNWEIGHED` unless said.
 */
export async function weighKeptSome(db: OrgDb, after: SessionAt | null = null, atOnce = 50, which = UNWEIGHED): Promise<SessionAt | null> {
  const some = await db.query<SessionAt>(
    `SELECT DISTINCT s.machine_id, s.source, s.session_id FROM pull_sessions s JOIN pull_requests r USING (org_id, repo, number)
     WHERE s.org_id = $1 AND (${which})
       AND ($2::jsonb IS NULL OR (s.machine_id, s.source, s.session_id) >
             ($2::jsonb->>'machine_id', $2::jsonb->>'source', $2::jsonb->>'session_id'))
     ORDER BY s.machine_id, s.source, s.session_id LIMIT $3`,
    [db.orgId, after ? JSON.stringify(after) : null, atOnce],
  );
  if (some.length === 0) return null;
  await holdPullSessions(db);
  await weighAgain(db, some);
  return some[some.length - 1]!;
}

/**
 * Match a pull request's lines again, as last reported, against the sessions
 * held now: one uploaded after the last report then counts. Nothing else
 * about the pull request changes. Null if there is none under that number;
 * `needs_report` for one last reported before what it is matched by was
 * kept, or kept with another key, which only a new report from the Action
 * brings. Matched because a session was uploaded (`uploaded`), one kept with
 * another key is left as it is: a server started with the wrong key must not
 * undo what every upload meanwhile comes near.
 */
export async function rematchPull(
  db: OrgDb,
  repo: string,
  number: number,
  key?: string,
  { uploaded = false }: { uploaded?: boolean } = {},
): Promise<PullMatch | "needs_report" | null> {
  await holdPull(db, repo, number);
  // The row is held until this is stored, so that a report arriving meanwhile
  // waits, and its files are not left beside figures made from the ones before.
  const [r] = await db.query(
    `SELECT head_repo, head_ref, created_at, first_event, first_files, last_files, committers, aliases,
            commits, reporter_version, (${UNSPLIT}) AS unsplit
     FROM pull_requests WHERE org_id = $1 AND repo = $2 AND number = $3 FOR UPDATE`,
    [db.orgId, repo, number],
  );
  if (!r) return null;
  if (r.committers == null) return "needs_report";
  const kept = json<string[]>(r.committers);
  if (!keptWith(kept, key)) {
    if (uploaded) return "needs_report";
    // The key is another now: these say nothing any more, and the page should say so.
    await db.query(`UPDATE pull_requests SET committers = NULL WHERE org_id = $1 AND repo = $2 AND number = $3`, [db.orgId, repo, number]);
    return "needs_report";
  }
  const names = { repo, head_repo: (r.head_repo as string) ?? null, aliases: json<string[]>(r.aliases) ?? [] };
  const { emails, nobody } = await committersAmong(db, repoNames(names), kept, key);
  const about: Matched = {
    ...names,
    head_ref: (r.head_ref as string) ?? null,
    commit_emails: emails,
    nobody,
    // A pull request is not stored without it.
    created_at: iso(r.created_at) ?? new Date().toISOString(),
  };
  const { attribution, files, sessions, copies, common } = await match(
    db,
    about,
    json<FileHashes[]>(r.first_files),
    json<FileHashes[]>(r.last_files),
    String(r.first_event),
  );
  const [stored] = await db.query<{ matched_at: unknown }>(
    // `attribution_at` only when the figures are others than they were: a comment written from them is then behind (`pullsStale`).
    `UPDATE pull_requests SET attribution = $4::jsonb, detail = $5::jsonb, common_lines = $6::jsonb, matched_at = clock_timestamp(),
            attribution_at = CASE WHEN attribution IS DISTINCT FROM $4::jsonb THEN clock_timestamp() ELSE attribution_at END
     WHERE org_id = $1 AND repo = $2 AND number = $3 RETURNING matched_at`,
    [db.orgId, repo, number, JSON.stringify(attribution), JSON.stringify({ files }), JSON.stringify(common)],
  );
  await keepSessions(db, repo, number, sessions, false, copies);
  await recordReport(db, {
    repo,
    number,
    event: "match",
    commits: num(r.commits),
    lines: attribution.now.lines,
    agent_lines: attribution.now.agent_lines,
    sessions: sessions.filter((s) => s.lines > 0).map(picked),
    reporter_version: typeof r.reporter_version === "string" ? r.reporter_version : null,
  });
  // One stored before its reviewers and rounds were worked out gets them here, with no report
  // from GitHub. Any other has them from its last report: matching brings no review and no push.
  // (One whose lines cannot be matched again is left to the pass the server makes when it starts.)
  if (r.unsplit === true) await keepReviewSplit(db, repo, number);
  return { attribution, matched_at: iso(stored?.matched_at) ?? new Date().toISOString() };
}

/**
 * No more than this many pull requests are matched again when one session is
 * uploaded: those it added most lines of, then those reported last. Its lines
 * are counted here whether common or not (telling which are takes every other
 * session's claims), so one sharing more boilerplate with it can come first.
 */
export const MATCH_ON_UPLOAD = 5;

/**
 * Work out the common lines (`common_lines`) of a pull request matched
 * before they were kept: of its lines as last reported, against the
 * sessions held now, as matching does. Nothing else about it changes. One
 * that cannot be matched again here (see `rematchPull`) is kept as having
 * none, as it was read before.
 */
export async function keepCommonLines(db: OrgDb, repo: string, number: number, key?: string): Promise<void> {
  await holdPull(db, repo, number);
  const [r] = await db.query(
    `SELECT head_repo, head_ref, created_at, last_files, committers, aliases FROM pull_requests
     WHERE org_id = $1 AND repo = $2 AND number = $3 AND common_lines IS NULL FOR UPDATE`,
    [db.orgId, repo, number],
  );
  if (!r) return;
  let common: Lines = {};
  const kept = json<string[] | null>(r.committers);
  if (kept && keptWith(kept, key)) {
    const names = { repo, head_repo: (r.head_repo as string) ?? null, aliases: json<string[]>(r.aliases) ?? [] };
    const { emails, nobody } = await committersAmong(db, repoNames(names), kept, key);
    const now = json<FileHashes[] | null>(r.last_files) ?? [];
    const claims = await claimsFor(db, {
      ...names,
      head_ref: (r.head_ref as string) ?? null,
      commit_emails: emails,
      nobody,
      created_at: iso(r.created_at) ?? new Date().toISOString(),
    });
    common = commonLines(now, writersOf(now, claims).common);
  }
  await db.query(`UPDATE pull_requests SET common_lines = $4::jsonb WHERE org_id = $1 AND repo = $2 AND number = $3`, [
    db.orgId, repo, number, JSON.stringify(common),
  ]);
}

/**
 * The pull requests a session just stored can change the figures of: in its
 * repository, open or closed in the last two weeks and not before it started,
 * committed to by its person (or, for a cloud session, on its branch), with a
 * line it added to the same file, those with most of its lines first; and
 * ahead of them, those that have its lines from before, which it may have
 * fewer of now. Its lines are often uploaded after the pull request was
 * reported (it is opened while the session goes on): matching these again
 * (`rematchPull`) counts them without waiting for the next report. Run once
 * the session is committed: a report under way is waited for, and either it
 * read the session or its pull request is among these.
 */
export async function pullsAddedTo(db: OrgDb, key: SessionKey, hashKey?: string): Promise<{ repo: string; number: number }[]> {
  // The session is committed already: what it is can be read before waiting.
  const [s] = await db.query(
    `SELECT repo, started_at, ended_at, runtime, branch, ${SESSION_EMAIL} AS email, payload->'lines' AS lines FROM sessions
     WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4`,
    [db.orgId, key.machine_id, key.source, key.session_id],
  );
  if (!s?.repo) return [];
  const added = json<{ path?: string; hashes?: string[] }[] | null>(s.lines) ?? [];
  const hashes = [...new Set(added.flatMap((lines) => lines.hashes ?? []))];
  // Only an explicit empty list withdraws previous credit. Legacy uploads
  // can omit lines or send file metadata without sharing any hashes.
  if (s.lines == null || (added.length > 0 && hashes.length === 0)) return [];
  // Shared: uploads do not wait for each other, only for a report under way.
  await db.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`sessionly-pull-sessions:${db.orgId}`]);
  const recent = (p = "") => `(${p}state = 'open' OR coalesce(${p}merged_at, ${p}closed_at, ${p}updated_at) >= now() - interval '14 days')`;
  // Those that have its lines from before: what it has now may be fewer, or other lines.
  const credited = await db.query(
    `SELECT p.repo, p.number, p.updated_at, p.first_files, p.last_files, greatest(ps.lines, coalesce(ps.opened_lines, 0)) AS had
     FROM pull_sessions ps JOIN pull_requests p USING (org_id, repo, number)
     WHERE ps.org_id = $1 AND ps.machine_id = $2 AND ps.source = $3 AND ps.session_id = $4
       AND (ps.lines > 0 OR ps.opened_lines > 0) AND p.committers IS NOT NULL AND ${recent("p.")}`,
    [db.orgId, key.machine_id, key.source, key.session_id],
  );
  const started = iso(s.started_at);
  const kept = s.email ? committer(db.orgId, String(s.email), hashKey) : null;
  const branch = s.runtime === "cloud" && s.branch ? String(s.branch) : null;
  // Which have one of its lines is asked of the database, file by file below.
  const has = (column: string) =>
    `EXISTS (SELECT 1 FROM jsonb_array_elements(${column}) AS f, jsonb_array_elements_text(f->'hashes') AS h WHERE h = ANY($7::text[]))`;
  const rows = hashes.length === 0 ? [] : await db.query(
    `SELECT repo, number, updated_at, first_files, last_files FROM pull_requests
     WHERE org_id = $1 AND committers IS NOT NULL
       AND (repo = $2 OR head_repo = $2 OR coalesce(aliases, '[]'::jsonb) ? $2)
       AND ${recent()}
       AND ($3::timestamptz IS NULL OR created_at IS NULL OR created_at <= $3::timestamptz + make_interval(days => $4::int))
       AND ($3::timestamptz IS NULL OR coalesce(merged_at, closed_at) IS NULL OR $3::timestamptz <= coalesce(merged_at, closed_at))
       AND (committers = '[]'::jsonb OR ($5::text IS NOT NULL AND committers ? $5::text) OR ($6::text IS NOT NULL AND head_ref = $6::text))
       AND (head_ref IS NULL OR head_ref = '' OR $8::text IS NULL OR head_ref = $8::text OR $9::timestamptz IS NULL
            OR created_at IS NULL OR created_at <= $9::timestamptz + make_interval(hours => 24 * $10::int))
       AND (${has("last_files")} OR ${has("first_files")})`,
    [db.orgId, s.repo, started, LOOK_BACK_DAYS, kept, branch, hashes, s.branch || null, iso(s.ended_at), OTHER_BRANCH_DAYS],
  );
  // Its lines by path, together whatever model groups they are in, each as
  // many times as it added it; and per file of a pull request, those of the
  // paths that are that file, together, once.
  const byPath = new Map<string, Map<string, number>>();
  for (const lines of added) {
    const path = lines.path ?? "";
    const counts = byPath.get(path) ?? new Map<string, number>();
    for (const hash of lines.hashes ?? []) counts.set(hash, (counts.get(hash) ?? 0) + 1);
    byPath.set(path, counts);
  }
  const forFile = new Map<string, Map<string, number>>();
  const writtenIn = (path: string) => {
    let counts = forFile.get(path);
    if (!counts) {
      forFile.set(path, (counts = new Map()));
      for (const [claimed, each] of byPath) {
        if (samePath(claimed, path)) for (const [hash, n] of each) counts.set(hash, (counts.get(hash) ?? 0) + n);
      }
    }
    return counts;
  };
  // How many of a pull request's lines it added to the same file: a line the
  // file has twenty times, added once, is one.
  const overlap = (files: FileHashes[]) =>
    files.reduce((sum, file) => {
      const counts = writtenIn(file.path);
      if (counts.size === 0) return sum;
      const left = new Map(counts);
      for (const hash of file.hashes) {
        const n = left.get(hash) ?? 0;
        if (n === 0) continue;
        left.set(hash, n - 1);
        sum++;
      }
      return sum;
    }, 0);
  // The ones with most of its lines come first, now or from before (which matching again takes back),
  // so that one sharing only an import with it does not take the place of the one it wrote; then the
  // ones reported last.
  const pulls = new Map<string, { repo: string; number: number; lines: number; at: number }>();
  for (const r of [...credited, ...rows]) {
    const id = `${r.repo}#${r.number}`;
    const lines = Math.max(num(r.had), overlap(json<FileHashes[]>(r.last_files)), overlap(json<FileHashes[]>(r.first_files)));
    const at = new Date(r.updated_at as string).getTime();
    const before = pulls.get(id);
    if (!before || lines > before.lines) pulls.set(id, { repo: String(r.repo), number: num(r.number), lines, at });
  }
  const found = [...pulls.values()]
    .filter((pull) => pull.lines > 0)
    .sort((x, y) => y.lines - x.lines || y.at - x.at || x.repo.localeCompare(y.repo) || x.number - y.number)
    .map(({ repo, number }) => ({ repo, number }));
  return found.slice(0, MATCH_ON_UPLOAD);
}

/** No more pull requests than this are named as stale at once: the Action reads the comments of each from GitHub. */
const STALE_AT_ONCE = 20;
/** A pull request merged or closed longer ago than this is not named: its comment is left as it is. */
const STALE_DAYS_CLOSED = 7;
/** A time to the microsecond, as the database keeps it: one cut to milliseconds would be before the time it stands for. */
const exactly = (at: string) => `to_char(${at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A pull request whose comment is behind, with what its comment is to say: the figures as they are, and as of when. */
export interface StalePull {
  number: number;
  as_of: string;
  /** Of its last report: what the comment's text goes by besides the figures. */
  event: string;
  files_without_diff: number;
  attribution: PullAttribution;
}

/**
 * The pull requests of a repository whose comment no longer says what the
 * server has, the ones longest behind first. Open ones, and those merged or
 * closed in the last week (an agent that merges in the turn that wrote the
 * lines is reported for the last time before they arrive). `comment_at` is
 * when the figures the comment was written from were the server's
 * (`pullCommented`), and they are behind once the figures change after it
 * (`attribution_at`): matching again, as when a session's lines arrive, or
 * a report that wrote no comment (several reported at once). A report that
 * changes nothing a comment says leaves it as good as it was. Only the Action can write the comment: a scheduled run asks for
 * these, rewrites each from the figures here and says so with `as_of`. One
 * with no comment that is known of is never named.
 */
export async function pullsStale(db: OrgDb, repo: string): Promise<StalePull[]> {
  // As of the later of the row's own two clocks, as read: a change not seen here has a later one, and names it again.
  const rows = await db.query(
    `SELECT p.number, ${exactly("greatest(p.updated_at, p.attribution_at)")} AS as_of, p.last_event, p.files_without_diff, p.attribution FROM pull_requests p
     WHERE p.org_id = $1 AND p.repo = $2 AND p.comment_at IS NOT NULL AND p.attribution IS NOT NULL
       AND (p.state = 'open' OR coalesce(p.merged_at, p.closed_at) >= now() - make_interval(days => ${STALE_DAYS_CLOSED}))
       AND p.attribution_at > p.comment_at
     ORDER BY p.attribution_at, p.number LIMIT ${STALE_AT_ONCE}`,
    [db.orgId, repo],
  );
  return rows.map((row) => ({
    number: num(row.number),
    as_of: String(row.as_of),
    event: String(row.last_event),
    files_without_diff: num(row.files_without_diff),
    attribution: json<PullAttribution>(row.attribution)!,
  }));
}

/**
 * When a pull request's figures were last reported, to the microsecond (what
 * a comment written from that report's answer is as of), and as what: the
 * event it is kept with, which is not always the one the report said
 * (`storePull`). Null for one never reported.
 */
export async function pullReported(db: OrgDb, repo: string, number: number): Promise<{ at: string; event: string } | null> {
  const [row] = await db.query(
    `SELECT ${exactly("updated_at")} AS at, last_event FROM pull_requests WHERE org_id = $1 AND repo = $2 AND number = $3`,
    [db.orgId, repo, number],
  );
  return row ? { at: String(row.at), event: String(row.last_event) } : null;
}

/**
 * The Action says what became of a pull request's comment: written from
 * figures as of `asOf` (a report's `reported_at`, or the `as_of` of
 * `pullsStale`; the latest report without it), or not there to be brought up
 * to date (`written` false), which a scheduled run finds where one was
 * deleted. The Action leaves a comment from later figures as it is; a run
 * that says an earlier time than the last all the same puts the comment
 * behind, and it is named again. False for a pull request that
 * was never reported.
 */
export async function pullCommented(db: OrgDb, repo: string, number: number, written: boolean, asOf: string | null): Promise<boolean> {
  const rows = await db.query(
    `UPDATE pull_requests SET comment_at = CASE WHEN $4::boolean THEN least(coalesce($5::timestamptz, updated_at), clock_timestamp()) END
     WHERE org_id = $1 AND repo = $2 AND number = $3 RETURNING number`,
    [db.orgId, repo, number, written, asOf],
  );
  return rows.length > 0;
}

/**
 * What a session's lines are now, and what else decides which pull requests
 * they count in and for whom (whose it is, where and when it ran, its model), to tell an upload that
 * changed any of it: a hash of them, or null for no session.
 */
export async function matchedBy(db: OrgDb, key: SessionKey, { hold = false }: { hold?: boolean } = {}): Promise<string | null> {
  const [row] = await db.query<{ by: string | null }>(
    // The cross-branch cutoff is an instant. The displayed capture ratio
    // also depends on starts, even if the missing count is unchanged.
    `SELECT md5(jsonb_build_array(payload->'lines', ${SESSION_EMAIL}, repo, branch, runtime, started_at,
             ended_at, primary_model, payload #> '{session,counts,shell_capture}')::text) AS by FROM sessions
     WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4${hold ? " FOR UPDATE" : ""}`,
    [db.orgId, key.machine_id, key.source, key.session_id],
  );
  return row?.by ?? null;
}

/**
 * What a session cost and on which branches, as it is held now: what its
 * pull requests are charged of it is worked out from these (see `charge`).
 * A hash of them, to tell an upload that changed any; null for no session.
 */
export async function spentBy(db: OrgDb, key: SessionKey): Promise<string | null> {
  const [row] = await db.query<{ by: string | null }>(
    `SELECT md5(jsonb_build_array(cost_usd, payload #> '{session,cost,by_branch}')::text) AS by FROM sessions
     WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4`,
    [db.orgId, key.machine_id, key.source, key.session_id],
  );
  return row?.by ?? null;
}

/** No more than this many pull requests are matched again in one request. */
export const MATCH_AT_ONCE = 100;
/** Nor for longer than this, in milliseconds: whoever asks is answered before a proxy gives up on it. */
const MATCH_FOR = 10_000;

/**
 * Match again the pull requests the filters choose, those matched longest
 * ago first, `MATCH_AT_ONCE` at most: `remaining` are the ones still as they
 * were before `started`, for the next request with the same `started`. The
 * first request has none and is given the time it is now.
 *
 * `each` runs its function in a transaction of its own. Every pull request
 * has one: its row is held no longer than it takes to match it, so a report
 * of it that arrives meanwhile waits for that only, and one that cannot be
 * matched takes none of the others back with it.
 */
export async function rematchPulls(
  each: <T>(fn: (db: OrgDb) => Promise<T>) => Promise<T>,
  filters: PullFilters,
  since?: string,
  key?: string,
  log: (err: unknown) => void = () => {},
): Promise<PullMatches> {
  const began = Date.now();
  const due = (sql: string, params: unknown[]) =>
    `${sql} AND committers IS NOT NULL AND (matched_at IS NULL OR matched_at < $${params.length + 1}::timestamptz)`;
  const { started, rows } = await each(async (db) => {
    const { sql, params } = where(db.orgId, filters);
    // By the database's clock, which is the one `matched_at` is written with.
    // A time given that is still to come is taken as now: nothing would ever
    // be matched after it, and the requests would not end.
    const [clock] = await db.query<{ t: unknown }>(`SELECT clock_timestamp() AS t`);
    const now = iso(clock?.t) ?? new Date().toISOString();
    const started = since && since < now ? since : now;
    const rows = await db.query<{ repo: string; number: unknown }>(
      `SELECT repo, number FROM pull_requests ${due(sql, params)}
       ORDER BY matched_at NULLS FIRST, repo, number LIMIT ${MATCH_AT_ONCE}`,
      [...params, started],
    );
    return { started, rows };
  });
  let matched = 0;
  let failed = 0;
  for (const row of rows) {
    if (Date.now() - began > MATCH_FOR) break;
    try {
      // One kept with another key is left for a report, and counts as that below.
      if ((await each((db) => rematchPull(db, String(row.repo), num(row.number), key))) !== "needs_report") matched += 1;
    } catch (err) {
      failed += 1;
      log(err);
    }
  }
  return each(async (db) => {
    const { sql, params } = where(db.orgId, filters);
    const [left] = await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM pull_requests ${due(sql, params)}`, [...params, started]);
    const [waiting] = await db.query<{ n: unknown }>(
      `SELECT count(*) AS n FROM pull_requests ${sql} AND committers IS NULL`,
      params,
    );
    return { matched, failed, remaining: num(left?.n), needs_report: num(waiting?.n), started };
  });
}

export interface PullFilters {
  /** Substring of the repository. */
  repo?: string;
  state?: string;
  /** Merged, closed or (if still open) created at or after this. */
  since?: string;
  /** Merged, closed or (if still open) created before this: with `since`, a cohort old enough for an age. */
  until?: string;
  /**
   * Exactly a repository whose sessions are matched with the pull request's
   * lines, in any case: its own, the one its branch is in, or another name it
   * goes by. Not a substring, as `repo` is: `acme/shown` is not `acme/shown-2`.
   */
  sessions_repo?: string;
}

export function where(orgId: string, filters: PullFilters): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const bind = (value: unknown) => `$${params.push(value)}`;
  const conditions: string[] = [`org_id = ${bind(orgId)}`];
  if (filters.repo) conditions.push(`repo ILIKE ${bind(`%${filters.repo.replace(/[\\%_]/g, "\\$&")}%`)}`);
  if (filters.sessions_repo) {
    const name = bind(filters.sessions_repo.toLowerCase());
    conditions.push(
      `(lower(repo) = ${name} OR lower(head_repo) = ${name} OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(aliases, '[]'::jsonb)) AS a(name) WHERE lower(a.name) = ${name}))`,
    );
  }
  if (filters.state) conditions.push(`state = ${bind(filters.state)}`);
  if (filters.since) conditions.push(`coalesce(merged_at, closed_at, created_at) >= ${bind(filters.since)}::timestamptz`);
  if (filters.until) conditions.push(`coalesce(merged_at, closed_at, created_at) < ${bind(filters.until)}::timestamptz`);
  return { sql: `WHERE ${conditions.join(" AND ")}`, params };
}

/**
 * The paths of the files of a repository's pull requests (`sessions_repo`),
 * as each was first reported and as it was last: the files known to be in
 * it. The first report of one is kept for good, so a path known once stays
 * known.
 */
export async function reportedPaths(db: OrgDb, repo: string): Promise<string[]> {
  const { sql, params } = where(db.orgId, { sessions_repo: repo });
  const rows = await db.query<{ path: string }>(
    `SELECT DISTINCT f.file->>'path' AS path
     FROM (SELECT first_files || last_files AS files FROM pull_requests ${sql}) AS p,
          jsonb_array_elements(p.files) AS f(file)
     WHERE f.file->>'path' IS NOT NULL`,
    params,
  );
  return rows.map((row) => String(row.path));
}

/** To a millionth of a dollar: sums of shares are then the same however they were added up. */
const money = (usd: number): number => Math.round(usd * 1e6) / 1e6;

/** A session that contributed lines to a pull request: what it is charged there. */
interface Share {
  /** As the pull request's page has it. */
  wrote: PullSession;
  estimated: boolean;
  /** Its cost leaves requests out: what it cost here is then a floor. */
  partial: boolean;
  /** Of one `unshared` (see `PullSession`): a pull request whose lines were not kept cannot be matched again, only reported again. */
  stuck: boolean;
  /** What its lines here now count as (see `weigh`): what a line of them cost is said of that. */
  weight: number;
  /**
   * How many of the lines the pull request was first reported with are its
   * own, and what they count as. `opened_known` is false for one kept
   * before those lines were counted.
   */
  opened_lines: number;
  opened_weight: number;
  opened_known: boolean;
  /** Of `opened_weight`, what those still there in any of its pull requests count as (see `weighKept`): null for one kept before that was. */
  opened_kept: number | null;
  /** How many of those lines are still in this pull request: null likewise. */
  opened_here: number | null;
}

const pullKey = (p: { repo: unknown; number: unknown }): string => `${p.repo}\n${p.number}`;

/**
 * What each session is charged in each of the pull requests chosen
 * (`charged_usd`, as `weighAgain` keeps it: see `charge`). `chosen` is a
 * query of the pull requests' `repo` and `number`, whose first parameter is
 * the organisation. By pull request, each with its sessions, most lines
 * first; one query however many there are.
 */
async function sharesIn(db: OrgDb, chosen: { sql: string; params: unknown[] }, full = false): Promise<Map<string, Share[]>> {
  // What a pull request's page says of each session; a list or a sum has no use for it.
  const about = ["owner_email", "runtime", "title", "started_at", "active_ms", "primary_model", "prompts"]
    .map((column) => (full ? `s.${column}` : `NULL AS ${column}`))
    .join(", ");
  const rows = await db.query(
    `WITH mine AS (
       SELECT p.repo, p.number, p.machine_id, p.source, p.session_id, p.lines, p.weight, p.opened_lines, p.opened_weight,
              p.opened_kept, p.opened_here, p.contributed_lines, p.charged_usd, r.state = 'closed' AS closed
       FROM (${chosen.sql}) c
       JOIN pull_sessions p ON p.org_id = $1 AND p.repo = c.repo AND p.number = c.number
       JOIN pull_requests r ON r.org_id = p.org_id AND r.repo = p.repo AND r.number = p.number
       -- (One kept from before with no line of it at all is no session of the pull request.)
       WHERE p.lines > 0 OR p.opened_lines > 0 OR p.contributed_lines > 0),
     totals AS (
       SELECT o.machine_id, o.source, o.session_id, count(*) AS pulls,
              bool_or(o.contributed IS NULL) AS unkept,
              bool_or(o.contributed IS NULL AND r.committers IS NULL) AS unkept_for_good
       FROM pull_sessions o JOIN pull_requests r ON r.org_id = o.org_id AND r.repo = o.repo AND r.number = o.number
       WHERE o.org_id = $1
         AND (o.machine_id, o.source, o.session_id) IN (SELECT machine_id, source, session_id FROM mine)
       GROUP BY o.machine_id, o.source, o.session_id)
     SELECT mine.*, t.pulls, t.unkept, t.unkept_for_good, s.session_id IS NOT NULL AS held,
            s.hashed_lines,
            s.cost_usd, s.cost_source, s.unpriced_requests, ${about}
     FROM mine
     LEFT JOIN totals t ON t.machine_id = mine.machine_id AND t.source = mine.source AND t.session_id = mine.session_id
     LEFT JOIN sessions s ON s.org_id = $1 AND s.machine_id = mine.machine_id AND s.source = mine.source
       AND s.session_id = mine.session_id
     ORDER BY mine.lines DESC, mine.contributed_lines DESC NULLS LAST, mine.session_id`,
    chosen.params,
  );
  const shares = new Map<string, Share[]>();
  for (const row of rows) {
    const held = row.held === true;
    const whole = held && row.cost_usd != null ? Number(row.cost_usd) : null;
    // Kept before what a session contributed was, and not charged yet (the
    // server does that after it starts): what it is charged here is not
    // known until then.
    const uncounted = held && row.contributed_lines == null;
    const cost = uncounted || whole == null || row.charged_usd == null ? null : Number(row.charged_usd);
    const lines = num(row.lines);
    // What it contributed to each is weighed against the others it contributed to: one of
    // those whose lines were not kept makes its share here unsure.
    const unkept = row.unkept === true;
    const share: Share = {
      wrote: {
        machine_id: String(row.machine_id),
        source: String(row.source),
        session_id: String(row.session_id),
        lines,
        contributed_lines: row.contributed_lines == null ? Math.max(lines, num(row.opened_lines)) : num(row.contributed_lines),
        hashed_lines: held && row.hashed_lines != null ? num(row.hashed_lines) : null,
        cost_share_usd: cost == null ? null : money(cost),
        uncounted: uncounted && whole != null,
        unshared: held && unkept && num(row.pulls) > 1,
        session: held
          ? {
              owner_email: String(row.owner_email),
              runtime: (row.runtime as string) ?? null,
              title: (row.title as string) ?? null,
              started_at: iso(row.started_at),
              active_ms: num(row.active_ms),
              cost_usd: whole,
              cost_source: (row.cost_source as string) ?? null,
              unpriced_requests: num(row.unpriced_requests),
              primary_model: (row.primary_model as string) ?? null,
              prompts: num(row.prompts),
            }
          : null,
      },
      estimated: row.cost_source !== "recorded",
      stuck: row.unkept_for_good === true,
      partial: costIsFloor({ source: row.cost_source as string | null, unpriced_requests: num(row.unpriced_requests) }),
      weight: num(row.weight),
      opened_lines: num(row.opened_lines),
      opened_weight: row.opened_weight == null ? num(row.opened_lines) : num(row.opened_weight),
      opened_known: row.opened_lines != null,
      opened_kept: row.opened_kept == null ? null : Number(row.opened_kept),
      opened_here: row.opened_here == null ? null : num(row.opened_here),
    };
    const key = pullKey(row as never);
    if (!shares.has(key)) shares.set(key, []);
    shares.get(key)!.push(share);
  }
  return shares;
}

/**
 * What the sessions a pull request was opened with were charged, unrounded,
 * what their lines that survived count as, and whether one of them with a
 * cost leaves requests out.
 */
type Opened = { usd: number; surviving: number; floor: boolean };

/**
 * What a pull request's sessions were charged, from what is known of each
 * now; and what the summary adds up of it, so that it divides what the page
 * does.
 */
function costOf(pull: Pick<PullRow, "attribution" | "first_event">, shares: Share[]): { cost: PullCost; opened: Opened | null } {
  let usd: number | null = null;
  let estimated = false;
  let sessions = 0;
  let without = 0;
  let partial = 0;
  let unshared = 0;
  let stuck = 0;
  let uncounted = 0;
  // What the lines it has now of the sessions charged count as, a line that
  // is in two pull requests counting in the one opened first: what a line of it cost
  // is said of those. A session with no cost figure says nothing of that.
  let costed = 0;
  // What the sessions it was first reported with lines of were charged, where
  // every session says how many were its own; a floor when one of those has
  // no cost, or not all of it.
  let opened: number | null = null;
  let openedFloor = false;
  let openedEstimated = false;
  let openedKnown = true;
  // What a line of them that survived cost is said only of the sessions with
  // a cost: a floor only when one of those leaves requests out.
  let survivingFloor = false;
  // Of those with a cost, what the lines still there count as, where the
  // session says (`opened_kept`). Of the lines still here, how many are of a
  // session that says; and how many lines the others were opened with, and
  // what those with a cost count as.
  let kept = 0;
  let hereSaid = 0;
  let unsaidLines = 0;
  let unsaidCosted = 0;
  for (const share of shares) {
    const { lines, cost_share_usd: cost, unshared: unsure, uncounted: later } = share.wrote;
    sessions += 1;
    if (!share.opened_known) openedKnown = false;
    else if (share.opened_lines > 0) {
      if (share.opened_kept == null) unsaidLines += share.opened_lines;
      else hereSaid += share.opened_here ?? 0;
      if (cost == null) openedFloor = true;
      else {
        opened = (opened ?? 0) + cost;
        if (share.opened_kept == null) unsaidCosted += share.opened_weight;
        else kept += share.opened_kept;
        if (share.partial) openedFloor = survivingFloor = true;
        // Shared out with lines that may be the same ones, it is as unsure as the cost now.
        if (share.estimated || unsure) openedEstimated = true;
      }
    }
    if (cost == null) {
      without += 1;
      if (later) uncounted += 1;
      continue;
    }
    // One all of whose lines went in review was charged all the same: what it spent was spent.
    usd = (usd ?? 0) + cost;
    if (lines > 0) costed += share.weight;
    if (share.estimated) estimated = true;
    if (share.partial) partial += 1;
    if (unsure) unshared += 1;
    if (unsure && share.stuck) stuck += 1;
  }
  const a = pull.attribution;
  const each = usd != null && costed > 0 ? usd / costed : null;
  // What the lines that survived count as, of what they were opened with. A
  // line opened in two pull requests is the first one's, and counts as
  // surviving there while either keeps it: between them it is one line,
  // wherever it ended up. Of a session whose lines were not kept, which of
  // them survived is not known: of the lines that survived here, those the
  // others do not account for are taken to be shared out between such
  // sessions as the lines they were opened with.
  const here = a.by.reduce((sum, by) => sum + by.surviving, 0);
  const rest = unsaidLines > 0 ? Math.min(1, Math.max(0, here - hereSaid) / unsaidLines) : 0;
  const surviving = kept + unsaidCosted * rest;
  // What review left can only be said of a pull request seen from the start,
  // and what it was opened with cost only of one whose sessions then were kept.
  if (!openedKnown || pull.first_event !== "opened" || a.first.agent_lines === 0) opened = null;
  const cost: PullCost = {
    usd: usd == null ? null : money(usd),
    // A share that may be counted in another pull request too is no more than an estimate.
    estimated: estimated || unshared > 0,
    sessions,
    sessions_without_cost: without,
    sessions_with_cost_partial: partial,
    sessions_unshared: unshared,
    sessions_unshared_for_good: stuck,
    sessions_uncounted: uncounted,
    per_agent_line_usd: each == null ? null : money(each),
    opened_usd: opened == null ? null : money(opened),
    opened_is_floor: opened != null && openedFloor,
    opened_estimated: opened != null && openedEstimated,
    opened_surviving_lines: opened == null ? null : here,
    // Not on the page of one that kept none of them itself, though they survived in another.
    per_surviving_line_usd: opened != null && here > 0 && surviving > 0 ? money(opened / surviving) : null,
    per_surviving_line_is_floor: opened != null && here > 0 && surviving > 0 && survivingFloor,
  };
  return { cost, opened: opened == null ? null : { usd: opened, surviving, floor: survivingFloor } };
}

/** Rows as the list and the summary have them: each with what its sessions cost. */
async function costed(
  db: OrgDb,
  rows: Record<string, unknown>[],
  chosen: { sql: string; params: unknown[] },
  { each = false }: { each?: boolean } = {},
): Promise<{ pull: PullRow; opened: Opened | null }[]> {
  const [shares, reviews] =
    rows.length > 0 ? await Promise.all([sharesIn(db, chosen), localReviewsIn(db, chosen, { each })]) : [new Map<string, Share[]>(), new Map()];
  return rows.map((r) => {
    const row = pullRow(r);
    const pull = { ...row, local_reviews: reviews.get(pullKey(row)) ?? null };
    if (r.detailed !== true) return { pull, opened: null };
    const { cost, opened } = costOf(pull, shares.get(pullKey(pull)) ?? []);
    return { pull: { ...pull, cost }, opened };
  });
}

/**
 * The local review runs of the chosen pull requests (`repo`, `number`), by
 * `pullKey`: of the sessions matched to each (as `sharesIn` has them), of
 * the sessions of its repository with a run that names its number, and of
 * the sessions of its repository on its branch, for runs that name none. One
 * with neither is not in the map. The query finds the sessions; which of
 * their runs are the pull request's is `belongs` (review-runs.ts).
 */
async function localReviewsIn(
  db: OrgDb,
  chosen: { sql: string; params: unknown[] },
  { each = false, places = false }: { each?: boolean; places?: boolean } = {},
): Promise<Map<string, LocalReviews & { each?: (LocalReviewRun & { locations?: FindingAt[] | null })[] }>> {
  // What the Action last said followed the runs' findings, by the run's key.
  const said = new Map<string, Record<string, FindingOutcomes>>();
  if (each) {
    const told = await db.query(
      `SELECT r.repo, r.number, r.run_outcomes FROM (${chosen.sql}) c
       JOIN pull_requests r ON r.org_id = $1 AND r.repo = c.repo AND r.number = c.number WHERE r.run_outcomes IS NOT NULL`,
      chosen.params,
    );
    for (const row of told) said.set(pullKey({ repo: row.repo, number: row.number }), json<Record<string, FindingOutcomes>>(row.run_outcomes));
  }
  const rows = await db.query(
    `WITH pulls AS (
       SELECT r.repo, r.number, r.head_repo, r.aliases, r.head_ref, r.base_ref, coalesce(r.merged_at, r.closed_at) AS ended_at,
              -- When the pull request before it on the same branch was merged or closed: a branch such as
              -- develop has one after another, and a run is of the one that was open or yet to be opened.
              (SELECT max(coalesce(o.merged_at, o.closed_at)) FROM pull_requests o
                WHERE o.org_id = $1 AND o.repo = r.repo AND o.number < r.number AND o.head_ref = r.head_ref
                  AND coalesce(o.head_repo, o.repo) = coalesce(r.head_repo, r.repo)) AS after_at
       FROM (${chosen.sql}) c
       JOIN pull_requests r ON r.org_id = $1 AND r.repo = c.repo AND r.number = c.number),
     -- The names a session may know each one's repository by, as matching has them (\`repoNames\`): the
     -- repository's, its fork's, or an old name of it. A row each, so that sessions are joined by the name.
     named AS (
       SELECT DISTINCT pulls.repo, pulls.number, pulls.ended_at, pulls.after_at, pulls.head_ref, pulls.base_ref, n.name,
              -- A fork's branch is the fork's: a branch of the same name in the repository it merges into is another.
              pulls.head_repo IS NULL OR pulls.head_repo = pulls.repo OR n.name = pulls.head_repo AS has_branch
       FROM pulls, LATERAL (
         SELECT pulls.repo AS name UNION ALL SELECT coalesce(pulls.head_repo, pulls.repo)
         UNION ALL SELECT jsonb_array_elements_text(coalesce(pulls.aliases, '[]'::jsonb))) n),
     reviewed AS (
       SELECT s.machine_id, s.source, s.session_id, s.repo, s.branch FROM sessions s WHERE s.org_id = $1 AND s.review_runs > 0),
     theirs AS (
       SELECT pulls.repo, pulls.number, pulls.ended_at, pulls.after_at, p.machine_id, p.source, p.session_id, true AS matched, false AS on_branch
       FROM pulls JOIN pull_sessions p ON p.org_id = $1 AND p.repo = pulls.repo AND p.number = pulls.number
       WHERE p.lines > 0 OR p.opened_lines > 0 OR p.contributed_lines > 0
       UNION ALL
       -- A session of its repository with a run that names its number.
       SELECT named.repo, named.number, named.ended_at, named.after_at, s.machine_id, s.source, s.session_id, false, false
       FROM named
       -- Compared as they are kept, not cast: nothing a session names can make the query fail.
       JOIN (SELECT s.machine_id, s.source, s.session_id, s.repo, n.number
             FROM sessions s, jsonb_array_elements(s.review_pulls) AS n(number)
             WHERE s.org_id = $1 AND s.review_runs > 0 AND jsonb_typeof(s.review_pulls) = 'array') s
         ON s.repo = named.name AND s.number = to_jsonb(named.number)
       UNION ALL
       -- A session on the pull request's own branch: a review there is of this pull request, whether
       -- or not it names it (Codex's /review names a branch or the uncommitted changes, never a number).
       -- Not where the branch is the one it merges into, as a fork's main is.
       SELECT named.repo, named.number, named.ended_at, named.after_at, s.machine_id, s.source, s.session_id, false, true
       FROM named JOIN reviewed s ON s.repo = named.name AND s.branch = named.head_ref
       WHERE named.has_branch AND named.head_ref IS DISTINCT FROM named.base_ref),
     one AS (
       SELECT repo, number, machine_id, source, session_id, bool_or(matched) AS matched, bool_or(on_branch) AS on_branch,
              max(ended_at) AS ended_at, max(after_at) AS after_at
       FROM theirs GROUP BY repo, number, machine_id, source, session_id)
     SELECT one.repo, one.number, one.matched, one.on_branch, one.machine_id, one.source, one.session_id,
            one.ended_at, one.after_at,
            s.session_id IS NOT NULL AS held, s.review_runs,
            CASE WHEN s.review_runs > 0 THEN s.reviews END AS runs,
            (SELECT count(*) FROM pull_sessions o
              WHERE o.org_id = $1 AND o.machine_id = one.machine_id AND o.source = one.source
                AND o.session_id = one.session_id AND (o.lines > 0 OR o.opened_lines > 0 OR o.contributed_lines > 0)) AS pulls
     FROM one
     LEFT JOIN sessions s ON s.org_id = $1 AND s.machine_id = one.machine_id AND s.source = one.source
       AND s.session_id = one.session_id`,
    chosen.params,
  );
  const found = new Map<string, LocalReviews>();
  for (const row of rows) {
    const key = pullKey({ repo: row.repo, number: row.number });
    let into = found.get(key);
    if (!into) {
      into = { runs: 0, cloud: 0, by_effort: {}, findings: null, cost_usd: null, sessions_unknown: 0, shared_with: 0 };
      found.set(key, into);
    }
    // A matched session that is deleted, or from a collector that did not count them: not known, which is not none.
    if (row.held !== true || row.review_runs == null) {
      if (row.matched === true) into.sessions_unknown += 1;
      continue;
    }
    const instantOf = (at: unknown) => (at == null ? null : new Date(at as string | Date).getTime());
    // What was found of the two. Which of the session's runs are the pull request's is `belongs`.
    const reviewed = {
      number: num(row.number),
      ended: instantOf(row.ended_at),
      after: instantOf(row.after_at),
      matched: row.matched === true,
      onBranch: row.on_branch === true,
    };
    for (const run of row.runs == null ? [] : json<ReviewRun[]>(row.runs)) {
      if (!belongs(reviewed, run)) continue;
      const named = run.pull_number ?? null;
      into.runs += 1;
      if (run.ran === "cloud") into.cloud += 1;
      // Of the efforts there are: what was sent is a string, and one that is no effort is not a key to count by.
      if (run.effort && EFFORTS.has(run.effort)) into.by_effort[run.effort] = (into.by_effort[run.effort] ?? 0) + 1;
      if (run.findings != null) into.findings = (into.findings ?? 0) + run.findings;
      if (run.estimated_cost_usd != null) into.cost_usd = money((into.cost_usd ?? 0) + run.estimated_cost_usd);
      if (named === null && row.matched === true) into.shared_with = Math.max(into.shared_with, num(row.pulls) - 1);
      if (each) {
        const runOf = runKey(row, run);
        (into.each ??= []).push({
          at: run.at ?? null,
          command: run.command ?? "",
          effort: run.effort ?? null,
          ran: run.ran ?? "local",
          via: run.via ?? "skill",
          status: run.status ?? "ok",
          target: run.target ?? null,
          names_pull: named !== null,
          subagents: run.subagents ?? 0,
          cost_usd: run.estimated_cost_usd ?? null,
          findings: run.findings ?? null,
          outcomes: findingOutcomes(run, said.get(key)?.[runOf]),
          machine_id: String(row.machine_id),
          source: String(row.source),
          session_id: String(row.session_id),
          key: runOf,
          ...(places ? { locations: run.locations ?? null } : {}),
        });
      }
    }
  }
  // Oldest first: the order the pull request was reviewed in. One without a time is last.
  // By the instant, not the text: two times may be written with different offsets.
  const instant = (at: string | null) => {
    const time = at == null ? NaN : Date.parse(at);
    return Number.isNaN(time) ? Infinity : time;
  };
  for (const into of found.values())
    into.each?.sort((a, b) => {
      const [first, second] = [instant(a.at), instant(b.at)];
      return (first === second ? 0 : first < second ? -1 : 1) || a.session_id.localeCompare(b.session_id);
    });
  return found;
}

/**
 * What a review run is called in a report's `run_outcomes`: the same in
 * every pull request it is counted in, and nothing of the session's to
 * whoever reads it.
 */
export function runKey(session: Record<string, unknown>, run: ReviewRun): string {
  const id = run.id || `${run.command ?? ""}@${run.at ?? ""}`;
  return createHash("sha256").update(`sessionly review run\n${session.machine_id}\n${session.source}\n${session.session_id}\n${id}`).digest("hex").slice(0, 16);
}

/**
 * What followed a run's findings: as the Action said, and those it did not
 * say of (that name no file and line, or all of them when it said nothing
 * of the run) not known. Null when how many it found is not known.
 */
export function findingOutcomes(run: Pick<ReviewRun, "findings">, said: FindingOutcomes | undefined): FindingOutcomes | null {
  if (run.findings == null) return null;
  // Never more than it found, whatever a report says.
  const changed = Math.min(said?.changed ?? 0, run.findings);
  const unchanged = Math.min(said?.unchanged ?? 0, run.findings - changed);
  return { changed, unchanged, unknown: run.findings - changed - unchanged };
}

/** No more runs' findings than this are handed to the Action for one pull request, and no more places in all. */
export const MOST_RUNS_TO_CHECK = 100;
export const MOST_PLACES_TO_CHECK = 2000;

/**
 * The pull request's local review runs whose findings point somewhere in
 * it, for the Action to say what followed them: in the cloud too, whose
 * findings are its as much. The latest first when there are more than the
 * Action is handed.
 */
export async function findingsToCheck(db: OrgDb, repo: string, number: number): Promise<FindingsToCheck> {
  const chosen = { sql: `SELECT $2::text AS repo, $3::integer AS number`, params: [db.orgId, repo, number] };
  const found = (await localReviewsIn(db, chosen, { each: true, places: true })).get(pullKey({ repo, number }));
  const runs: FindingsToCheck["runs"] = [];
  const seen = new Set<string>();
  let places = 0;
  for (const run of [...(found?.each ?? [])].reverse()) {
    const locations = (run.locations ?? []).filter(
      (l): l is Required<FindingAt> => typeof l?.path === "string" && l.path !== "" && Number.isInteger(l.line) && l.line! > 0,
    );
    // One with no time has no commit to be followed from.
    if (locations.length === 0 || run.at == null || seen.has(run.key) || runs.length >= MOST_RUNS_TO_CHECK) continue;
    if (places + locations.length > MOST_PLACES_TO_CHECK) continue;
    seen.add(run.key);
    places += locations.length;
    runs.push({ key: run.key, at: run.at, locations: locations.map(({ path, line }) => ({ path, line })) });
  }
  return { runs: runs.reverse() };
}

const ROW_COLUMNS = `repo, number, title, url, author, state, created_at, merged_at, first_event, commits,
  reviews, changes_requested, review_comments, bot_review_comments, review_rounds,
  ${SPLIT_NOW} - 'reviewers' - 'author' - 'round_authors' AS review_split, files_without_diff,
  attribution, updated_at, matched_at, committers IS NOT NULL AS matchable, reporter_name, reporter_version`;

function pullRow(r: Record<string, unknown>): PullRow {
  const reporterName = typeof r.reporter_name === "string" ? r.reporter_name : null;
  const reporterVersion = typeof r.reporter_version === "string" ? r.reporter_version : null;
  return {
    repo: String(r.repo),
    number: num(r.number),
    title: (r.title as string) ?? null,
    url: (r.url as string) ?? null,
    author: String(r.author),
    state: r.state as PullRow["state"],
    created_at: iso(r.created_at),
    merged_at: iso(r.merged_at),
    first_event: String(r.first_event),
    commits: num(r.commits),
    reviews: num(r.reviews),
    changes_requested: num(r.changes_requested),
    review_comments: num(r.review_comments),
    bot_review_comments: num(r.bot_review_comments),
    review_rounds: num(r.review_rounds),
    // The rounds by kind. Who reviewed, and who each round followed, are read where they are wanted (`whole_split`).
    review_split: r.review_split == null ? null : json<ReviewRounds>(r.review_split),
    files_without_diff: num(r.files_without_diff),
    attribution: json<PullAttribution>(r.attribution),
    cost: null,
    local_reviews: null,
    updated_at: iso(r.updated_at) ?? "",
    matched_at: iso(r.matched_at),
    matchable: r.matchable === true,
    reporter_version: reporterVersion,
    reporter_older: reportIsOlder(reporterName, reporterVersion),
  };
}

/**
 * These three read in several statements what has to agree, the figures
 * and the sessions: the request they answer runs with a snapshot (see
 * `readsAsOne` in app.ts).
 *
 * One pull request: its figures, its files, the sessions that wrote its
 * lines, and its reviews and comments. Null if none was reported under that
 * number.
 */
export async function getPull(db: OrgDb, repo: string, number: number): Promise<Omit<PullDetail, "after_merge"> | null> {
  const [r] = await db.query(
    `SELECT ${ROW_COLUMNS}, ${SPLIT_NOW} AS whole_split, ${SPLIT_FROM}, draft, head_ref, base_ref, closed_at, detail, feedback_total, review_outcomes
     FROM pull_requests WHERE org_id = $1 AND repo = $2 AND number = $3`,
    [db.orgId, repo, number],
  );
  if (!r) return null;
  const detail = r.detail == null ? null : json<{ files: PullFile[] }>(r.detail);
  const chosen = { sql: `SELECT $2::text AS repo, $3::integer AS number`, params: [db.orgId, repo, number] };
  const row = pullRow(r);
  const [reporter, shares, history, reviews] = await Promise.all([
    repoReporters(db, [repo]).then((found) => found.get(repo)),
    detail
      ? sharesIn(db, chosen, true).then(
          (found) => found.get(pullKey(row)) ?? [],
        )
      : Promise.resolve(null),
    pullHistory(db, repo, number),
    localReviewsIn(db, chosen, { each: true }),
  ]);
  return {
    ...row,
    local_reviews: reviews.get(pullKey(row)) ?? null,
    cost: shares && costOf(row, shares).cost,
    reporter_current: CURRENT_ACTION,
    review_outcomes: r.review_outcomes == null ? null : json<Record<string, CommentOutcomes>>(r.review_outcomes),
    repo_reporter_older: reporter?.older ?? false,
    repo_reporter_version: reporter?.version ?? null,
    draft: r.draft === true,
    head_ref: (r.head_ref as string) ?? null,
    base_ref: (r.base_ref as string) ?? null,
    closed_at: iso(r.closed_at),
    files: detail?.files ?? null,
    sessions: shares && shares.map((s) => s.wrote),
    feedback: r.feedback == null ? null : json<PullFeedback[]>(r.feedback),
    feedback_total: r.feedback == null || r.feedback_total == null ? null : num(r.feedback_total),
    // One not stored of its last report (from before this, an older server's, another rule's) is worked out here,
    // as the server will when it goes through it: the page has one answer, and counts nothing for itself.
    review_split: r.whole_split == null ? splitFrom(r) : json<ReviewSplit>(r.whole_split),
    history,
  };
}

/** The pull request's history, newest first, each with what changed against the one before it. */
async function pullHistory(db: OrgDb, repo: string, number: number): Promise<PullHistory[]> {
  const rows = await db.query(
    `SELECT at, event, commits, lines, agent_lines, sessions, reporter_version
     FROM pull_request_reports
     WHERE org_id = $1 AND repo = $2 AND number = $3
     ORDER BY at DESC, id DESC`,
    [db.orgId, repo, number],
  );
  const snaps: (HistoryFigures & { at: string; event: string })[] = rows.map((row) => ({
    at: iso(row.at) ?? "",
    event: String(row.event),
    commits: num(row.commits),
    lines: num(row.lines),
    agent_lines: num(row.agent_lines),
    sessions: sessionsOf(row.sessions),
    reporter_version: typeof row.reporter_version === "string" ? row.reporter_version : null,
  }));
  const changes = snaps.map((snap, i) => historyChange(snap, snaps[i + 1] ?? null));
  const named = changes.flatMap((change) => [...change.sessions_added, ...change.sessions_gone, ...change.sessions_changed]);
  const known = new Map((await withSessions(db, named)).map((s) => [sessionKey(s), s.session]));
  const name = (s: ReportSession): PullHistoryNamedSession => ({ ...s, session: known.get(sessionKey(s)) ?? null });
  return snaps.map((snap, i) => {
    const change = changes[i]!;
    return {
      at: snap.at,
      event: snap.event,
      commits: snap.commits,
      lines: snap.lines,
      agent_lines: snap.agent_lines,
      sessions: snap.sessions,
      reporter_version: snap.reporter_version,
      change: {
        lines_before: change.lines_before,
        agent_lines_before: change.agent_lines_before,
        commits_before: change.commits_before,
        sessions_added: change.sessions_added.map(name),
        sessions_gone: change.sessions_gone.map(name),
        sessions_changed: change.sessions_changed.map((s) => ({ ...name(s), lines_before: s.lines_before })),
        reason: change.reason,
      },
    };
  });
}

/** What is known now of the sessions a history row names. */
async function withSessions(
  db: OrgDb,
  wrote: ReportSession[],
): Promise<(ReportSession & { session: PullSession["session"] })[]> {
  if (wrote.length === 0) return [];
  const params: unknown[] = [db.orgId];
  const keys = wrote
    .map((s) => `($${params.push(s.machine_id)}::text, $${params.push(s.source)}::text, $${params.push(s.session_id)}::text)`)
    .join(", ");
  const rows = await db.query(
    `SELECT machine_id, source, session_id, owner_email, runtime, title, started_at, active_ms, cost_usd,
            cost_source, unpriced_requests, primary_model, prompts
     FROM sessions WHERE org_id = $1 AND (machine_id, source, session_id) IN (${keys})`,
    params,
  );
  const key = (s: { machine_id: unknown; source: unknown; session_id: unknown }) => `${s.machine_id}\n${s.source}\n${s.session_id}`;
  const found = new Map(rows.map((row) => [key(row as never), row]));
  return wrote.map((s) => {
    const row = found.get(key(s));
    return {
      ...s,
      session: row
        ? {
            owner_email: String(row.owner_email),
            runtime: (row.runtime as string) ?? null,
            title: (row.title as string) ?? null,
            started_at: iso(row.started_at),
            active_ms: num(row.active_ms),
            cost_usd: row.cost_usd == null ? null : Number(row.cost_usd),
            cost_source: (row.cost_source as string) ?? null,
            unpriced_requests: num(row.unpriced_requests),
            primary_model: (row.primary_model as string) ?? null,
            prompts: num(row.prompts),
          }
        : null,
    };
  });
}

/** Pull requests, most recently created first. */
export async function listPulls(
  db: OrgDb,
  filters: PullFilters,
  page: { limit: number; offset: number },
): Promise<PullList> {
  const { sql, params } = where(db.orgId, filters);
  const rows = await db.query(
    `SELECT ${ROW_COLUMNS}, detail IS NOT NULL AS detailed FROM pull_requests ${sql}
     ORDER BY created_at DESC NULLS LAST, repo, number DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, page.limit, page.offset],
  );
  const [count] = await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM pull_requests ${sql}`, params);
  const these = {
    sql: `SELECT repo, number FROM jsonb_to_recordset($2::jsonb) AS k(repo text, number integer)`,
    params: [db.orgId, JSON.stringify(rows.map((r) => ({ repo: r.repo, number: r.number })))],
  };
  return { pulls: (await costed(db, rows, these)).map(({ pull }) => pull), total: num(count?.n) };
}

/** How each agent and model's lines fared in review, over the matching pull requests. */
export async function summarizePulls(db: OrgDb, filters: PullFilters): Promise<PullSummary> {
  const { sql, params } = where(db.orgId, filters);
  // With who reviewed each one (`whole_split`), which nothing but the reviewers' rows wants.
  const found = await db.query(`SELECT ${ROW_COLUMNS}, ${SPLIT_NOW} AS whole_split, review_outcomes, detail IS NOT NULL AS detailed FROM pull_requests ${sql}`, params);
  const byReviewer = summarizeReviewers(found.map((row) => (row.whole_split == null ? null : json<ReviewSplit>(row.whole_split))));
  // Those not worked out yet have no part in it: said, so that the table is not read as all of them.
  const reviewersPending = found.filter((row) => row.whole_split == null).length;
  // With each local review run, which nothing but the review value rows wants: none of it is handed out.
  const rows = await costed(db, found, { sql: `SELECT repo, number FROM pull_requests ${sql}`, params }, { each: true });
  const valued: ValueOf[] = rows.map(({ pull }, i) => ({
    created_at: pull.created_at,
    merged_at: pull.merged_at,
    split: found[i]!.whole_split == null ? null : json<ReviewSplit>(found[i]!.whole_split),
    outcomes: found[i]!.review_outcomes == null ? null : json<Record<string, CommentOutcomes>>(found[i]!.review_outcomes),
    runs: pull.local_reviews?.each ?? [],
  }));
  for (const { pull } of rows) if (pull.local_reviews) delete pull.local_reviews.each;
  const prices = await reviewPrices(db);
  const reviewValueRows = reviewValue(valued, prices, await monthsOf(db, valued, prices));
  // Of the pull requests seen from the start that have a cost: what the agent
  // lines they were opened with cost, and what those that survived count as,
  // as each one's page has them.
  const opened = { usd: 0, surviving: 0 };
  const byModel = new Map<string, PullsByModel>();
  const total = {
    pulls: rows.length,
    pulls_with_agent_lines: 0,
    lines: 0,
    agent_lines: 0,
    pulls_from_open: 0,
    opened_agent_lines: 0,
    agent_lines_surviving: 0,
    cloud_pulls: 0,
    cloud_pulls_without_session: 0,
    cost_usd: null as number | null,
    cost_estimated: false,
    pulls_with_cost_missing: 0,
    pulls_closed_with_cost: 0,
    agent_lines_surviving_once: 0,
    per_surviving_line_usd: null as number | null,
    per_surviving_line_is_floor: false,
    per_surviving_line_estimated: false,
  };
  const rowFor = (by: LinesBy) =>
    tally(byModel, by, () => ({
      tool: by.tool,
      model: by.model,
      pulls: 0,
      lines: 0,
      opened_lines: 0,
      surviving: 0,
      review_rounds: 0,
      changes_requested: 0,
      review_comments: 0,
      bot_review_comments: 0,
      local_reviews: 0,
      local_reviews_pulls: 0,
    }));
  for (const { pull, opened: its } of rows) {
    const a = pull.attribution;
    total.lines += a.now.lines;
    total.agent_lines += a.now.agent_lines;
    if (a.now.agent_lines > 0) total.pulls_with_agent_lines += 1;
    // What one closed without merging was charged went on work that did not
    // land: it is counted apart, and is in no figure of cost here, unless
    // only such are asked for.
    if (pull.state === "closed" && filters.state !== "closed") {
      if (pull.cost?.usd != null) total.pulls_closed_with_cost += 1;
    } else {
      if (pull.cost?.usd != null) {
        total.cost_usd = (total.cost_usd ?? 0) + pull.cost.usd;
        if (pull.cost.estimated) total.cost_estimated = true;
      }
      // A floor: a session of it has no cost figure, or its sessions were not kept.
      const floor = pull.cost ? pull.cost.sessions_without_cost + pull.cost.sessions_with_cost_partial > 0 : a.now.agent_lines > 0;
      if (floor) total.pulls_with_cost_missing += 1;
      // One where no line survived is in this too: what its lines cost was spent.
      if (pull.cost && its) {
        opened.usd += its.usd;
        opened.surviving += its.surviving;
        if (its.floor) total.per_surviving_line_is_floor = true;
        if (pull.cost.opened_estimated) total.per_surviving_line_estimated = true;
      }
    }
    if (a.cloud) {
      total.cloud_pulls += 1;
      if (a.cloud.sessions === 0) total.cloud_pulls_without_session += 1;
    }
    for (const by of a.now.by) {
      const row = rowFor(by);
      row.pulls += 1;
      row.lines += by.lines;
      row.review_rounds += pull.review_rounds;
      row.changes_requested += pull.changes_requested;
      row.review_comments += pull.review_comments;
      row.bot_review_comments += pull.bot_review_comments;
      // Known when no matched session is from a collector that did not count them.
      if (pull.local_reviews && pull.local_reviews.sessions_unknown === 0) {
        row.local_reviews += pull.local_reviews.runs;
        row.local_reviews_pulls += 1;
      }
    }
    // What review changed can only be said of a pull request seen from the start.
    if (pull.first_event !== "opened") continue;
    total.pulls_from_open += 1;
    for (const by of a.by) {
      total.opened_agent_lines += by.lines;
      total.agent_lines_surviving += by.surviving;
      const row = rowFor(by);
      row.opened_lines += by.lines;
      row.surviving += by.surviving;
    }
  }
  if (total.cost_usd != null) total.cost_usd = money(total.cost_usd);
  total.agent_lines_surviving_once = Math.round(opened.surviving * 100) / 100;
  if (opened.surviving > 0) total.per_surviving_line_usd = money(opened.usd / opened.surviving);
  else total.per_surviving_line_is_floor = total.per_surviving_line_estimated = false;
  // Which repositories the filter contains. Each is judged by its most
  // recent report from the Action, or that named no one, and by the last
  // ACTION_WINDOW_DAYS days of those reports.
  const reporters = await repoReporters(db, [...new Set(rows.map(({ pull }) => pull.repo))]);
  const older = [...reporters].filter(([, one]) => one.older).map(([repo]) => repo);
  return {
    by_model: sorted(byModel),
    by_reviewer: byReviewer,
    reviewers_pending: reviewersPending,
    review_value: reviewValueRows,
    merge_hours: mergeHours(valued),
    older_actions: older.sort(),
    total,
  };
}

/**
 * For the months the pull requests were opened in, in all repositories:
 * how many were opened, and how many of those each bot with a price by the
 * seat reviewed (as `summarizeReviewers` has it: a review or a comment on
 * the diff), which its seats are spread over. Nothing when no price is by
 * the seat.
 */
async function monthsOf(db: OrgDb, pulls: ValueOf[], prices: ReviewPrice[]): Promise<Months> {
  const logins = prices.filter((p) => p.per === "seat_month").map((p) => p.login);
  const wanted = [...new Set(pulls.map((p) => monthOf(p.created_at)).filter((m) => m !== null))];
  const months: Months = new Map();
  if (logins.length === 0 || wanted.length === 0) return months;
  const month = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM')`;
  const [all, reviewed] = await Promise.all([
    db.query(`SELECT ${month} AS month, count(*) AS pulls FROM pull_requests WHERE org_id = $1 AND ${month} = ANY($2::text[]) GROUP BY 1`, [db.orgId, wanted]),
    db.query(
      `SELECT ${month} AS month, r->>'author' AS login, count(*) AS pulls
       FROM pull_requests, jsonb_array_elements(coalesce((${SPLIT_NOW})->'reviewers', '[]'::jsonb)) r
       WHERE org_id = $1 AND ${month} = ANY($2::text[]) AND r->>'author' = ANY($3::text[]) AND r->>'bot' = 'true'
         AND coalesce((r->>'reviews')::numeric, 0) + coalesce((r->>'inline')::numeric, 0) + coalesce((r->>'replies')::numeric, 0) > 0
       GROUP BY 1, 2`,
      [db.orgId, wanted, logins],
    ),
  ]);
  for (const row of all) months.set(String(row.month), { pulls: num(row.pulls), reviewed: new Map() });
  for (const row of reviewed) months.get(String(row.month))?.reviewed.set(String(row.login), num(row.pulls));
  return months;
}
