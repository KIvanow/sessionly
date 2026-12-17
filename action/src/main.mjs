// Entry point: read the pull request from GitHub, send the report to the
// Sessionly server, and show what it answers.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { branchFor, filesAt, github, listPulls, readPull, writeComment } from "./github.mjs";
import { fileHashes, ignoring } from "./lines.mjs";
import { gitIn } from "./history.mjs";
import { ciOptions, ciReading, reportCi, runCi, runWorkflowRun } from "./ci.mjs";
import { RATE_FLOOR, runOutcomes, TRIES, waitOf } from "./outcomes.mjs";
import { policyOnce } from "./policy.mjs";
import { fromBefore, oneLine } from "./said.mjs";
import { MOST_COMPARES_IN_A_RUN, reviewOutcomes } from "./followed.mjs";
import { buildReport, isSha, MARKER, render, renderAfterMerge, renderMany, renderOutcomes } from "./report.mjs";

const on = (value) => /^(true|yes|on|1)$/i.test((value ?? "").trim());

/** What prompted this run, in the words the server stores. */
export function eventName(name, action) {
  if (name === "pull_request" || name === "pull_request_target") return action ?? "unknown";
  if (name === "pull_request_review") return "review";
  if (name === "pull_request_review_comment") return "review_comment";
  return name === "workflow_dispatch" ? "manual" : (name ?? "unknown");
}

/**
 * No more pull requests than this are reported in one run. Each takes six
 * requests to GitHub, eight with `backfill`, and a workflow's token is
 * allowed a thousand an hour. Comparing commits for what followed review
 * takes more, at most 300 in a run (`MOST_COMPARES_IN_A_RUN`), and none
 * once fewer than `RATE_FLOOR` are left.
 */
export const MOST_AT_ONCE = 100;

/** How far back `pr-number: all` goes when `since` does not say. */
const SINCE_DAYS = 90;

/**
 * Which pull requests the `pr-number` input asks for: one (`7`), those
 * numbered from one to another (`20-60`), or the latest (`all`). Null if it
 * is none of these.
 */
export function wanted(input) {
  const text = String(input ?? "").trim().toLowerCase();
  if (text === "all") return { all: true };
  const range = /^(\d+)\s*-\s*(\d+)$/.exec(text);
  if (range) {
    const [from, to] = [Number(range[1]), Number(range[2])];
    // Beyond what a number holds exactly, one less is the same number again.
    return from >= 1 && from <= to && Number.isSafeInteger(to) ? { from, to } : null;
  }
  const number = Number(text);
  return text !== "" && Number.isSafeInteger(number) && number >= 1 ? { number } : null;
}

/**
 * What a pull request looked like when it was opened: its commits up to
 * then, and the files they changed. Null if nothing was pushed since, or if
 * the commits no longer say (a rebase gives them all a later date).
 */
export async function whenOpened(api, repo, { pull, commits }) {
  const opened = Date.parse(pull.created_at) + 60_000;
  const before = commits.filter((c) => Date.parse(c.commit?.committer?.date ?? "") <= opened);
  const last = before.at(-1);
  if (!last || !pull.base?.sha || last.sha === commits.at(-1)?.sha) return null;
  const compared = await api.request("GET", `/repos/${repo}/compare/${pull.base.sha}...${last.sha}`);
  return Array.isArray(compared?.files) ? { commits: before, files: compared.files } : null;
}

/** Send a report; returns what the server answers: its attribution, and the heads of it whose CI is still pending (`ci_pending`). */
export async function send(url, token, report) {
  const response = await fetch(`${url.replace(/\/+$/, "")}/api/v1/prs`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "sessionly-action" },
    body: JSON.stringify(report),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(`the Sessionly server answered ${response.status}: ${body.error ?? "no reason given"}`), { status: response.status });
  }
  return body;
}

