import assert from "node:assert/strict";
import { test } from "node:test";
import { changedLines, madeBy, MAX_OUTCOMES, MOST_COMPARES, MOST_LISTED_COMMITS, outcomeAt, placeAt, reviewOutcomes, SKIPPED, touches } from "../src/followed.mjs";

const sha = (n) => String(n).padStart(40, "0");
const at = (minute) => `2026-11-10T10:${String(minute).padStart(2, "0")}:00Z`;

// Line 20 of a.ts rewritten, and two lines put in after line 40.
const PATCH = ["@@ -18,5 +18,5 @@", " a", " b", "-old", "+new", " c", " d", "@@ -40,0 +41,2 @@", "+x", "+y"].join("\n");

test("the lines a patch changes are numbered as in the file before it", () => {
  // the line written in place of 20 is where 20 was
  assert.deepEqual(changedLines(PATCH), { removed: [20], after: [40, 40] });
  // a line of the file that itself starts with - or +
  assert.deepEqual(changedLines("@@ -3,2 +3,2 @@\n---x\n+++y\n z\n+z2"), { removed: [3], after: [4] });
  assert.deepEqual(changedLines("@@ -0,0 +1 @@\n+first"), { removed: [], after: [0] });
});

test("a change within 3 lines either side of the line is near it, one further is not", () => {
  const file = { filename: "a.ts", status: "modified", patch: PATCH };
  for (const line of [17, 20, 23, 37, 43]) assert.equal(touches(file, line, line), true, `${line}`);
  for (const line of [16, 24, 36, 45]) assert.equal(touches(file, line, line), false, `${line}`);
  // a comment on several lines: from the first to the last
  assert.equal(touches(file, 5, 16), false);
  assert.equal(touches(file, 5, 17), true);
  // a file deleted changed every line of it; one GitHub gave no diff of cannot be told
  assert.equal(touches({ filename: "a.ts", status: "removed" }, 1, 1), true);
  assert.equal(touches({ filename: "a.ts", status: "modified" }, 1, 1), null);
});

test("what followed a place, by the comparison from its commit to the head", () => {
  const ahead = (files) => ({ status: "ahead", files });
  const file = { filename: "a.ts", status: "modified", patch: PATCH };
  assert.equal(outcomeAt(ahead([file]), "a.ts", 20, 20), "changed");
  assert.equal(outcomeAt(ahead([file]), "a.ts", 30, 30), "unchanged");
  // another file changed, or none: unchanged
  assert.equal(outcomeAt(ahead([file]), "b.ts", 20, 20), "unchanged");
  assert.equal(outcomeAt({ status: "identical", files: [] }, "a.ts", 20, 20), "unchanged");
  // renamed: the file it was is the one it is now
  assert.equal(outcomeAt(ahead([{ ...file, filename: "src/a.ts", status: "renamed", previous_filename: "a.ts" }]), "a.ts", 20, 20), "changed");
  // a rebase or force-push left the commit, or took the head back before it: not known, not changed
  assert.equal(outcomeAt({ status: "diverged", files: [file] }, "a.ts", 20, 20), "unknown");
  assert.equal(outcomeAt({ status: "behind", files: [] }, "a.ts", 20, 20), "unknown");
  // moved with no line changed: GitHub gives no diff, and nothing changed
  assert.equal(outcomeAt(ahead([{ filename: "b.ts", previous_filename: "a.ts", status: "renamed", changes: 0 }]), "a.ts", 20, 20), "unchanged");
  assert.equal(outcomeAt(ahead([{ filename: "a.ts", status: "modified", changes: 900 }]), "a.ts", 20, 20), "unknown");
  // not asked for: left out, not not known
  assert.equal(outcomeAt(SKIPPED, "a.ts", 20, 20), "skipped");
  // GitHub could not compare, or listed as many files as it lists
  assert.equal(outcomeAt(null, "a.ts", 20, 20), "unknown");
  assert.equal(outcomeAt(ahead(Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, patch: "" }))), "a.ts", 20, 20), "unknown");
});

