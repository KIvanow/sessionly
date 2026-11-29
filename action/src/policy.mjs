// What the organisation sets for every repository's Action, on a server with the ee feature
// `outcome_policy`: the words of a fix subject, the labels of a bug, and the checks CI counts
// or leaves out. Each one it sets is used in place of this workflow's input; each it leaves
// null is the input's. Asked once a run, when something reads words or CI.

/** The inputs a policy's fields stand in for. */
const INPUTS = [
  ["fix_words", "SESSIONLY_FIX_WORDS", "fix-words"],
  ["bug_labels", "SESSIONLY_BUG_LABELS", "bug-labels"],
  ["ci_ignore", "SESSIONLY_CI_IGNORE", "ci-ignore"],
  ["ci_only", "SESSIONLY_CI_ONLY", "ci-only"],
];
/** The fields of the words later commits are read for, and of the checks CI counts: what a run reads of them. */
export const WORDS = ["fix_words", "bug_labels"];
export const CHECKS = ["ci_ignore", "ci_only"];

/** One word, as the subjects are read for them: letters and digits only. */
const WORD = /^[\p{Alphabetic}\p{N}]+$/u;

const oneLine = (err) => String(err?.message ?? err).replace(/\r?\n/g, " ");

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
    .filter((v) => (WORDS.includes(field) ? WORD.test(v) : v !== ""));
  return usable.length > 0 ? usable : null;
};

/**
 * The policy as the server answers `GET /prs/policy`, each field a list or
 * null; null for none. A server from before it answers 404 (403 to a ci
 * token, which reaches its pull request routes only): none, said nothing of.
 * Any other failure is said, and the run goes by its inputs. A notice names
 * each input of those this run reads (`reads`, fields) that the policy
 * stands in for.
 */
export async function policyOf(server, env, log, reads = [...WORDS, ...CHECKS]) {
  let answer;
  try {
    answer = await server("GET", "/prs/policy");
  } catch (err) {
    if (err?.status === 404 || (err?.status === 403 && /only reports pull requests/.test(err.message ?? ""))) return null;
    log(`::warning title=Sessionly::The organisation's policy could not be read (${oneLine(err)}): this run goes by its own inputs.`);
    return null;
  }
  const sent = answer?.policy;
  if (!sent || typeof sent !== "object") return null;
  const policy = Object.fromEntries(INPUTS.map(([field]) => [field, list(sent[field], field)]));
  if (INPUTS.every(([field]) => policy[field] === null)) return null;
  // What it stands in for, once: an input this workflow set and the organisation sets otherwise.
  const over = INPUTS.filter(([field, name]) => reads.includes(field) && policy[field] && (env[name] ?? "").trim() !== "").map(([, , input]) => input);
  if (over.length > 0) {
    log(`::notice title=Sessionly::The organisation's policy sets ${over.join(", ")} for every repository: this workflow's ${over.length === 1 ? "input is" : "inputs are"} not used.`);
  }
  return policy;
}

/** `policyOf`, asked the first time it is wanted and not again: what each part of a run takes. */
export function policyOnce(server, env, log, reads) {
  let asked;
  return () => (asked ??= policyOf(server, env, log, reads));
}
