import { ApiError, iso, type Api, type Extension, type OrgDb } from "@sessionly/server";
import type { ReportingPolicy } from "@sessionly/schema";
import { requireAdmin } from "../api.ts";
import type { Entitlements } from "../entitlements.ts";

// What an organisation sets for every repository's Action (feature: outcome_policy): the words
// of a fix subject and the labels of a bug, and the checks CI counts or leaves out. Each field
// is the organisation's when set, and each repository's own (its workflow's inputs) when null.
// The Action reads it once a run, at `GET /prs/policy`; this binary's local outcomes do not, as
// no engineer's machine reads the content policy either.

/** Words and labels: at most this many, each of at most `WORD_CHARACTERS`, letters and digits. */
const MOST_WORDS = 64;
const WORD_CHARACTERS = 32;
/** Check names to count or leave out: at most this many patterns, each of at most `PATTERN_CHARACTERS`, with at most `MOST_STARS` wildcards. */
const MOST_PATTERNS = 50;
const PATTERN_CHARACTERS = 200;
const MOST_STARS = 4;
/**
 * The most a policy sent may be: what the limits above allow, with room, in any JSON that says
 * it, every character escaped (`\uXXXX`, 6 bytes a UTF-16 unit) and laid out on lines included:
 * check names 2 × 50 × 200 × 6 = 120,000 bytes, words 2 × 64 × 32 × 6 = 24,576.
 */
const MOST_BODY_BYTES = 256 * 1024;

const FIELDS = ["fix_words", "bug_labels", "ci_ignore", "ci_only"] as const;
type Field = (typeof FIELDS)[number];
type Lists = Record<Field, string[] | null>;

/** A word of a subject, as the Action splits them (`isWord`): letters and digits only. */
const WORD = /^[\p{Alphabetic}\p{N}]+$/u;

/**
 * A policy as sent, checked: each field a list or null (each repository's own), no other field.
 * An empty list is refused: it would turn a fix's words, or CI, off for every repository. Words
 * and labels are kept lowercased, as they are matched; a pattern's runs of `*` are one. Who set
 * it and when (`updated_by`, `updated_at`) are passed over, so what `GET` answered can be sent back.
 */
export function checkOutcomePolicy(body: unknown): Lists {
  const bad = (message: string): never => {
    throw new ApiError(400, "bad_policy", message);
  };
  if (!body || typeof body !== "object" || Array.isArray(body)) bad("send the policy as an object");
  const sent = body as Record<string, unknown>;
  for (const key of Object.keys(sent)) {
    if (!(FIELDS as readonly string[]).includes(key) && key !== "updated_by" && key !== "updated_at") bad(`no such field: ${key}`);
  }
  const list = (field: Field, most: number, check: (item: string) => string): string[] | null => {
    const value = sent[field];
    if (value === undefined || value === null) return null;
    if (!Array.isArray(value)) bad(`${field} must be a list, or null to leave it to each repository`);
    const items = value as unknown[];
    if (items.length === 0) bad(`${field} must not be empty: send null to leave it to each repository`);
    if (items.length > most) bad(`${field} may have at most ${most}`);
    const checked = items.map((item) => (typeof item === "string" ? check(item) : bad(`each of ${field} must be text`)));
    // Once each, however written: "İptal" and "İPTAL" are one word.
    const seen = new Set<string>();
    return checked.filter((item) => !seen.has(item.toLowerCase()) && seen.add(item.toLowerCase()));
  };
  // Checked as written, as the Action reads a word, and kept lowercased where that is still one
  // word; else as written ("İptal": its lowercase has a combining mark), which the Action lowercases
  // as it reads it, and which a PUT of what GET answered takes again.
  const word = (field: Field) => (item: string) => {
    const w = item.trim();
    if (!w || w.length > WORD_CHARACTERS || !WORD.test(w)) bad(`each of ${field} is one word of letters and digits, of at most ${WORD_CHARACTERS}`);
    const lower = w.toLowerCase();
    return WORD.test(lower) ? lower : w;
  };
  const pattern = (field: Field) => (item: string) => {
    const p = item.trim().replace(/\*{2,}/g, "*");
    // A control character, or half of a character cut in two (which the database refuses), is no name.
    if (!p || p.length > PATTERN_CHARACTERS || /[\p{Cc}\p{Cs}]/u.test(p)) bad(`each of ${field} is a check name of at most ${PATTERN_CHARACTERS} characters`);
    if ((p.match(/\*/g)?.length ?? 0) > MOST_STARS) bad(`each of ${field} may have at most ${MOST_STARS} wildcards`);
    // Any name at all: CI left out, or counted as it is, in every repository, as an empty list would.
    if (/^\*+$/.test(p)) bad(`each of ${field} names some checks: "*" alone names every one`);
    return p;
  };
  return {
    fix_words: list("fix_words", MOST_WORDS, word("fix_words")),
    bug_labels: list("bug_labels", MOST_WORDS, word("bug_labels")),
    ci_ignore: list("ci_ignore", MOST_PATTERNS, pattern("ci_ignore")),
    ci_only: list("ci_only", MOST_PATTERNS, pattern("ci_only")),
  };
}