test("a commit is a bot's own when made as it or co-authored by it", () => {
  const BOT = "coderabbitai[bot]";
  assert.ok(madeBy({ author: { login: BOT } }, BOT));
  assert.ok(madeBy({ author: { login: "ann" }, commit: { message: `Apply suggestions from code review\n\nCo-authored-by: ${BOT} <136622811+coderabbitai[bot]@users.noreply.github.com>` } }, BOT));
  assert.ok(!madeBy({ author: { login: "ann" }, commit: { message: "Co-authored-by: bob <bob@example.com>" } }, BOT));
  assert.ok(!madeBy({ author: { login: "ann" }, commit: { message: "fix what coderabbitai[bot] said" } }, BOT));
});

/** A stand-in for GitHub that answers comparisons from `compares` (by `base...tip`) and counts them. */
function fakeCompare(compares) {
  const asked = [];
  return {
    asked,
    request: async (method, path) => {
      const key = /\/compare\/(.+)$/.exec(path)?.[1];
      asked.push(key);
      if (!(key in compares)) throw Object.assign(new Error("GitHub answered 404"), { status: 404 });
      return compares[key];
    },
  };
}

const BOT = "coderabbitai[bot]";
const user = (login) => ({ login, type: login.endsWith("[bot]") ? "Bot" : "User" });
const inline = (login, minute, commit, line, more = {}) => ({
  user: user(login), created_at: at(minute), path: "a.ts", original_commit_id: sha(commit), original_line: line, side: "RIGHT", in_reply_to_id: null, ...more,
});
const commit = (n, minute, more = {}) => ({ sha: sha(n), parents: [{ sha: sha(n - 1) }], author: user("ann"), commit: { committer: { date: at(minute) }, message: "work" }, ...more });
const changedAt = (...lines) => ({
  status: "ahead",
  files: [{ filename: "a.ts", status: "modified", patch: lines.map((l) => `@@ -${l},1 +${l},1 @@\n-old\n+new`).join("\n") }],
});

test("what followed each reviewer's comments that start a thread, by login; the author's, and replies, are no one's", async () => {
  const pull = { user: { login: "ann" }, head: { sha: sha(4) } };
  const commits = [commit(1, 0), commit(2, 10), commit(3, 20, { author: user(BOT) }), commit(4, 30)];
  const comments = [
    // made on commit 1: line 20 changed by commit 2, line 60 by the bot's own commit 3, line 90 by nothing
    inline(BOT, 5, 1, 20), inline(BOT, 5, 1, 60), inline(BOT, 6, 1, 90),
    // a reply, and the author's own: neither counts
    inline(BOT, 7, 1, 20, { in_reply_to_id: 1 }), inline("ann", 8, 1, 20),
    // a person's, on a commit a force-push left
    inline("bob", 9, 9, 20),
    // on the file as it was before the pull request, or on the whole file: not placed
    inline("bob", 9, 1, 20, { side: "LEFT" }), inline("bob", 9, 1, null, { subject_type: "file" }),
  ];
  const api = fakeCompare({
    [`${sha(1)}...${sha(4)}`]: changedAt(20, 60),
    // up to before the bot's commit, only line 20 had changed; with it, line 60 too
    [`${sha(1)}...${sha(2)}`]: changedAt(20),
    [`${sha(1)}...${sha(3)}`]: changedAt(20, 60),
    [`${sha(9)}...${sha(4)}`]: { status: "diverged", files: [] },
  });
  const found = await reviewOutcomes(api, "acme/web", { pull, comments, commits }, []);
  assert.deepEqual(found, {
    review_outcomes: {
      [BOT]: { changed: 1, applied: 1, unchanged: 1, unknown: 0 },
      bob: { changed: 0, applied: 0, unchanged: 0, unknown: 3 },
    },
    run_outcomes: {},
  });
  // each comparison asked once
  assert.equal(new Set(api.asked).size, api.asked.length);
});