/** Ask the server something, or tell it; what it answers. A refusal is an error with its status. */
export async function ask(url, token, method, path, body) {
  const response = await fetch(`${url.replace(/\/+$/, "")}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "sessionly-action" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(`the Sessionly server answered ${response.status}: ${answer.error ?? "no reason given"}`), {
      status: response.status,
      retryAfter: response.headers.get("retry-after"),
    });
  }
  return answer;
}

/**
 * No more files than this are read from GitHub in one run of counting after
 * merging. They are asked for fifty at a time, so this is four hundred
 * requests of the thousand a workflow's token is allowed in an hour, and one
 * pull request, of five thousand files at most, is a hundred. The pull
 * requests left over are still due at the next run.
 */
export const MOST_FILES = 20_000;

/**
 * Count merged pull requests' agent lines again on the branch they were
 * merged into, 7 and 30 days after: the server says which are due and which
 * files to read, the files are read as they are on that branch now, and
 * their lines go back as hashes. A scheduled run does this, and so does the
 * `after-merge` input. Nothing is written on any pull request.
 */
async function runAfterMerge(env, { api, server, repo, host, log, url }) {
  const name = `${host}/${repo}`;
  let due;
  try {
    due = (await server("GET", `/prs/due?repo=${encodeURIComponent(name)}`)).due;
  } catch (err) {
    // A server from before this has no such address, and tells a ci token so.
    if (fromBefore(err)) {
      throw new Error(`the Sessionly server does not count pull requests after merging (${err.message}): it is from before that, and needs updating`);
    }
    if (err.status === 403) throw new Error(`the Sessionly server would not say which merged pull requests are due (${err.message}): the token needs the ci or admin role`);
    throw err;
  }
  if (!Array.isArray(due)) throw new Error("the Sessionly server did not say which pull requests are due");
  const counted = [];
  const failed = [];
  let left = MOST_FILES;
  let later = 0;
  // The same branch, at the same commit, for many of them.
  const branches = new Map();
  for (const pull of due) {
    // The first is read however many files it has: otherwise it would never be.
    if (pull.paths.length > left && left < MOST_FILES) {
      later += 1;
      continue;
    }
    left -= pull.paths.length;
    try {
      const asked = pull.base_ref ?? "";
      if (!branches.has(asked)) branches.set(asked, await branchFor(api, repo, pull.base_ref));
      // Every file at the one commit the branch was at when it was first looked at.
      const { branch, sha } = branches.get(asked);
      const texts = await filesAt(api, repo, sha, pull.paths);
      const files = pull.paths.map((path) => ({ path, hashes: texts.get(path) == null ? [] : fileHashes(texts.get(path)) }));
      // Which ages these were read for: one reached since is asked for at the next run.
      const { stored } = await server("PUT", "/prs/after-merge", { repo: name, number: pull.number, checkpoints: pull.checkpoints, files });
      for (const row of stored ?? []) {
        counted.push({ number: pull.number, branch, ...row });
        const days = row.checkpoint === "7d" ? 7 : 30;
        log(`#${pull.number}: ${row.surviving} of ${row.agent_lines} agent lines are still on ${branch}, ${days} days after it was merged.`);
      }
    } catch (err) {
      const why = oneLine(err);
      // What the server says of one count is about that one. Anything else, from it or from GitHub, the next would meet too.
      const aboutThisOne = err.status === 422 || err.status === 404 || err.status === 400 || err.status === 413;
      if (!aboutThisOne) throw new Error(`${why}: #${pull.number} and the ones after it were not counted`);
      failed.push(pull.number);
      log(`::warning title=Sessionly::#${pull.number} could not be counted (${why}). It is tried again at the next run.`);
    }
  }
  if (later > 0) {
    log(`::warning title=Sessionly::${later} more pull ${later === 1 ? "request is" : "requests are"} due and left for the next run: at most ${MOST_FILES} files are read at once.`);
  }
  const pulls = new Set(counted.map((row) => row.number)).size;
  log(`Counted ${pulls === 0 ? "no" : pulls} merged pull ${pulls === 1 ? "request" : "requests"} of ${repo} again.`);
  if (on(env.SESSIONLY_SUMMARY ?? "true") && env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${renderAfterMerge(counted, url, failed)}\n`);
  }
  if (failed.length > 0) {
    throw new Error(`${failed.length} merged pull requests could not be counted: ${failed.map((n) => `#${n}`).join(", ")}`);
  }
  return { counted, later };
}

/** The longest a run waits before it reports a pull request again, whatever `settle-seconds` says. */
export const SETTLE_AT_MOST = 900;

/**
 * How long to wait after a pull request is opened before its figures are
 * written on it, in milliseconds. An agent that opens a pull request is still
 * in the turn that wrote it, and its lines reach the server when the turn
 * ends: read at once, they are not there yet. Nothing when the input is not
 * set.
 */
export function settleOf(env) {
  const text = (env.SESSIONLY_SETTLE_SECONDS ?? "").trim();
  if (text === "") return 0;
  const seconds = Number(text);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`the settle-seconds input is not a number of seconds: ${text}`);
  return Math.min(seconds, SETTLE_AT_MOST) * 1000;
}

/** Whether GitHub would take no more requests of this run for now: the next one would be answered the same. */
const outOfRequests = (err) => err?.rateLimited === true || /GitHub answered (403|429) to .*rate limit/i.test(oneLine(err));

/** No more comments than this are brought up to date in one scheduled run: each takes a request to GitHub for its comments and one to rewrite it. */
export const MOST_REFRESHED = 20;

// The pause before the server is told of a comment again, and the longest one where it says how long (when busy).
const TOLD_AGAIN_AFTER = 2000;
const TOLD_AGAIN_AT_MOST = 60_000;

/**
 * Tell the server what became of a pull request's comment: written from
 * figures as of `asOf` (a time the server gave with them), or not there. It
 * goes by this when it names the ones whose comment is behind
 * (`GET /prs/stale`). Never in the way of the run: a server from before this
 * has no such address. One that does not answer, or is busy, is asked twice
 * more after a pause (as long as it says, a minute at most), since a comment
 * it was never told of is one it never names: said as a warning then.
 */
async function commented(server, log, repo, number, written, asOf, wait) {
  try {
    await asked(server, wait, "PUT", "/prs/comment", { repo, number, written, ...(asOf ? { as_of: asOf } : {}) });
  } catch (err) {
    if (fromBefore(err)) return;
    log(`::warning title=Sessionly::Sessionly was not told of the comment on #${number} (${oneLine(err)}): a scheduled run may not bring it up to date before the pull request is reported again.`);
  }
}