const lists = (value: unknown): string[] | null => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : null);

/** What `GET /outcomes/policy` answers with no policy set, and `DELETE` once it is cleared. */
const NONE = { fix_words: null, bug_labels: null, ci_ignore: null, ci_only: null, updated_by: null, updated_at: null };

/** The organisation's policy, as stored, or null with none. */
async function readPolicy(db: OrgDb): Promise<(ReportingPolicy & { updated_by: string }) | null> {
  const [row] = await db.query<Record<string, unknown>>(
    `SELECT fix_words, bug_labels, ci_ignore, ci_only, updated_by, updated_at FROM ee_outcome_policy WHERE org_id = $1`,
    [db.orgId],
  );
  if (!row) return null;
  return {
    fix_words: lists(row.fix_words),
    bug_labels: lists(row.bug_labels),
    ci_ignore: lists(row.ci_ignore),
    ci_only: lists(row.ci_only),
    updated_by: String(row.updated_by),
    updated_at: iso(row.updated_at)!,
  };
}

/**
 * What `GET /prs/policy` answers the Action with, in the request's transaction: the policy
 * while the license has the feature, an expired one included (as reads are), and none without.
 */
export function outcomePolicyHook(ent: Entitlements): (db: OrgDb) => Promise<ReportingPolicy | null> {
  return async (db) => {
    if (!(await ent.can(db, "outcome_policy", "read"))) return null;
    const policy = await readPolicy(db);
    if (!policy) return null;
    const { updated_by: _, ...shown } = policy;
    return shown;
  };
}

/**
 * `GET /outcomes/policy` for anyone signed in, `PUT` for admins while the license is active or in
 * its grace. `DELETE` for admins whatever the license: the Action goes by a policy while the
 * license has the feature, an expired one included, so an admin can always leave every field to
 * the repositories.
 */
export function outcomePolicyApi(ent: Entitlements, now: () => Date = () => new Date()): Extension {
  return (api: Api) => {
    // A policy kept is shown, and can be cleared, whatever license is installed now: one that no
    // longer names the feature must not hide it, to come back unseen with a later one that does.
    requireAdmin(api, "/outcomes/policy", ["PUT", "DELETE"]);
    api.get("/outcomes/policy", async (c) => {
      const db = c.get("db");
      const policy = await readPolicy(db);
      if (!policy) await ent.require(db, "outcome_policy", "read");
      return c.json(policy ?? NONE);
    });
    api.put("/outcomes/policy", async (c) => {
      const db = c.get("db");
      await ent.require(db, "outcome_policy", "write");
      const text = await c.req.text();
      if (Buffer.byteLength(text) > MOST_BODY_BYTES) throw new ApiError(400, "bad_policy", `a policy is at most ${MOST_BODY_BYTES} bytes`);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new ApiError(400, "bad_policy", "send the policy as JSON");
      }
      const policy = checkOutcomePolicy(body);
      const by = c.get("principal").email;
      const at = now().toISOString();
      await db.query(
        `INSERT INTO ee_outcome_policy (org_id, fix_words, bug_labels, ci_ignore, ci_only, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7::timestamptz)
         ON CONFLICT (org_id) DO UPDATE SET fix_words = EXCLUDED.fix_words, bug_labels = EXCLUDED.bug_labels,
           ci_ignore = EXCLUDED.ci_ignore, ci_only = EXCLUDED.ci_only, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [db.orgId, ...FIELDS.map((f) => (policy[f] ? JSON.stringify(policy[f]) : null)), by, at],
      );
      return c.json({ ...policy, updated_by: by, updated_at: at });
    });
    api.delete("/outcomes/policy", async (c) => {
      const db = c.get("db");
      await db.query(`DELETE FROM ee_outcome_policy WHERE org_id = $1`, [db.orgId]);
      return c.json(NONE);
    });
  };
}