test("what followed a local run's findings: from the last commit before it ran, to the head", async () => {
  const pull = { user: { login: "ann" }, head: { sha: sha(3) } };
  const commits = [commit(1, 0), commit(2, 30), commit(3, 50)];
  const runs = [
    { key: "a".repeat(16), at: at(40), locations: [{ path: "a.ts", line: 12 }, { path: "a.ts", line: 70 }, { path: "b.ts", line: 1 }] },
    // before the first commit, or at no known time: not known
    { key: "b".repeat(16), at: "2026-11-10T09:00:00Z", locations: [{ path: "a.ts", line: 12 }] },
    { key: "c".repeat(16), at: null, locations: [{ path: "a.ts", line: 12 }] },
  ];
  const api = fakeCompare({ [`${sha(2)}...${sha(3)}`]: changedAt(10) });
  const found = await reviewOutcomes(api, "acme/web", { pull, comments: [], commits }, runs);
  assert.deepEqual(found.run_outcomes, {
    ["a".repeat(16)]: { changed: 1, unchanged: 2, unknown: 0 },
    ["b".repeat(16)]: { changed: 0, unchanged: 0, unknown: 1 },
    ["c".repeat(16)]: { changed: 0, unchanged: 0, unknown: 1 },
  });
});

test("lines are followed through a comparison to where they are at its tip, unless it changed them", () => {
  const ahead = (patch, more = {}) => ({ status: "ahead", files: [{ filename: "a.ts", status: "modified", patch, ...more }] });
  // two lines added at 5 and one removed at 30: line 20 is 22, line 40 is 41
  const patch = ["@@ -5,0 +6,2 @@", "+x", "+y", "@@ -30,1 +31,0 @@", "-z"].join("\n");
  assert.deepEqual(placeAt(ahead(patch), "a.ts", 20, 20), { path: "a.ts", from: 22, to: 22 });
  assert.deepEqual(placeAt(ahead(patch), "a.ts", 40, 41), { path: "a.ts", from: 41, to: 42 });
  assert.deepEqual(placeAt(ahead(patch), "a.ts", 3, 4), { path: "a.ts", from: 3, to: 4 });
  // those lines themselves changed, or put in among them
  assert.equal(placeAt(ahead(patch), "a.ts", 30, 30), "changed");
  assert.equal(placeAt(ahead(patch), "a.ts", 4, 6), "changed");
  assert.deepEqual(placeAt(ahead(patch, { filename: "b.ts", previous_filename: "a.ts", status: "renamed" }), "a.ts", 20, 20), { path: "b.ts", from: 22, to: 22 });
  assert.deepEqual(placeAt({ status: "identical", files: [] }, "a.ts", 7, 9), { path: "a.ts", from: 7, to: 9 });
  assert.equal(placeAt({ status: "diverged", files: [] }, "a.ts", 7, 9), "unknown");
  assert.equal(placeAt(SKIPPED, "a.ts", 7, 9), "skipped");
  // a hunk's context is not a change: line 10 is carried, line 11 is rewritten in place
  const carried = ["@@ -9,6 +9,6 @@", " keep", " keep", "-old", "+new", " keep", " keep"].join("\n");
  assert.deepEqual(placeAt(ahead(carried), "a.ts", 10, 10), { path: "a.ts", from: 10, to: 10 });
  assert.equal(placeAt(ahead(carried), "a.ts", 11, 11), "changed");
  assert.deepEqual(placeAt(ahead(carried), "a.ts", 12, 12), { path: "a.ts", from: 12, to: 12 });
  // "\ No newline" is not a line of the file
  assert.deepEqual(placeAt(ahead(`${carried}\n\\ No newline at end of file`), "a.ts", 10, 10), { path: "a.ts", from: 10, to: 10 });
  // as git writes a hunk that has context: two lines added after line 5, and line 30 removed in a later hunk
  const withContext = [
    "@@ -3,6 +3,8 @@", " L3", " L4", " L5", "+X", "+Y", " L6", " L7", " L8",
    "@@ -27,7 +29,6 @@", " L27", " L28", " L29", "-L30", " L31", " L32", " L33",
  ].join("\n");
  assert.deepEqual(placeAt(ahead(withContext), "a.ts", 5, 5), { path: "a.ts", from: 5, to: 5 });
  assert.deepEqual(placeAt(ahead(withContext), "a.ts", 6, 6), { path: "a.ts", from: 8, to: 8 });
  assert.equal(placeAt(ahead(withContext), "a.ts", 4, 7), "changed");
  assert.deepEqual(placeAt(ahead(withContext), "a.ts", 29, 29), { path: "a.ts", from: 31, to: 31 });
  assert.equal(placeAt(ahead(withContext), "a.ts", 30, 30), "changed");
  assert.deepEqual(placeAt(ahead(withContext), "a.ts", 31, 31), { path: "a.ts", from: 32, to: 32 });
  // added above line 10 in the same hunk as a later rewrite: 10 moves down by one, and the rewrite does not move it
  const addedAbove = ["@@ -8,6 +8,7 @@", " keep", "+extra", " keep", " keep", " keep", " keep", "-old", "+new"].join("\n");
  assert.deepEqual(placeAt(ahead(addedAbove), "a.ts", 10, 10), { path: "a.ts", from: 11, to: 11 });
  assert.equal(placeAt(ahead(addedAbove), "a.ts", 13, 13), "changed");
});