/** Ask the server of a comment, twice more after a pause where it does not answer or is busy: as long as it says, a minute at most. */
async function asked(server, wait, method, path, body) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await server(method, path, body);
    } catch (err) {
      if (tries >= TRIES || fromBefore(err) || (err?.status !== 429 && err?.status >= 400 && err.status < 500)) throw err;
      const pause = err?.status === 429 ? Math.min(waitOf(err.retryAfter), TOLD_AGAIN_AT_MOST) : TOLD_AGAIN_AFTER;
      await (wait ?? ((ms) => new Promise((done) => setTimeout(done, ms))))(pause);
    }
  }
}

/**
 * Bring the comments of pull requests up to date: the server says which have
 * one that no longer says what it has (a session's lines arrived after it
 * was written, or a report wrote no comment), with the figures as they are,
 * and each comment is rewritten from those. Nothing is reported again: what
 * the pull request is, the server has from the job that reports it, with
 * that job's inputs. Only a comment that is there: where there is none, the
 * server is told, and does not name the pull request again. A scheduled run
 * does this, unless `comment` is off. A server from before this is not
 * asked twice. It fails nothing: a problem is said as a warning, and what
 * the run did besides stands.
 */
async function runRefresh(env, deps) {
  // Never in the way of the run: what else it did stands, and the comments are named again at the next one.
  try {
    return await refresh(env, deps);
  } catch (err) {
    deps.log(`::warning title=Sessionly::Comments were not brought up to date (${oneLine(err)}). They are at the next scheduled run.`);
    return { refreshed: [] };
  }
}

