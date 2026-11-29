import assert from "node:assert/strict";
import { test } from "node:test";
import { ciOptions } from "../src/ci.mjs";
import { wordsOf } from "../src/outcomes.mjs";
import { policyOf, policyOnce } from "../src/policy.mjs";

const failing = (status, message) => async () => {
  throw Object.assign(new Error(message), { status });
};

test("a server from before the policy, or with none, leaves the run to its inputs; one that fails says so", async () => {
  const logged = [];
  const log = (line) => logged.push(line);
  assert.equal(await policyOf(failing(404, "the Sessionly server answered 404: not found"), {}, log), null);
  assert.equal(await policyOf(failing(403, "the Sessionly server answered 403: this token only reports pull requests"), {}, log), null);
  assert.deepEqual(logged, []);
  assert.equal(await policyOf(async () => ({ policy: null }), {}, log), null);
  // An answer of another shape is no policy.
  assert.equal(await policyOf(async () => ({ heads: [] }), {}, log), null);
  assert.equal(await policyOf(async () => ({ policy: { fix_words: "fix", ci_only: [], ci_ignore: [1] } }), {}, log), null);
  assert.equal(await policyOf(failing(500, "the Sessionly server answered 500: no reason given"), {}, log), null);
  assert.match(logged[0], /^::warning title=Sessionly::The organisation's policy could not be read \(.*500.*\): this run goes by its own inputs\.$/);
});

test("the policy stands in for the inputs it sets, and says which", async () => {
  const logged = [];
  const env = { SESSIONLY_FIX_WORDS: "repair", SESSIONLY_CI_ONLY: "tests", SESSIONLY_CI_IGNORE: "" };
  const policy = await policyOf(async () => ({ policy: { fix_words: ["fix", "patch"], bug_labels: null, ci_ignore: ["lint"], ci_only: null, updated_at: "2026-06-01T00:00:00.000Z" } }), env, (l) => logged.push(l));
  assert.deepEqual(policy, { fix_words: ["fix", "patch"], bug_labels: null, ci_ignore: ["lint"], ci_only: null });
  // fix-words was set here and is the organisation's; ci-ignore was not set here; ci-only is not the organisation's.
  assert.deepEqual(logged, ["::notice title=Sessionly::The organisation's policy sets fix-words for every repository: this workflow's input is not used."]);
  const words = wordsOf(env.SESSIONLY_FIX_WORDS, "", policy);
  assert.deepEqual([...words.fixWords], ["fix", "patch"]);
  // Bug labels are left to the inputs, and so to their defaults here.
  assert.ok(words.bugLabels.has("bug"));
  const options = ciOptions(env, policy);
  assert.equal(options.ignore("lint"), true);
  assert.equal(options.ignore("tests"), false);
  assert.equal(options.only("tests"), true);
});

test("a check name with a comma in it, as a matrix's, is one name in a policy, and two in an input", () => {
  const policy = { fix_words: null, bug_labels: null, ci_ignore: ["deploy (prod, eu)"], ci_only: null };
  assert.equal(ciOptions({}, policy).ignore("deploy (prod, eu)"), true);
  assert.equal(ciOptions({}, policy).ignore("deploy (prod"), false);
  assert.equal(ciOptions({ SESSIONLY_CI_IGNORE: "deploy (prod, eu)" }).ignore("deploy (prod"), true);
});

test("a run asks for the policy once, whatever asks for it", async () => {
  let asked = 0;
  const policy = policyOnce(async () => (asked++, { policy: { fix_words: ["fix"], bug_labels: null, ci_ignore: null, ci_only: null } }), {}, () => {});
  const [one, two] = await Promise.all([policy(), policy()]);
  assert.equal(one, two);
  assert.equal(asked, 1);
});

test("a policy list with nothing usable is the input's, and the notice names only inputs the run reads", async () => {
  const env = { SESSIONLY_FIX_WORDS: "repair", SESSIONLY_CI_ONLY: "tests" };
  const logged = [];
  // Not one word, and a blank check name: as if the policy left them null.
  const odd = await policyOf(async () => ({ policy: { fix_words: ["fix it", "bug-fix"], ci_only: ["   "], ci_ignore: [" lint "] } }), env, (l) => logged.push(l));
  assert.deepEqual(odd, { fix_words: null, bug_labels: null, ci_ignore: ["lint"], ci_only: null });
  assert.deepEqual([...wordsOf(env.SESSIONLY_FIX_WORDS, "", odd).fixWords], ["repair"]);
  assert.equal(ciOptions(env, odd).only("tests"), true);
  assert.deepEqual(logged, []);
  // A run that reads only CI says nothing of the fix words it does not read.
  const sets = async () => ({ policy: { fix_words: ["fix"], bug_labels: null, ci_ignore: null, ci_only: ["lint"] } });
  await policyOf(sets, env, (l) => logged.push(l), ["ci_ignore", "ci_only"]);
  assert.deepEqual(logged, ["::notice title=Sessionly::The organisation's policy sets ci-only for every repository: this workflow's input is not used."]);
});
