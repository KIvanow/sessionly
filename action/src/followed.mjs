// What followed review: for each comment on the diff that starts a thread,
// and each finding of the pull request's local review runs, whether a later
// commit of the pull request changed a line near the one it is on. A proxy:
// the code there changed, not that the comment was right. Nothing a comment
// or a finding says is read here, and only counts are sent.
import { RATE_FLOOR } from "./outcomes.mjs";

/** How many lines either side of the one a comment or finding is on count as near it. */
export const WINDOW = 3;

/**
 * No more comparisons than this are asked of GitHub for one pull request,
 * nor in one run: a pull request is compared from each commit it was
 * commented on, usually one a round. What is left over is not known.
 */
export const MOST_COMPARES = 20;
export const MOST_COMPARES_IN_A_RUN = 300;

/** The server takes no more reviewers and runs than this in one report (`MAX_OUTCOMES` in apps/server/src/pulls.ts). */
export const MAX_OUTCOMES = 500;

/** GitHub lists no more files than this in a comparison: one not among them may still have changed. */
const COMPARE_FILES = 300;

/**
 * GitHub lists at most this many commits of a pull request, oldest first
 * (`GET /pulls/{n}/commits`). It will not list the rest. When the head is
 * not among them, a comment or a run after the last one listed has no commit
 * to be followed from, and is not known.
 */
export const MOST_LISTED_COMMITS = 250;

const isBot = (user) => user?.type === "Bot" || /\[bot\]$/.test(user?.login ?? "");

/**
 * The lines a file's patch changes, numbered as in the file before it: those
 * it removes or rewrites, and those that new lines were put after where
 * nothing was taken out (0 for the top of the file). `patch` is a file's
 * diff as GitHub's API gives it.
 */
export function changedLines(patch) {
  const removed = [];
  const after = [];
  let old = 0;
  // Lines added straight after lines removed rewrite those: they are where those were.
  let rewriting = false;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk) {
      // A hunk that removes nothing names the line it adds after.
      old = Number(hunk[2] === "0" ? Number(hunk[1]) + 1 : hunk[1]);
      rewriting = false;
      continue;
    }
    if (line.startsWith("-")) {
      removed.push(old++);
      rewriting = true;
    } else if (line.startsWith("+")) {
      if (!rewriting) after.push(old - 1);
    } else if (line.startsWith(" ")) {
      old += 1;
      rewriting = false;
    }
  }
  return { removed, after };
}

/**
 * Whether a comparison's file changed lines `from` to `to` or within
 * `WINDOW` of them: true or false, or null when it cannot be told (no diff
 * of it was given: too large, or binary). A file deleted changed them all.
 */
export function touches(file, from, to) {
  if (file.status === "removed") return true;
  if (typeof file.patch !== "string") return null;
  const low = Math.max(1, from - WINDOW);
  const high = to + WINDOW;
  const { removed, after } = changedLines(file.patch);
  return removed.some((n) => n >= low && n <= high) || after.some((n) => n >= low - 1 && n <= high);
}

/**
 * What a comparison could not be asked for: the run's or the pull request's
 * share of them was spent, too few GitHub requests were left, or GitHub
 * failed. Unlike a comparison that says nothing can be told (a rebase), what
 * depends on it is left out of the report, and the server keeps what it had.
 */
export const SKIPPED = Symbol("skipped");

/** The file of a comparison that a path at its base is now: the same path, or renamed from it. */
const fileFor = (comparison, path) =>
  comparison.files.find((f) => f.previous_filename === path) ?? comparison.files.find((f) => f.filename === path);

/**
 * What followed a place in the files as they were at a comparison's base,
 * by the comparison to the pull request's head: `changed`, `unchanged`, or
 * `unknown`; `skipped` when the comparison could not be asked for. Not known
 * when GitHub could not compare the two, or the base is no longer in the
 * head's history (a rebase or a force-push left it, or took the head back
 * before it).
 */
export function outcomeAt(comparison, path, from, to) {
  if (comparison === SKIPPED) return "skipped";
  if (!comparison || !Array.isArray(comparison.files)) return "unknown";
  if (comparison.status === "identical") return "unchanged";
  if (comparison.status !== "ahead") return "unknown";
  const file = fileFor(comparison, path);
  if (!file) return comparison.files.length >= COMPARE_FILES ? "unknown" : "unchanged";
  // Moved with no line changed: GitHub gives no diff of it.
  if (typeof file.patch !== "string" && file.status !== "removed" && (file.changes ?? file.additions + file.deletions) === 0) return "unchanged";
  const touched = touches(file, from, to);
  return touched === null ? "unknown" : touched ? "changed" : "unchanged";
}

/**
 * Where lines `from` to `to` of a file at a comparison's base are at its
 * tip: `{ path, from, to }`, or a string when they cannot be followed there:
 * `skipped` or `unknown` as `outcomeAt` says, or `changed` when the
 * comparison removed or rewrote one of those lines, or added lines inside
 * them. A line the hunk only carries is followed: it moves by what was
 * added and removed before it.
 */
