import assert from "node:assert/strict";
import { test } from "node:test";
import { ciOptions } from "../src/ci.mjs";
import { words, wordsOf } from "../src/outcomes.mjs";
import { policyOf, policyOnce, standsFor } from "../src/policy.mjs";

const failing = (status, message) => async () => {
  throw Object.assign(new Error(message), { status });
};

test("a server from before the policy, or with none, leaves the run to its inputs; one that fails stops what it decides", async () => {
  assert.equal(await policyOf(failing(404, "the Sessionly server answered 404: not found")), null);
  assert.equal(await policyOf(failing(403, "the Sessionly server answered 403: this token only reports pull requests")), null);
  assert.equal(await policyOf(async () => ({ policy: null })), null);
  // An answer of another shape is no policy.
  assert.equal(await policyOf(async () => ({ heads: [] })), null);
  assert.equal(await policyOf(async () => ({ policy: { fix_words: "fix", ci_only: [], ci_ignore: [1] } })), null);
  // Any other failure: nothing it decides is read, rather than read by the inputs and kept so.
  // A server in trouble is asked again: three times in all, after a wait, then given up on.
  let asked = 0;
  const waits = [];
  const troubled = async () => (asked++, failing(502, "the Sessionly server answered 502: bad gateway")());
  await assert.rejects(policyOf(troubled, async (ms) => waits.push(ms)), (err) => {
    assert.match(err.message, /^the organisation's policy could not be read \(.*502.*\), so nothing it decides was read; the next run reads it$/);
    assert.equal(err.status, 502);
    return true;
  });
  assert.deepEqual([asked, waits], [3, [10_000, 10_000]]);
  // One that asks to wait (429) is waited for as it says, and answers then.
  let once = 0;
  const limited = async () => {
    if (once++ === 0) throw Object.assign(new Error("the Sessionly server answered 429: slow down"), { status: 429, retryAfter: "7" });
    return { policy: { fix_words: ["fix"], bug_labels: null, ci_ignore: null, ci_only: null } };
  };
  waits.length = 0;
  assert.deepEqual((await policyOf(limited, async (ms) => waits.push(ms))).fix_words, ["fix"]);
  assert.deepEqual(waits, [7_000]);
  // Asked to wait long: waited at most 30 s, as it stands before every run's CI.
  once = 0;
  waits.length = 0;
  const slow = async () => {
    if (once++ === 0) throw Object.assign(new Error("the Sessionly server answered 429: slow down"), { status: 429, retryAfter: "300" });
    return { policy: null };
  };
  assert.equal(await policyOf(slow, async (ms) => waits.push(ms)), null);
  assert.deepEqual(waits, [30_000]);
  // Refused otherwise (a proxy that lets only the addresses it knows through): no policy, said, not asked again.
  for (const status of [401, 403, 405]) {
    asked = 0;
    const said = [];
    assert.equal(await policyOf(async () => (asked++, failing(status, `the Sessionly server answered ${status}: no`)()), async () => {}, (l) => said.push(l)), null);
    assert.equal(asked, 1);
    assert.match(said[0], /^::warning title=Sessionly::The organisation's policy was refused \(.*\): this run goes by its own inputs\.$/);
  }
  // No answer at all is the network's, asked again; an error of no request's is no trouble of the server's, thrown at once.
  asked = 0;
  await assert.rejects(policyOf(async () => (asked++, Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: new Error("ECONNRESET") }))), async () => {}));
  assert.equal(asked, 3);
  asked = 0;
  await assert.rejects(policyOf(async () => (asked++, Promise.reject(new TypeError("x is not a function"))), async () => {}), /policy could not be read/);
  assert.equal(asked, 1);
});