test("a comment on a line a hunk only carries is followed to the head", async () => {
  const pull = { user: { login: "ann" }, head: { sha: sha(3) } };
  const commits = [commit(1, 0), commit(2, 10), commit(3, 30)];
  // commit 2 rewrites line 11; line 10 is context in that hunk. The comment is posted after commit 2, and commit 3 changes line 10.
  const patch = ["@@ -9,6 +9,6 @@", " keep", " keep", "-old", "+new", " keep", " keep"].join("\n");
  const api = fakeCompare({
    [`${sha(1)}...${sha(2)}`]: { status: "ahead", files: [{ filename: "a.ts", status: "modified", patch }] },
    [`${sha(2)}...${sha(3)}`]: changedAt(10),
  });
  const found = await reviewOutcomes(api, "acme/web", { pull, commits, comments: [inline("bob", 25, 1, 10), inline("bob", 25, 1, 11)] }, []);
  // line 10 is still line 10, and changed after it could be seen; line 11 was rewritten before it could be seen
  assert.deepEqual(found.review_outcomes.bob, { changed: 1, applied: 0, unchanged: 0, unknown: 1 });
});

test("a comment is followed from when it could be seen: a push while the bot was reviewing came before it", async () => {
  const pull = { user: { login: "ann" }, head: { sha: sha(3) } };
  // commit 2 (minute 10) rewrites line 20; the bot's comment on commit 1, line 20, is posted at minute 25;
  // commit 3 (minute 30) then changes line 52, which was line 50 before commit 2 added two lines above it
  const commits = [commit(1, 0), commit(2, 10), commit(3, 30)];
  const api = fakeCompare({
    [`${sha(1)}...${sha(2)}`]: { status: "ahead", files: [{ filename: "a.ts", status: "modified", patch: "@@ -20,1 +20,1 @@\n-old\n+new\n@@ -30,0 +31,2 @@\n+x\n+y" }] },
    [`${sha(2)}...${sha(3)}`]: changedAt(52),
  });
  const found = await reviewOutcomes(api, "acme/web", { pull, commits, comments: [inline("bob", 25, 1, 20), inline("bob", 25, 1, 50), inline("bob", 25, 1, 90)] }, []);
  // line 20 changed before it could be seen; 50 is 52 by then, and changed after; 90 never
  assert.deepEqual(found.review_outcomes.bob, { changed: 1, applied: 0, unchanged: 1, unknown: 1 });
  // a comment of a review is seen when the review is submitted, not when it was drafted
  const drafted = inline("bob", 5, 1, 50, { pull_request_review_id: 77 });
  const late = await reviewOutcomes(api, "acme/web", { pull, commits, comments: [drafted], reviews: [{ id: 77, submitted_at: at(25) }] }, []);
  assert.deepEqual(late.review_outcomes.bob, { changed: 1, applied: 0, unchanged: 0, unknown: 0 });
});