export function placeAt(comparison, path, from, to) {
  if (comparison === SKIPPED) return "skipped";
  if (!comparison || !Array.isArray(comparison.files)) return "unknown";
  if (comparison.status === "identical") return { path, from, to };
  if (comparison.status !== "ahead") return "unknown";
  const file = fileFor(comparison, path);
  if (!file) return comparison.files.length >= COMPARE_FILES ? "unknown" : { path, from, to };
  if (file.status === "removed") return "changed";
  if (typeof file.patch !== "string") return (file.changes ?? file.additions + file.deletions) === 0 ? { path: file.filename, from, to } : "unknown";
  let shift = 0;
  // While walking a hunk that reaches these lines: the next old line number, and whether added lines rewrite a line just removed.
  let old = 0;
  let inHunk = false;
  let rewriting = false;
  for (const line of file.patch.split("\n")) {
    if (line.startsWith("\\")) continue;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      const [a, b, c, d] = [Number(hunk[1]), hunk[2] === undefined ? 1 : Number(hunk[2]), Number(hunk[3]), hunk[4] === undefined ? 1 : Number(hunk[4])];
      // Entirely above these lines. Where lines below it are now: the new side already includes every hunk above.
      const endsBefore = b === 0 ? a < from : a + b - 1 < from;
      if (endsBefore) {
        shift = (d === 0 ? c + 1 : c + d) - (b === 0 ? a + 1 : a + b);
        inHunk = false;
        continue;
      }
      // A hunk that removes nothing adds after line `a`: inside these lines, or past them.
      if (b === 0) {
        if (from <= a && a < to) return "changed";
        break;
      }
      if (a > to) break;
      old = a;
      inHunk = true;
      rewriting = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("-")) {
      if (old >= from && old <= to) return "changed";
      if (old < from) shift -= 1;
      else break;
      old += 1;
      rewriting = true;
      continue;
    }
    if (line.startsWith("+")) {
      if (!rewriting) {
        // Added after `old - 1`, where nothing was removed: inside these lines, or below them when that line is.
        const after = old - 1;
        if (from <= after && after < to) return "changed";
        if (after < from) shift += 1;
        else break;
      } else if (old - 1 < from) {
        // In place of a line removed above these: that removal's shift, given back, and one more for each further line.
        shift += 1;
      } else break;
      continue;
    }
    if (line.startsWith(" ")) {
      if (old > to) break;
      old += 1;
      rewriting = false;
    }
  }
  return { path: file.filename, from: from + shift, to: to + shift };
}