test("the policy stands in for the inputs it sets, and says which, once, as each is read", async () => {
  const logged = [];
  const env = { SESSIONLY_FIX_WORDS: "repair", SESSIONLY_CI_ONLY: "tests", SESSIONLY_CI_IGNORE: "" };
  const ask = policyOnce(async () => ({ policy: { fix_words: ["fix", "patch"], bug_labels: null, ci_ignore: ["lint"], ci_only: null, updated_at: "2026-06-01T00:00:00.000Z" } }), env, (l) => logged.push(l));
  const policy = await ask("words");
  assert.deepEqual(policy, { fix_words: ["fix", "patch"], bug_labels: null, ci_ignore: ["lint"], ci_only: null });
  // fix-words was set here and is the organisation's; bug-labels is not the organisation's.
  assert.deepEqual(logged, ["::notice title=Sessionly::The organisation's policy sets fix-words for every repository: this workflow's input is not used."]);
  const words = wordsOf(env.SESSIONLY_FIX_WORDS, "", policy);
  assert.deepEqual([...words.fixWords], ["fix", "patch"]);
  assert.ok(words.bugLabels.has("bug"));
  // The checks go together: it sets ci-ignore, so this workflow's ci-only is not used either.
  await ask("checks");
  await ask("checks");
  assert.deepEqual(logged.slice(1), ["::notice title=Sessionly::The organisation's policy sets which checks CI counts for every repository: this workflow's ci-only is not used."]);
  const options = ciOptions(env, policy);
  assert.equal(options.ignore("lint"), true);
  assert.equal(options.ignore("tests"), false);
  assert.equal(options.only, null);
  // So a repository cannot leave out what the organisation alone counts.
  const only = ciOptions({ SESSIONLY_CI_IGNORE: "tests" }, { fix_words: null, bug_labels: null, ci_ignore: null, ci_only: ["tests"] });
  assert.deepEqual([options.ignore === null, only.ignore, only.only("tests")], [false, null, true]);
  assert.deepEqual(standsFor(policy, { SESSIONLY_CI_IGNORE: "x" }, ["ci_ignore", "ci_only"]), ["ci-ignore"]);
});

test("a pattern of wildcards takes no longer on a long name than the name's length", () => {
  const only = ciOptions({}, { fix_words: null, bug_labels: null, ci_ignore: null, ci_only: ["a*a*a*a*a"] }).only;
  const started = Date.now();
  assert.equal(only(`${"a".repeat(20_000)}b`), false);
  assert.ok(Date.now() - started < 200);
  assert.equal(only("aXaYaZaWa"), true);
  assert.equal(only("aaaa"), false);
  const glob = ciOptions({ SESSIONLY_CI_IGNORE: "Deploy *, *lint*, a*b*c, a*a" }).ignore;
  assert.deepEqual(["deploy (prod)", "ESLint check", "abc", "ac", "a", "aa", "x"].map(glob), [true, true, true, false, false, true, false]);
});

test("a check name with a comma in it, as a matrix's, is one name in a policy, and two in an input", () => {
  const policy = { fix_words: null, bug_labels: null, ci_ignore: ["deploy (prod, eu)"], ci_only: null };
  assert.equal(ciOptions({}, policy).ignore("deploy (prod, eu)"), true);
  assert.equal(ciOptions({}, policy).ignore("deploy (prod"), false);
  assert.equal(ciOptions({ SESSIONLY_CI_IGNORE: "deploy (prod, eu)" }).ignore("deploy (prod"), true);
});

test("a run asks for the policy once, whatever asks for it, and a failure once too", async () => {
  let asked = 0;
  const policy = policyOnce(async () => (asked++, { policy: { fix_words: ["fix"], bug_labels: null, ci_ignore: null, ci_only: null } }), {}, () => {});
  const [one, two] = await Promise.all([policy("words"), policy("checks")]);
  assert.equal(one, two);
  assert.equal(asked, 1);
  let failed = 0;
  const failing502 = policyOnce(async () => (failed++, failing(502, "no")()), {}, () => {}, async () => {});
  await assert.rejects(failing502("words"));
  await assert.rejects(failing502("checks"));
  // Asked its three times once, not again by the next part.
  assert.equal(failed, 3);
});

test("a word the server keeps as written, whose lowercase is not one word (İptal), is a fix word still", async () => {
  const ask = policyOnce(async () => ({ policy: { fix_words: ["İptal"], bug_labels: null, ci_ignore: null, ci_only: null } }), { SESSIONLY_FIX_WORDS: "repair" }, () => {});
  const policy = await ask("words");
  const of = wordsOf("repair", "", policy);
  // The subject's word, lowercased as subjects are read: the policy's, not the input's or the defaults.
  assert.ok(of.fixWords.has(words("İptal the retry loop")[0]));
  assert.ok(!of.fixWords.has("repair") && !of.fixWords.has("fix"));
});

test("a policy list with nothing usable is the input's", async () => {
  const env = { SESSIONLY_FIX_WORDS: "repair", SESSIONLY_CI_ONLY: "tests" };
  const logged = [];
  // Not one word, and a blank check name: as if the policy left them null.
  const ask = policyOnce(async () => ({ policy: { fix_words: ["fix it", "bug-fix"], ci_only: ["   "], ci_ignore: null } }), env, (l) => logged.push(l));
  assert.equal(await ask("words"), null);
  assert.equal(await ask("checks"), null);
  assert.deepEqual([...wordsOf(env.SESSIONLY_FIX_WORDS, "", null).fixWords], ["repair"]);
  assert.equal(ciOptions(env, null).only("tests"), true);
  assert.deepEqual(logged, []);
});