test("an applied suggestion is the first of the bot's commits that changed it, after others that did not", async () => {
  const pull = { user: { login: "ann" }, head: { sha: sha(5) } };
  const bot = (n, minute) => commit(n, minute, { commit: { committer: { date: at(minute) }, message: `Apply suggestion\n\nCo-authored-by: ${BOT} <1+coderabbitai[bot]@users.noreply.github.com>` } });
  // the bot's commit 3 changes line 200, its commit 4 line 60; commit 2 is ann's and changes nothing near either
  const commits = [commit(1, 0), commit(2, 10), bot(3, 20), bot(4, 30), commit(5, 40)];
  const api = fakeCompare({
    [`${sha(1)}...${sha(5)}`]: changedAt(60, 200),
    [`${sha(1)}...${sha(2)}`]: changedAt(500),
    [`${sha(1)}...${sha(3)}`]: changedAt(200, 500),
  });
  // up to commit 4: as at the head
  api.request = ((request) => async (method, path) => (path.endsWith(`${sha(1)}...${sha(4)}`) ? changedAt(60, 200) : request(method, path)))(api.request);
  const found = await reviewOutcomes(api, "acme/web", { pull, commits, comments: [inline(BOT, 5, 1, 60), inline(BOT, 5, 1, 200)] }, []);
  assert.deepEqual(found.review_outcomes[BOT], { changed: 0, applied: 2, unchanged: 0, unknown: 0 });
});

test("what could not be compared is left out, for the server to keep what it had; a refusal is said once a run and asks no more", async () => {
  const pull = { user: { login: "ann" }, head: { sha: sha(999) } };
  // each comment on a commit of its own
  const comments = Array.from({ length: MOST_COMPARES + 5 }, (_, i) => inline("bob", 1, i + 1, 10));
  const compares = Object.fromEntries(comments.map((_, i) => [`${sha(i + 1)}...${sha(999)}`, changedAt(10)]));
  const api = fakeCompare(compares);
  // past the pull request's share: bob's are not all told, so bob is left out
  const found = await reviewOutcomes(api, "acme/web", { pull, comments, commits: [] }, []);
  assert.deepEqual([found.review_outcomes, api.asked.length], [{}, MOST_COMPARES]);
  // within it: told
  assert.deepEqual((await reviewOutcomes(fakeCompare(compares), "acme/web", { pull, comments: comments.slice(0, 3), commits: [] }, [])).review_outcomes.bob, { changed: 3, applied: 0, unchanged: 0, unknown: 0 });
  // the run's budget, and a run's place
  const budget = { left: 1 };
  const runs = [{ key: "a".repeat(16), at: at(5), locations: [{ path: "a.ts", line: 10 }] }];
  const spent = await reviewOutcomes(fakeCompare(compares), "acme/web", { pull, comments: comments.slice(0, 1), commits: [commit(500, 0)] }, runs, budget);
  assert.deepEqual([spent.review_outcomes.bob, spent.run_outcomes, budget.left], [{ changed: 1, applied: 0, unchanged: 0, unknown: 0 }, {}, 0]);
  // with few GitHub requests left, none is asked for
  const low = Object.assign(fakeCompare(compares), { remaining: 50 });
  assert.deepEqual([(await reviewOutcomes(low, "acme/web", { pull, comments: comments.slice(0, 1), commits: [] }, [])).review_outcomes, low.asked], [{}, []]);
  // refused: said once, and nothing more is asked in the run
  for (const [error, words] of [
    [{ status: 403, message: 'GitHub answered 403 to GET: {"message":"Resource not accessible by integration"}' }, /Give the job contents: read\.$/],
    [{ status: 403, rateLimited: true, message: "GitHub answered 403: API rate limit exceeded" }, /rate limit was reached/],
  ]) {
    let asked = 0;
    const refused = { request: async () => { asked += 1; throw Object.assign(new Error(error.message), error); } };
    const lines = [];
    const shared = { left: 10 };
    const first = await reviewOutcomes(refused, "acme/web", { pull, comments: comments.slice(0, 2), commits: [] }, [], shared, (line) => lines.push(line));
    await reviewOutcomes(refused, "acme/web", { pull, comments: comments.slice(0, 2), commits: [] }, [], shared, (line) => lines.push(line));
    assert.deepEqual([first.review_outcomes, asked, lines.length], [{}, 1, 1]);
    assert.match(lines[0], words);
  }
  // a commit GitHub no longer has: not known, and told
  const gone = await reviewOutcomes(fakeCompare({}), "acme/web", { pull, comments: comments.slice(0, 1), commits: [] }, []);
  assert.deepEqual(gone.review_outcomes.bob, { changed: 0, applied: 0, unchanged: 0, unknown: 1 });
});

