// What the organisation sets for every repository's Action, on a server with the ee feature
// `outcome_policy`: the words of a fix subject, the labels of a bug, and the checks CI counts
// or leaves out. Each one it sets is used in place of this workflow's input; each it leaves
// null is the input's, but for the checks, which go together: one set, both are the policy's.
// Asked once a run, when something reads words or CI.

import { isWord, TRIES, waitOf } from "./outcomes.mjs";
import { inEffect } from "./override.mjs";
import { fromBefore, oneLine } from "./said.mjs";

/** The inputs a policy's fields stand in for. */
const INPUTS = [
  ["fix_words", "SESSIONLY_FIX_WORDS", "fix-words"],
  ["bug_labels", "SESSIONLY_BUG_LABELS", "bug-labels"],
  ["ci_ignore", "SESSIONLY_CI_IGNORE", "ci-ignore"],
  ["ci_only", "SESSIONLY_CI_ONLY", "ci-only"],
];
/** What a part of a run reads of it: the words later commits are read for, or the checks CI counts. */
const READS = { words: ["fix_words", "bug_labels"], checks: ["ci_ignore", "ci_only"] };
/** A server in trouble (5xx, no answer) is asked again after this; one that asks to wait (429), after what it says. */
const TROUBLE_WAIT_MS = 10_000;

/**
 * Of a list a server sent, what can be used: words that are one word, check
 * names that are not blank. Null when that leaves nothing (or it is no list):
 * the field is then the input's, as one the policy leaves null.
 */
const list = (value, field) => {
  if (!Array.isArray(value)) return null;
  const usable = value
    .filter((v) => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => (READS.words.includes(field) ? isWord(v) : v !== ""));
  return usable.length > 0 ? usable : null;
};

/** The longest the policy read waits before asking again: it stands before every run's CI. */
const POLICY_WAIT_AT_MOST = 30_000;

/** Whether an error is the network's (no answer at all), as `fetch` throws one, not a mistake of this code's. */
const unanswered = (err) => err?.status == null && (err?.cause != null || /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket/i.test(String(err?.message ?? "")));

/**
 * The policy as the server answers `GET /prs/policy`, each field a list or
 * null; null for none. A server from before it answers 404 (403 to a ci
 * token): none, said nothing of. One that refuses it otherwise (another 4xx,
 * as a proxy that lets only the addresses it knows through): none too, and
 * said, so the inputs are used and nothing else stops. One in trouble (5xx,
 * 429, no answer) is asked again, up to three times, waiting at most 30 s;
 * then the failure is thrown: what the policy decides is not read this run
 * rather than read by other rules and kept so, and the next run reads it.
 */
export async function policyOf(server, wait = (ms) => new Promise((done) => setTimeout(done, ms)), log = () => {}) {
  let answer;
  for (let tries = 1; ; tries += 1) {
    try {
      answer = await server("GET", "/prs/policy");
      break;
    } catch (err) {
      if (fromBefore(err)) return null;
      const status = err?.status;
      if (status >= 400 && status < 500 && status !== 429) {
        log(`::warning title=Sessionly::The organisation's policy was refused (${oneLine(err)}): this run goes by its own inputs.`);
        return null;
      }
      const trouble = status === 429 || status >= 500 || unanswered(err);
      if (trouble && tries < TRIES) {
        await wait(Math.min(status === 429 ? waitOf(err.retryAfter) : TROUBLE_WAIT_MS, POLICY_WAIT_AT_MOST));
        continue;
      }
      throw Object.assign(new Error(`the organisation's policy could not be read (${oneLine(err)}), so nothing it decides was read; the next run reads it`), { status: err?.status, policyUnread: true });
    }
  }
  const sent = answer?.policy;
  if (!sent || typeof sent !== "object") return null;
  const policy = Object.fromEntries(INPUTS.map(([field]) => [field, list(sent[field], field)]));
  return INPUTS.every(([field]) => policy[field] === null) ? null : policy;
}

/** The inputs of this workflow, of those `reads` names, that a policy stands in for. */
export function standsFor(policy, env, reads) {
  if (!policy) return [];
  const taken = inEffect(policy, {}).policy;
  return INPUTS.filter(([field, name]) => reads.includes(field) && taken.has(field) && (env[name] ?? "").trim() !== "").map(([, , input]) => input);
}

/**
 * `policyOf`, asked the first time it is wanted and not again: what each part
 * of a run takes, naming what it reads (`"words"` or `"checks"`). Each input
 * of this workflow the policy stands in for is said in a notice, once, by the
 * part that reads it.
 */
export function policyOnce(server, env, log, wait) {
  let asked;
  const said = new Set();
  return async (reads = "checks") => {
    const policy = await (asked ??= policyOf(server, wait, log));
    const over = standsFor(policy, env, READS[reads] ?? []).filter((input) => !said.has(input));
    for (const input of over) said.add(input);
    if (over.length > 0) {
      const inputs = `this workflow's ${over.join(", ")} ${over.length === 1 ? "is" : "are"} not used`;
      // The checks go together: what the policy sets is which checks count, whichever of the two it gave.
      log(`::notice title=Sessionly::The organisation's policy sets ${reads === "checks" ? "which checks CI counts" : over.join(", ")} for every repository: ${reads === "checks" ? inputs : `this workflow's ${over.length === 1 ? "input is" : "inputs are"} not used`}.`);
    }
    return policy;
  };
}
