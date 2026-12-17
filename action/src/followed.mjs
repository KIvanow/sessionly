// What followed review: for each comment on the diff that starts a thread,
// and each finding of the pull request's local review runs, whether a later
// commit of the pull request changed a line near the one it is on. A proxy:
// the code there changed, not that the comment was right. Nothing a comment
// or a finding says is read here, and only counts are sent.

/** How many lines either side of the one a comment or finding is on count as near it. */
export const WINDOW = 3;

/**
 * No more comparisons than this are asked of GitHub for one pull request,
 * nor in one run: a pull request is compared from each commit it was
 * commented on, usually one a round. What is left over is not known.
 */
export const MOST_COMPARES = 20;
export const MOST_COMPARES_IN_A_RUN = 300;

/** GitHub lists no more files than this in a comparison: one not among them may still have changed. */
const COMPARE_FILES = 300;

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
 * What followed a place in the files as they were at a comparison's base,
 * by the comparison to the pull request's head: `changed`, `unchanged`, or
 * `unknown`. Not known when GitHub could not compare the two, or the base
 * is no longer behind the head (a rebase or a force-push left it).
 */
export function outcomeAt(comparison, path, from, to) {
  if (!comparison || !Array.isArray(comparison.files)) return "unknown";
  if (comparison.status === "identical" || comparison.status === "behind") return "unchanged";
  if (comparison.status !== "ahead") return "unknown";
  const file = comparison.files.find((f) => f.previous_filename === path) ?? comparison.files.find((f) => f.filename === path);
  if (!file) return comparison.files.length >= COMPARE_FILES ? "unknown" : "unchanged";
  const touched = touches(file, from, to);
  return touched === null ? "unknown" : touched ? "changed" : "unchanged";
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
 * comparisons this run may still ask for, and is taken from; `budget.warned`
 * is set once a refusal is said, through `log`, so it is said once a run.
 *
 * A comment is compared from the commit it was made on, a run from the
 * last commit of the pull request made before it ran; both to the head. A
 * comment whose change came first in a commit the bot itself made, after
 * it, was an applied suggestion.
 */
export async function reviewOutcomes(api, repo, data, runs = [], budget = { left: MOST_COMPARES_IN_A_RUN }, log = () => {}) {
  const { pull, comments = [], commits = [] } = data;
  const head = pull.head?.sha;
  const author = pull.user?.login;
  const compared = new Map();
  let asked = 0;
  const compare = async (base, tip) => {
    if (!base || !tip) return null;
    const key = `${base}...${tip}`;
    if (compared.has(key)) return compared.get(key);
    if (asked >= MOST_COMPARES || budget.left <= 0) return null;
    asked += 1;
    budget.left -= 1;
    const found = await api.request("GET", `/repos/${repo}/compare/${key}`).catch((err) => {
      // The job's token may not read the repository's contents: none of it can be compared.
      if (err?.status === 403 && !budget.warned) {
        budget.warned = true;
        log(`::warning title=Sessionly::What followed review is not known: GitHub would not compare commits (${String(err.message ?? err).split("\n")[0]}). Give the job contents: read.`);
      }
      return null;
    });
    compared.set(key, found);
    return found;
  };

  const review_outcomes = {};
  for (const comment of comments) {
    const login = comment.user?.login ?? "unknown";
    if (comment.in_reply_to_id != null || login === author || !comment.created_at) continue;
    const counts = (review_outcomes[login] ??= { changed: 0, applied: 0, unchanged: 0, unknown: 0 });
    const line = comment.original_line ?? null;
    // On a line of the file as it was before the pull request, or on no line (the whole file): not placed.
    if (line == null || comment.side === "LEFT" || !comment.path) {
      counts.unknown += 1;
      continue;
    }
    const from = comment.original_start_line ?? line;
    const base = comment.original_commit_id;
    const outcome = outcomeAt(await compare(base, head), comment.path, from, line);
    if (outcome !== "changed" || !isBot(comment.user)) {
      counts[outcome] += 1;
      continue;
    }
    // The bot's own commit after it, the first that changed it.
    let applied = false;
    for (const commit of commits) {
      if (!(committedAt(commit) > Date.parse(comment.created_at)) || !madeBy(commit, login)) continue;
      const parent = commit.parents?.[0]?.sha;
      const before = parent === base ? "unchanged" : outcomeAt(await compare(base, parent), comment.path, from, line);
      if (before !== "unchanged") break;
      applied = outcomeAt(await compare(base, commit.sha), comment.path, from, line) === "changed";
      break;
    }
    counts[applied ? "applied" : "changed"] += 1;
  }

  const run_outcomes = {};
  for (const run of runs) {
    const counts = { changed: 0, unchanged: 0, unknown: 0 };
    run_outcomes[run.key] = counts;
    const ran = Date.parse(run.at ?? "");
    const base = Number.isNaN(ran) ? undefined : commits.filter((c) => committedAt(c) <= ran).at(-1)?.sha;
    const comparison = base ? await compare(base, head) : null;
    for (const at of run.locations ?? []) counts[outcomeAt(comparison, at.path, at.line, at.line)] += 1;
  }
  return { review_outcomes, run_outcomes };
}