test("a review after the last commit GitHub lists is not known; one at or before that commit is followed", async () => {
  const head = sha(400);
  const pull = { user: { login: "ann" }, head: { sha: head } };
  // oldest first, and the head is a later commit than the last one listed
  const commits = Array.from({ length: MOST_LISTED_COMMITS }, (_, i) => commit(i + 1, i === MOST_LISTED_COMMITS - 1 ? 30 : 0));
  const last = MOST_LISTED_COMMITS;
  const api = fakeCompare({
    [`${sha(last - 1)}...${head}`]: changedAt(12),
    [`${sha(last)}...${head}`]: changedAt(14),
  });
  const found = await reviewOutcomes(api, "acme/web", {
    pull,
    commits,
    comments: [inline("bob", 40, 1, 14), inline("cy", 20, last - 1, 12), inline("dee", 30, last, 14)],
  }, [
    { key: "a".repeat(16), at: at(40), locations: [{ path: "a.ts", line: 14 }] },
    { key: "b".repeat(16), at: at(20), locations: [{ path: "a.ts", line: 12 }] },
    { key: "c".repeat(16), at: at(30), locations: [{ path: "a.ts", line: 14 }] },
  ]);
  // bob's comment and the run at minute 40 are after the last listed commit: the change the compare would
  // report may be one of the commits GitHub did not list, and came before them
  assert.deepEqual(found.review_outcomes.bob, { changed: 0, applied: 0, unchanged: 0, unknown: 1 });
  assert.deepEqual(found.run_outcomes["a".repeat(16)], { changed: 0, unchanged: 0, unknown: 1 });
  // at the last listed commit, and before it: the listed prefix is the whole history up to then
  assert.deepEqual(found.review_outcomes.cy, { changed: 1, applied: 0, unchanged: 0, unknown: 0 });
  assert.deepEqual(found.review_outcomes.dee, { changed: 1, applied: 0, unchanged: 0, unknown: 0 });
  assert.deepEqual(found.run_outcomes["b".repeat(16)], { changed: 1, unchanged: 0, unknown: 0 });
  assert.deepEqual(found.run_outcomes["c".repeat(16)], { changed: 1, unchanged: 0, unknown: 0 });
  assert.deepEqual(api.asked, [`${sha(last - 1)}...${head}`, `${sha(last)}...${head}`]);
  // the head is the last commit listed: nothing is missing, and a review after it is followed from it
  const full = { user: { login: "ann" }, head: { sha: sha(last) } };
  const fullApi = fakeCompare({ [`${sha(last)}...${sha(last)}`]: changedAt(10) });
  const told = await reviewOutcomes(fullApi, "acme/web", { pull: full, commits, comments: [inline("bob", 40, last, 10)] }, []);
  assert.deepEqual(told.review_outcomes.bob, { changed: 1, applied: 0, unchanged: 0, unknown: 0 });
});

test("a login an object has already, a comment begun on the left side, and more reviewers than the server takes", async () => {
  const pull = { user: { login: "ann" }, head: { sha: sha(2) } };
  const api = fakeCompare({ [`${sha(1)}...${sha(2)}`]: changedAt(10) });
  const found = await reviewOutcomes(api, "acme/web", { pull, commits: [], comments: [inline("constructor", 1, 1, 10), inline("toString", 1, 1, 10, { start_side: "LEFT", original_start_line: 50 })] }, []);
  assert.deepEqual(found.review_outcomes, { constructor: { changed: 1, applied: 0, unchanged: 0, unknown: 0 }, toString: { changed: 0, applied: 0, unchanged: 0, unknown: 1 } });
  assert.equal(Object.prototype.hasOwnProperty.call(Object, "changed"), false);
  const many = Array.from({ length: MAX_OUTCOMES + 1 }, (_, i) => inline(`user${i}`, 1, 1, null));
  assert.deepEqual(await reviewOutcomes(api, "acme/web", { pull, commits: [], comments: many }, []), { run_outcomes: {} });
});
