// Which of a policy's fields stand in for this workflow's inputs: the one rule both readers
// (the words of later commits, the checks CI counts) and the notice go by.

/** Whether a policy sets what CI counts: either of the two, which then stand together for both inputs. */
export const checksSet = (policy) => Boolean(policy?.ci_ignore || policy?.ci_only);

/**
 * The lists in effect: each field the policy's where it sets it, else the
 * input's text (`inputs`, by field). The checks go together: a policy that
 * sets either gives both, the other perhaps null (none). `policy` names the
 * fields taken from it.
 */
export function inEffect(policy, inputs) {
  const checks = checksSet(policy);
  const taken = (field) => (field === "ci_ignore" || field === "ci_only" ? checks : policy?.[field] != null);
  const fields = ["fix_words", "bug_labels", "ci_ignore", "ci_only"];
  return {
    ...Object.fromEntries(fields.map((field) => [field, taken(field) ? policy[field] : inputs[field]])),
    policy: new Set(fields.filter(taken)),
  };
}
