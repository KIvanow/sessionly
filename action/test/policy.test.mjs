import assert from "node:assert/strict";
import { test } from "node:test";
import { ciOptions } from "../src/ci.mjs";
import { wordsOf } from "../src/outcomes.mjs";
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
  await assert.rejects(policyOf(failing(502, "the Sessionly server answered 502: bad gateway")), (err) => {
    assert.match(err.message, /^the organisation's policy could not be read \(.*502.*\), so nothing it decides was read; the next run reads it$/);
    assert.equal(err.status, 502);
    return true;
  });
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
  assert.deepEqual(logged.slice(1), ["::notice title=Sessionly::The organisation's policy sets ci-only for every repository: this workflow's input is not used."]);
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
  const failing502 = policyOnce(async () => (failed++, failing(502, "no")()), {}, () => {});
  await assert.rejects(failing502("words"));
  await assert.rejects(failing502("checks"));
  assert.equal(failed, 1);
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