async function refresh(env, { api, server, repo, host, log, url, wait }) {
  if (!on(env.SESSIONLY_COMMENT ?? "true")) return { refreshed: [] };
  const name = `${host}/${repo}`;
  let stale;
  try {
    stale = (await asked(server, wait, "GET", `/prs/stale?repo=${encodeURIComponent(name)}`)).stale;
  } catch (err) {
    // A server from before this has no such address: there is nothing to bring up to date by it.
    if (fromBefore(err)) return { refreshed: [] };
    throw err;
  }
  if (!Array.isArray(stale)) return { refreshed: [] };
  const refreshed = [];
  for (const pull of stale.slice(0, MOST_REFRESHED)) {
    const number = pull?.number;
    if (!Number.isSafeInteger(number) || !pull.attribution?.now) continue;
    // What is left of this hour's requests is for the runs that report: the rest are named again at the next run.
    if (api.remaining !== undefined && api.remaining < RATE_FLOOR) {
      log(`::notice title=Sessionly::GitHub allows this run few more requests for now: the comment of #${number} and of the ones after it are brought up to date at the next scheduled run.`);
      break;
    }
    let comment;
    try {
      const text = render({ event: pull.event, files_without_diff: pull.files_without_diff ?? 0 }, pull.attribution, url);
      comment = await writeComment(api, repo, number, MARKER, text, { asOf: pull.as_of, create: false });
    } catch (err) {
      if (outOfRequests(err)) throw new Error(`GitHub allows this run no more requests for now (${oneLine(err)}): the comment of #${number} and of the ones after it were not brought up to date`);
      if (err.status === 403 && /not accessible by integration/i.test(oneLine(err))) {
        // The job may not write, and the rest would be answered the same: said once. They are named again at the next run.
        log(
          `::notice title=Sessionly::The figures of #${number} changed since its comment was written, and the comment could not be brought up to date (${oneLine(err)}). ` +
            "Give the scheduled job `pull-requests: write`, or set `comment: false` there.",
        );
        break;
      }
      // This one only: it is named again at the next run.
      log(`::warning title=Sessionly::The comment of #${number} could not be brought up to date (${oneLine(err)}).`);
      continue;
    }
    // One written from later figures than these says itself when they were: the server was not told, or not yet.
    await commented(server, log, name, number, comment.did !== "none", comment.did === "later" ? comment.asOf : pull.as_of, wait);
    if (comment.did === "written") refreshed.push(number);
  }
  if (refreshed.length > 0) {
    log(`Brought the ${refreshed.length === 1 ? "comment" : "comments"} of ${refreshed.length} pull ${refreshed.length === 1 ? "request" : "requests"} of ${repo} up to date, whose figures changed since: ${refreshed.map((n) => `#${n}`).join(", ")}.`);
  }
  return { refreshed };
}

/**
 * One run. `env` is the process environment; `api`, `deliver` and `server`
 * can be replaced, which is how the tests run it without a network.
 */
export async function run(env, { api, deliver = send, server, log = console.log, git, wait, now = Date.now } = {}) {
  const need = (name, what) => {
    if (!env[name]) throw new Error(`${what} is missing`);
    return env[name];
  };
  const url = need("SESSIONLY_URL", "the url input");
  const token = need("SESSIONLY_TOKEN", "the token input");
  const repo = need("GITHUB_REPOSITORY", "GITHUB_REPOSITORY");
  // Read before anything is sent, so that one that is no number stops the run at once, whatever started it.
  const settleFor = settleOf(env);
  // A run started by a schedule that names no pull request has none to report: it is for the
  // merged ones that are due. One that names some (`pr-number: all`, each night) reports those, as before.
  const numbered = (env.SESSIONLY_PR_NUMBER ?? "").trim() !== "";
  if (on(env.SESSIONLY_AFTER_MERGE) && numbered) {
    throw new Error("the after-merge and pr-number inputs are both set: a run reports pull requests or counts merged ones again, not both. Use two steps.");
  }
  const host = new URL(env.GITHUB_SERVER_URL || "https://github.com").host;
  if (on(env.SESSIONLY_AFTER_MERGE) || (env.GITHUB_EVENT_NAME === "schedule" && !numbered)) {
    api ??= github(need("SESSIONLY_GITHUB_TOKEN", "the github-token input"), env.GITHUB_API_URL || undefined, env.GITHUB_GRAPHQL_URL || undefined);
    server ??= (method, path, body) => ask(url, token, method, path, body);
    // What the organisation sets for every repository, asked when later commits or CI are read.
    const policy = policyOnce(server, env, log, wait);
    // All three, each whatever the others do: a count that fails does not
    // keep later commits from being read, nor CI, nor the other way round.
    // The first failure is the run's; the others are said.
    let counts = { counted: [], later: 0 };
    let failure;
    try {
      counts = await runAfterMerge(env, { api, server, repo, host, log, url });
    } catch (err) {
      failure = err;
    }
    let outcomes;
    if (on(env.SESSIONLY_OUTCOMES ?? "true")) {
      try {
        git ??= gitIn(env.GITHUB_WORKSPACE || process.cwd(), spawnSync);
        const summary = (stored) => {
          if (on(env.SESSIONLY_SUMMARY ?? "true") && env.GITHUB_STEP_SUMMARY && stored.length > 0) {
            appendFileSync(env.GITHUB_STEP_SUMMARY, `${renderOutcomes(stored, url)}\n`);
          }
        };
        try {
          outcomes = await runOutcomes(env, { api, server, repo, host, log, git, policy });
        } catch (err) {
          // Some branches were read before one could not be: what they changed is shown.
          summary(err.stored ?? []);
          throw err;
        }
        summary(outcomes.stored);
      } catch (err) {
        const why = err.stored ? String(err.message) : `later commits were not read: ${err.message ?? err}`;
        if (failure) log(`::warning title=Sessionly::${oneLine(why)}`);
        failure ??= Object.assign(new Error(why), { status: err.status, policyUnread: err.policyUnread });
      }
    }
    // And the CI of heads still pending and of merge commits not known yet: no checkout needed.
    let ci;
    if (on(env.SESSIONLY_CI ?? "true")) {
      try {
        ci = await runCi(env, { api, server, repo, host, log, wait, policy });
      } catch (err) {
        const why = `CI was not read: ${err.message ?? err}`;
        // The policy not read is said once, by the first part it stopped.
        if (failure && !(err.policyUnread && failure.policyUnread)) log(`::warning title=Sessionly::${oneLine(why)}`);
        failure ??= Object.assign(new Error(why), { status: err.status, policyUnread: err.policyUnread });
      }
    }
    // And the comments that are behind what the server has: a session's lines arrived after they
    // were written, and nothing has written them again. Only a run started by a schedule.
    let refreshed = [];
    if (env.GITHUB_EVENT_NAME === "schedule") ({ refreshed } = await runRefresh(env, { api, server, repo, host, log, url, wait }));
    if (failure) throw failure;
    return { ...counts, outcomes, ci, refreshed };
  }
  // A workflow of the repository's own CI finished: what it made of the
  // commit is sent for the pull requests the commit is in. Nothing is reported.
  if (env.GITHUB_EVENT_NAME === "workflow_run" && !numbered) {
    const payload = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : {};
    if (!on(env.SESSIONLY_CI ?? "true")) {
      log("CI is not read (ci: false), and a workflow_run event reports no pull request: nothing to do.");
      return { ci: null };
    }
    api ??= github(need("SESSIONLY_GITHUB_TOKEN", "the github-token input"), env.GITHUB_API_URL || undefined, env.GITHUB_GRAPHQL_URL || undefined);
    server ??= (method, path, body) => ask(url, token, method, path, body);
    return { ci: await runWorkflowRun(env, payload, { api, server, repo, host, log, wait, policy: policyOnce(server, env, log, wait) }) };
  }
  const ignored = ignoring(env.SESSIONLY_IGNORE ?? "");
  const otherNames = (env.SESSIONLY_OTHER_NAMES ?? "").split(/[\n,]/).map((name) => name.trim()).filter(Boolean);
  const named = (report) => {
    if (otherNames.length > 0) report.aliases = otherNames.map((name) => `${host}/${name}`);
    return report;
  };
  /** Send a report. A failure is marked as the server's, which a run of several goes by. */
  const sendTo = async (report) => {
    try {
      return await deliver(url, token, report);
    } catch (err) {
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { sending: true });
    }
  };
  // What followed review, said with each report and never in its way. What cannot be read is left
  // out, and the server keeps what an earlier report said of it.
  const budget = { left: MOST_COMPARES_IN_A_RUN };
  const followedOf = async (number, data) => {
    let runs = [];
    let runsKnown = true;
    try {
      const asked = await server("GET", `/prs/findings?repo=${encodeURIComponent(`${host}/${repo}`)}&number=${number}`);
      runs = Array.isArray(asked?.runs) ? asked.runs : [];
    } catch (err) {
      // A server from before this has no such address: it knows of no finding's place.
      if (!fromBefore(err)) {
        runsKnown = false;
        log(`Where the local review runs' findings point could not be asked for (${oneLine(err)}): what followed them is left as it was.`);
      }
    }
    try {
      const { run_outcomes, ...rest } = await reviewOutcomes(api, repo, data, runs, budget, log);
      return runsKnown ? { ...rest, run_outcomes } : rest;
    } catch (err) {
      log(`What followed review could not be read (${oneLine(err)}): it is left as it was.`);
      return {};
    }
  };
  /** Read one pull request and report it; what was read comes back with what the server answered. */
  const reportOne = async (number, event, { again = false } = {}) => {
    const data = await readPull(api, repo, number);
    // An event that depends on what was read is given as a function of it.
    if (typeof event === "function") event = event(data);
    // Not for one this run has reported already (`again`): what it was when it was opened is with
    // the server, and sent once more it would stand as what it is now if the report after it failed.
    if (on(env.SESSIONLY_BACKFILL) && !again) {
      const then = await whenOpened(api, repo, data);
      if (then) {
        // As it was before any review: the server keeps the lines of the first
        // report it gets, and takes the rest from the latest, which is the one
        // that follows. It says nothing of reviews and comments, so that those
        // the server has stay; nor whose feedback its rounds followed, so that
        // none are taken to be known if the report that follows fails. Its
        // head is the one it had then (the last commit before it was opened),
        // not the one it has now: the server keeps the lines new at each.
        const { feedback, feedback_total, review_round_authors, head_sha, ...opened } = buildReport({ ...data, ...then, reviews: [], comments: [], conversation: [], event: "opened", host, ignored });
        const thenHead = then.commits.at(-1)?.sha;
        await sendTo(named({ ...opened, ...(isSha(thenHead) ? { head_sha: thenHead } : {}), state: "open", merged_at: null, closed_at: null }));
      }
    }
    const report = named({ ...buildReport({ ...data, event, host, ignored }), ...(await followedOf(number, data)) });
    const answer = await sendTo(report);
    const attribution = answer.attribution;
    log(`Reported ${report.repo}#${number}: ${attribution.now.agent_lines} of ${attribution.now.lines} added lines matched to a coding agent.`);
    return { data, report, attribution, answer };
  };
  const payload = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : {};
  const which = wanted(env.SESSIONLY_PR_NUMBER || payload.pull_request?.number || payload.number);
  if (!which) {
    throw new Error(
      "this run is not about a pull request; set the pr-number input to report one (7), several (20-60) or the latest (all)",
    );
  }
  api ??= github(need("SESSIONLY_GITHUB_TOKEN", "the github-token input"), env.GITHUB_API_URL || undefined);
  server ??= (method, path, body) => ask(url, token, method, path, body);
  // What the organisation sets for every repository: here only what CI counts, asked when CI is read.
  const policy = policyOnce(server, env, log, wait);

  if (which.number === undefined) {
    const many = runMany(env, which, { api, server, repo, host, reportOne, log, url, wait, policy });
    if (env.GITHUB_EVENT_NAME !== "schedule") return many;
    // Each night, say: these reports write no comment, and the ones whose figures they changed are behind.
    // They are brought up to date here, as by a scheduled run that names no pull request.
    let out;
    let failure;
    try {
      out = await many;
    } catch (err) {
      failure = err;
    }
    const { refreshed } = await runRefresh(env, { api, server, repo, host, log, url, wait });
    if (failure) throw failure;
    out = { ...out, refreshed };
    return out;
  }

  const number = which.number;
  const event = eventName(env.GITHUB_EVENT_NAME, payload.action);
  let { data, report, attribution, answer } = await reportOne(number, event);
  const commenting = on(env.SESSIONLY_COMMENT ?? "true");
  /** Write the figures on the pull request, and tell the server which they were. */
  const post = async (text) => {
    // Not over a comment another run wrote from later figures (a push while this one waited): that run says so itself.
    const comment = await writeComment(api, repo, number, MARKER, text, { asOf: answer.reported_at });
    // The server is told when the comment's figures were either way: the other run's word may not have reached it.
    if (comment.did === "later") log("The comment another run wrote from later figures is left as it is.");
    await commented(server, log, report.repo, number, true, comment.did === "later" ? comment.asOf : answer.reported_at, wait);
  };
  // Just opened, and its figures are to be written on it: the agent that opened it is likely still
  // in the turn that wrote it, and its lines reach the server when that ends. The report above
  // keeps the pull request as it was opened, and the comment is written from it at once, so that
  // there is one whatever becomes of this run (stopped while it waits, it has said what it knew, and
  // the scheduled run brings that up to date). After a while the pull request is read and reported
  // again, and the comment says that. If that fails, it stays as the first report had it.
  // Not where waiting can change nothing: no line to match, or every line matched already.
  const unmatched = attribution.now.lines - attribution.now.agent_lines;
  // From when it was opened, not from now: a run that waited for a runner, or is run again days after, waits the less.
  const opened = Date.parse(data.pull.created_at ?? "");
  const since = Number.isFinite(opened) ? Math.max(0, now() - opened) : 0;
  let settle = commenting && event === "opened" && unmatched > 0 ? Math.max(0, settleFor - since) : 0;
  if (settle > 0) {
    try {
      await post(render(report, attribution, url));
    } catch (err) {
      // The job may not write: waiting would bring no comment. It is tried once more below, and said there.
      // Anything else is of this moment, and the comment is written after the wait all the same.
      if (err?.status === 403 && !outOfRequests(err)) settle = 0;
      else log(`The comment could not be written yet (${oneLine(err)}): it is written after the wait.`);
    }
  }
  if (settle > 0) {
    log(`Waiting ${Math.round(settle / 1000)} seconds before the comment is brought up to date: lines an agent wrote reach Sessionly when its turn ends (settle-seconds).`);
    await (wait ?? ((ms) => new Promise((done) => setTimeout(done, ms))))(settle);
    try {
      // Pushed to or closed while this run waited: that is what the report is of, and its comment says what review changed.
      const head = data.pull.head?.sha;
      const after = (read) => (read.pull.state !== "open" ? "closed" : read.pull.head?.sha !== head ? "synchronize" : "settled");
      ({ data, report, attribution, answer } = await reportOne(number, after, { again: true }));
      // Reported by another run meanwhile (a review): the server keeps that as what it was last, and the comment says it so.
      if (typeof answer.event === "string" && answer.event !== report.event) report = { ...report, event: answer.event };
    } catch (err) {
      log(`::warning title=Sessionly::The pull request could not be reported again after waiting (${oneLine(err)}): the figures are as they were when it was opened.`);
    }
  }
  // What CI says of its head, of heads still pending, and of its merge commit: read once the
  // report is in, and never in the way of it. A problem is said, and fails the run only when asked to.
  let ci = null;
  let ciProblem;
  if (on(env.SESSIONLY_CI ?? "true")) {
    try {
      ci = await reportCi(env, { api, server, repo, host, log, wait, policy }, report, answer);
      // Reads that failed were said as they did; they fail the run below only when asked to.
      ciProblem = ci.failed ?? undefined;
    } catch (err) {
      ciProblem = err;
      log(`::warning title=Sessionly::What CI said of this pull request could not be sent (${oneLine(err)}). It is read again at the next scheduled run.`);
    }
  }
  const text = render(report, attribution, url);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `lines=${attribution.now.lines}\nagent-lines=${attribution.now.agent_lines}\n`);
  }
  if (on(env.SESSIONLY_SUMMARY ?? "true") && env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
  }
  // On unless switched off. The report has been sent by now: a comment that
  // cannot be written (the job was not given pull-requests: write) is said,
  // and takes nothing back.
  if (commenting) {
    try {
      await post(text);
    } catch (err) {
      const why = oneLine(err);
      log(
        `::warning title=Sessionly::The figures could not be posted as a comment (${why}). ` +
          "Give the job `pull-requests: write`, or set `comment: false`. They are on the run's summary page.",
      );
    }
  }
  if (ciProblem && on(env.SESSIONLY_FAIL_ON_ERROR)) throw ciProblem;
  return { report, attribution, text, ci };
}