/** Whether a commit is `login`'s own: made as it, or co-authored by it (a committable suggestion applied). */
export function madeBy(commit, login) {
  if (commit.author?.login === login || commit.committer?.login === login) return true;
  const message = commit.commit?.message ?? "";
  const escaped = login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^co-authored-by:\\s*${escaped}\\s*<`, "im").test(message) || message.toLowerCase().includes(`+${login.toLowerCase()}@users.noreply`);
}

const committedAt = (commit) => Date.parse(commit.commit?.committer?.date ?? commit.commit?.author?.date ?? "");

/**
 * What followed the pull request's review: of each reviewer's comments on
 * the diff that start a thread (`review_outcomes`, by login, the author's
 * left out), and of the local review runs' findings the server named
 * (`run_outcomes`, by the run's key). `data` is what `readPull` read;
 * `runs` is what `GET /prs/findings` answered. `budget.left` is how many
 * comparisons this run may still ask for, and is taken from; a refusal is
 * said once a run, through `log`, and asks for no more.
 *
 * A comment is compared from the last commit the pull request had when it
 * could be seen (its review submitted), its lines followed there from the
 * commit it was made on; a run from the last commit made before it ran;
 * both to the head. A bot's comment whose window first changed in a commit
 * the bot made, or co-authored, after it was an applied suggestion.
 *
 * A reviewer or run any of whose comparisons could not be asked for is left
 * out, as is `review_outcomes` with more reviewers than the server takes:
 * the server then keeps what it had of them.
 */
export async function reviewOutcomes(api, repo, data, runs = [], budget = { left: MOST_COMPARES_IN_A_RUN }, log = () => {}) {
  const { pull, comments = [], commits = [], reviews = [] } = data;
  const head = pull.head?.sha;
  const author = pull.user?.login;
  const compared = new Map();
  let asked = 0;
  const compare = async (base, tip) => {
    if (!base || !tip) return null;
    const key = `${base}...${tip}`;
    if (compared.has(key)) return compared.get(key);
    if (asked >= MOST_COMPARES || budget.left <= 0) return SKIPPED;
    if (api.remaining !== undefined && api.remaining < RATE_FLOOR) {
      budget.left = 0;
      return SKIPPED;
    }
    asked += 1;
    budget.left -= 1;
    const found = await api.request("GET", `/repos/${repo}/compare/${key}`).catch((err) => {
      // A commit GitHub no longer has is one nothing can be told of; anything else is this moment's.
      if (err?.status === 404 || err?.status === 422) return null;
      if (err?.status === 403 || err?.status === 429) {
        budget.left = 0;
        if (!budget.warned) {
          budget.warned = true;
          const said = String(err.message ?? err).split("\n")[0];
          log(
            err.rateLimited || err.status === 429
              ? `::warning title=Sessionly::What followed review is left as it was for the rest of this run: GitHub's rate limit was reached (${said}).`
              : `::warning title=Sessionly::What followed review is left as it was: GitHub would not compare commits (${said}). Give the job contents: read.`,
          );
        }
      }
      return SKIPPED;
    });
    compared.set(key, found);
    return found;
  };

  // When each review was submitted: its comments could be seen from then.
  const submitted = new Map(reviews.filter((r) => r.id != null && r.submitted_at).map((r) => [r.id, Date.parse(r.submitted_at)]));
  // The list stops at MOST_LISTED_COMMITS, oldest first. Past the last one listed, with the head not among
  // them, a commit the review came after may be missing: there is then no commit to follow it from.
  const historyEnds = commits.at(-1);
  const listedThrough = historyEnds ? committedAt(historyEnds) : NaN;
  const truncated = commits.length >= MOST_LISTED_COMMITS && !!head && historyEnds?.sha !== head;
  const afterListed = (time) => truncated && !(time <= listedThrough);
  const counted = new Map();
  const skipped = new Set();
  for (const comment of comments) {
    const login = comment.user?.login ?? "unknown";
    if (comment.in_reply_to_id != null || login === author || !comment.created_at) continue;
    if (!counted.has(login)) counted.set(login, { changed: 0, applied: 0, unchanged: 0, unknown: 0 });
    const counts = counted.get(login);
    const line = comment.original_line ?? null;
    // On a line of the file as it was before the pull request, or on no line (the whole file): not placed.
    if (line == null || comment.side === "LEFT" || comment.start_side === "LEFT" || !comment.path) {
      counts.unknown += 1;
      continue;
    }
    const seen = Math.max(Date.parse(comment.created_at), submitted.get(comment.pull_request_review_id) ?? -Infinity);
    if (afterListed(seen)) {
      counts.unknown += 1;
      continue;
    }
    // Commits pushed before it could be seen came before it, not after: it is followed from the last of them.
    let base = comment.original_commit_id;
    let place = { path: comment.path, from: comment.original_start_line ?? line, to: line };
    const at = commits.findIndex((c) => c.sha === base);
    const before = at < 0 ? undefined : commits.slice(at + 1).filter((c) => committedAt(c) <= seen).at(-1)?.sha;
    if (before) {
      const moved = placeAt(await compare(base, before), place.path, place.from, place.to);
      if (moved === "skipped") {
        skipped.add(login);
        continue;
      }
      if (typeof moved === "string") {
        // Changed before it could be seen: about other lines than those there now.
        counts.unknown += 1;
        continue;
      }
      [base, place] = [before, moved];
    }
    let outcome = outcomeAt(await compare(base, head), place.path, place.from, place.to);
    if (outcome === "changed" && isBot(comment.user)) {
      // The bot's own commits after it, until one changed it, or another's did first.
      for (const commit of commits) {
        if (!(committedAt(commit) > seen) || !madeBy(commit, login)) continue;
        const parent = commit.parents?.[0]?.sha;
        const earlier = parent === base ? "unchanged" : outcomeAt(await compare(base, parent), place.path, place.from, place.to);
        if (earlier === "skipped") outcome = "skipped";
        if (earlier !== "unchanged") break;
        const then = outcomeAt(await compare(base, commit.sha), place.path, place.from, place.to);
        if (then === "skipped" || then === "changed") outcome = then === "changed" ? "applied" : then;
        if (then !== "unchanged") break;
      }
    }
    if (outcome === "skipped") skipped.add(login);
    else counts[outcome] += 1;
  }
  const review_outcomes = Object.fromEntries([...counted].filter(([login]) => !skipped.has(login)));

  const run_outcomes = {};
  for (const run of runs) {
    const counts = { changed: 0, unchanged: 0, unknown: 0 };
    const ran = Date.parse(run.at ?? "");
    if (afterListed(ran)) {
      for (const at of run.locations ?? []) counts.unknown += 1;
      run_outcomes[run.key] = counts;
      continue;
    }
    const base = Number.isNaN(ran) ? undefined : commits.filter((c) => committedAt(c) <= ran).at(-1)?.sha;
    const comparison = base ? await compare(base, head) : null;
    if (comparison === SKIPPED) continue;
    for (const at of run.locations ?? []) counts[outcomeAt(comparison, at.path, at.line, at.line)] += 1;
    run_outcomes[run.key] = counts;
  }
  return Object.keys(review_outcomes).length > MAX_OUTCOMES ? { run_outcomes } : { review_outcomes, run_outcomes };
}