/**
 * Report several pull requests in one run: the latest ones, or those
 * numbered from one to another. For bringing a repository's earlier pull
 * requests up to date, so nothing is written on them: no comment is posted
 * or changed, whatever the `comment` input says. One that cannot be reported
 * is said and the rest go on; the run fails at the end if any did.
 */
async function runMany(env, which, { api, server, repo, host, reportOne, log, url, wait, policy }) {
  let numbers;
  let more = 0;
  // Where the ones left for another run begin.
  let from = which.from;
  if (which.all) {
    const since = env.SESSIONLY_SINCE ? Date.parse(env.SESSIONLY_SINCE) : Date.now() - SINCE_DAYS * 86_400_000;
    if (Number.isNaN(since)) throw new Error(`the since input is not a date: ${env.SESSIONLY_SINCE}`);
    const found = await listPulls(api, repo, since, MOST_AT_ONCE);
    numbers = found.numbers;
    more = found.more;
    // Numbers go by when a pull request was created: none before this one is
    // from `since` on, so the range to go on with keeps to it.
    from = found.lowest;
  } else {
    // The latest first, as `all` has them. A number in between may be an
    // issue's: those are passed over below.
    numbers = [];
    for (let n = which.to; n >= which.from && numbers.length < MOST_AT_ONCE; n -= 1) numbers.push(n);
    more = which.to - which.from + 1 - numbers.length;
  }

  const reported = [];
  const failed = [];
  // Numbers in a range that turned out not to be pull requests.
  let passed = 0;
  // The first one not reported, when GitHub or the server would take no more.
  let stopped;
  let serverSaid;
  // What CI said of each one's head and merge commit, read as for one reported alone, with one
  // reading for all of them (a warning once). A problem with it is apart from the report, which
  // stands: said, and the run's failure only when asked to, after the rest.
  // The reading is made when the first one is reported, with the organisation's policy: none asked for when nothing is.
  const ci = on(env.SESSIONLY_CI ?? "true") ? { reading: null, problems: [] } : null;
  for (const number of numbers) {
    try {
      const { report, attribution, answer } = await reportOne(number, "manual");
      reported.push({ report, attribution });
      if (ci && !ci.unread) {
        try {
          ci.reading ??= ciReading(api, repo, log, ciOptions(env, await policy("checks")), { wait });
          const read = await reportCi(env, { api, server, repo, host, log, wait }, report, answer, ci.reading);
          if (read.failed) ci.problems.push(read.failed);
        } catch (err) {
          ci.problems.push(err);
          // The policy not read: no CI is read for the rest, and that is said once.
          if (err.policyUnread) {
            ci.unread = true;
            log(`::warning title=Sessionly::CI is not read for this run's pull requests: ${oneLine(err)}.`);
          } else log(`::warning title=Sessionly::What CI said of #${number} could not be sent (${oneLine(err)}).`);
        }
      }
    } catch (err) {
      const why = oneLine(err);
      // Issues and pull requests are numbered together.
      if (!which.all && new RegExp(`answered 404 to GET /repos/[^ ]+/pulls/${number}:`).test(why)) {
        passed += 1;
        continue;
      }
      // The server's refusal is about this report only when it says the report
      // is wrong or too large. Anything else (the token, too many requests, no
      // answer at all) the next would meet too, after six more requests to GitHub.
      if (err.sending && ![400, 413, 422].includes(err.status)) {
        stopped = number;
        serverSaid = why;
        log(`::warning title=Sessionly::#${number} could not be sent (${why}), and neither could the ones after it: the run stops here.`);
        break;
      }
      // The ones after it would get the same answer: they are left for a later run.
      if (outOfRequests(err)) {
        stopped = number;
        log(
          `::warning title=Sessionly::GitHub allows this run no more requests for now (${why}). ` +
            `Run again later with pr-number ${from ?? numbers.at(-1)}-${number} for #${number} and the ones before it.`,
        );
        break;
      }
      failed.push(number);
      log(`::warning title=Sessionly::#${number} could not be reported (${why}).`);
    }
  }
  const oldest = numbers.at(-1);
  if (more !== 0 && stopped === undefined) {
    // How many, and where they begin, is not known when GitHub's search would not say.
    const left = more === null ? "More were" : `${more} more ${more === 1 ? "was" : "were"}`;
    const within = from === undefined ? " (a range takes no notice of since: narrow it to stay within that)" : "";
    log(
      `::warning title=Sessionly::${left} left for another run: at most ${MOST_AT_ONCE} are reported at once. ` +
        `Run again with pr-number ${from ?? 1}-${oldest - 1} for the ones before these${within}.`,
    );
  }
  log(`Reported ${reported.length} pull ${reported.length === 1 ? "request" : "requests"} of ${repo}.`);
  if (on(env.SESSIONLY_SUMMARY ?? "true") && env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${renderMany(reported, url, failed)}\n`);
  }
  if (serverSaid !== undefined) {
    throw new Error(`${serverSaid}: #${stopped} and the ones before it were not reported`);
  }
  if (stopped !== undefined) {
    throw new Error(`GitHub allowed no more requests: #${stopped} and the ones before it were not reported`);
  }
  // Every number an issue's is unlikely: a token that cannot see the repository is answered the same.
  if (numbers.length > 0 && passed === numbers.length) {
    throw new Error(
      `none of #${which.from} to #${which.to} is a pull request the github-token can read: GitHub answered 404 to each. ` +
        "In a private repository that is also what a token without access to it is told.",
    );
  }
  if (failed.length > 0) {
    throw new Error(`${failed.length} of ${numbers.length} pull requests could not be reported: ${failed.map((n) => `#${n}`).join(", ")}`);
  }
  if (ci?.unread && on(env.SESSIONLY_FAIL_ON_ERROR)) {
    throw new Error(`${reported.length} pull requests were reported, and CI was read for none of them: ${oneLine(ci.problems.find((p) => p.policyUnread))}`);
  }
  if (ci && ci.problems.length > 0 && on(env.SESSIONLY_FAIL_ON_ERROR)) {
    throw new Error(`${reported.length} pull requests were reported, and what CI said of ${ci.problems.length === 1 ? "one" : `${ci.problems.length} of them`} could not be read or sent: ${oneLine(ci.problems[0])}`);
  }
  return { reported, more };
}

// Run when started by the Action, not when imported by a test.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run(process.env).catch((err) => {
    // A problem with the report should not block anyone's pull request.
    const fail = on(process.env.SESSIONLY_FAIL_ON_ERROR);
    console.log(`::${fail ? "error" : "warning"} title=Sessionly::${oneLine(err)}`);
    process.exitCode = fail ? 1 : 0;
  });
}
