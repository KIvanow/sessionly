// Storing uploaded sessions and answering the dashboard's questions about them.
import {
  costIsFloor,
  parseRepo,
  pricedNothing,
  sessionCovered,
  type ExcludedRepos,
  type FileRow,
  type GroupBy,
  type HeldSessions,
  type KeptAt,
  type OutcomeCheckpoint,
  type OutcomesAt,
  type OutcomesBy,
  type RewriteCheckpoint,
  type Session,
  type SessionDetail,
  type SessionPlace,
  type SessionRow,
  type Totals,
  type Upload,
} from "@sessionly/schema";
import { keptActivities, withKept, withoutCommands } from "./activity.ts";
import type { Principal } from "./auth.ts";
import type { OrgDb } from "./db.ts";
import { asKeptVersion } from "./kept-version.ts";
import { holdPullSessions, matchedBy, spentBy } from "./pulls.ts";
import { RETRY_TOTALS, retriesPer100, retryColumns, retryCoverage } from "./retries.ts";
import { SEEN_AT } from "./seen-at.ts";
import { compareVersions, parseVersion } from "./versions.ts";
import { GOES_UP, OUTSIDE_REPO, withinRepository } from "./within-repo.ts";

export const UNKNOWN = "(unknown)";

/** The version a session's agent named, as SQL of a session: null where it named none, or is not read from its payload yet. */
export const NAMED_VERSION = `nullif(agent_version, '')`;

export class Conflict extends Error {}

/**
 * This address belongs to someone who was removed. A change for them is refused.
 * An upload passes `{ stored: false }` so its answer still says the session was not stored.
 */
export class RemovedPerson extends Error {
  readonly answer: { stored: false } | undefined;
  constructor(answer?: { stored: false }) {
    super("this person has been removed");
    this.answer = answer;
  }
}

const num = (value: unknown): number => (value == null ? 0 : Number(value));
/**
 * A count an upload brings: a number, none below nothing, and none so large
 * that summing an organisation's would leave what a database can add up.
 */
const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, 0), 1e12) : 0;
const numOrNull = (value: unknown): number | null => (value == null ? null : Number(value));
/** A jsonb array of strings, which a driver may hand over parsed or as text. */
const strings = (value: unknown): string[] => {
  const list = typeof value === "string" ? JSON.parse(value) : value;
  return Array.isArray(list) ? list.map(String) : [];
};

/**
 * Whose session an upload is. A token belongs to one person and its uploads
 * are theirs, whatever name the record carries. The exception is a cloud
 * session uploaded with an `env` token: that token sits in an environment
 * several people start sessions in, so the session is filed under the person
 * the platform named, and under the token's own address only if it named
 * nobody.
 */
export function ownerOf(upload: Upload, uploader: Principal): string {
  const s: Session = upload.session ?? {};
  const named = s.user?.email?.trim().toLowerCase() ?? "";
  const cloud = s.runtime?.kind === "cloud";
  return uploader.role === "env" && cloud && /^\S+@\S+$/.test(named) ? named : uploader.email;
}

/** The ages a session's measurement is kept at, the earliest first, and each in seconds. */
export const CHECKPOINTS = ["1d", "7d", "30d"] as const;
const AGE_SECONDS: Record<string, number> = { "1d": 86_400, "7d": 7 * 86_400, "30d": 30 * 86_400 };

/**
 * A checkpoint as it is kept: counts and times, and nothing else an upload
 * may carry with one; and `basis`, what it was measured on, which the
 * server writes (`CHECKPOINT_BASIS`).
 */
type Checkpoint = Required<Omit<RewriteCheckpoint, "checkpoint">> & { basis: number };

/**
 * What a rewrite checkpoint is measured on now: the repository's files
 * alone, in the checkout of a worktree that is gone, as Sessionly 0.14.0
 * (`COUNTED_ON`) and after measures it. One measured before, on every file
 * a session touched (a scratch file in `/tmp` too), is not kept: an age
 * that is past is not measured again, so it is simply gone. A kept one
 * without it is of before.
 */
export const CHECKPOINT_BASIS = 2;

/** The first collector whose checkpoints are of `CHECKPOINT_BASIS`. */
export const COUNTED_ON = "0.14.0";

/**
 * Whether a checkpoint, kept or in a payload, is of `CHECKPOINT_BASIS`: it
 * says so, or says nothing of it and the collector of the payload it was
 * kept with (`collectorVersion`) measures on it. A server from before this
 * keeps one as it was sent, without `basis`, beside this one.
 */
export const ofBasis = (c: unknown, collectorVersion?: unknown): boolean => {
  if (typeof c !== "object" || c === null) return false;
  const basis = (c as { basis?: unknown }).basis;
  if (basis === undefined) return measuresOnBasis(collectorVersion);
  return typeof basis === "number" && basis >= CHECKPOINT_BASIS;
};

/** Whether a collector of this version measures checkpoints on `CHECKPOINT_BASIS`. */
export function measuresOnBasis(collectorVersion: unknown): boolean {
  const version = typeof collectorVersion === "string" ? parseVersion(collectorVersion) : null;
  return version !== null && compareVersions(version, parseVersion(COUNTED_ON)!) >= 0;
}

/**
 * A payload as it is kept now: of its repository's files alone
 * (`withinRepository`), and with only the checkpoints of
 * `CHECKPOINT_BASIS`. What is read of a session stored before, until it is
 * made so after the server has started (`keepWithinRepository` in db.ts).
 */
export function storedNow(payload: Upload): Upload {
  const out = { ...withinRepository(payload) };
  if (Array.isArray(out.checkpoints)) {
    const kept = out.checkpoints.filter((c) => ofBasis(c, payload.session?.collector_version));
    if (kept.length) out.checkpoints = kept;
    else delete out.checkpoints;
  }
  return out;
}

/**
 * The checkpoints a session has once an upload is stored, by age. The rule
 * is the ledger's (`rewrite_checkpoints` in crates/sessionly/src/ledger.rs):
 * a checkpoint belongs to the end of the session its age was counted from,
 * and the first one kept for an age of that end stays. So one kept is never
 * replaced: a machine whose ledger was lost measures again later, and that
 * is not what was there on the day. One of another end than the session has
 * now, kept or brought, is of a session that went on since, and is none; so
 * a session with no end has none. Of what an upload brings, a measurement
 * taken before the session was as old as the age it is for is not taken.
 * Nor is any of before `CHECKPOINT_BASIS`: one kept without it, unless the
 * collector of the payload kept with it (`keptBy`) measures on it, or one an
 * upload of a collector before `COUNTED_ON` brings, but for one a copy
 * (`copied`) brings that says it is of it.
 */
export function mergeCheckpoints(
  kept: unknown,
  upload: Upload,
  { copied = false, keptBy }: { copied?: boolean; keptBy?: unknown } = {},
): Record<string, Checkpoint> {
  const ended = Date.parse(upload.session?.ended_at ?? "");
  const out: Record<string, Checkpoint> = {};
  const take = (name: unknown, c: Partial<Checkpoint> | null | undefined, by?: unknown) => {
    if (!CHECKPOINTS.includes(name as never) || !c || out[name as string]) return;
    if (!ofBasis(c, by)) return;
    if (timeOf(c.ended_at) !== ended) return;
    const at = timeOf(c.measured_at);
    if (Number.isNaN(at) || at - ended < AGE_SECONDS[name as string]! * 1000) return;
    out[name as string] = {
      added: count(c.added),
      surviving: Math.min(count(c.surviving), count(c.added)),
      measured_at: new Date(at).toISOString(),
      age_seconds: count(c.age_seconds),
      ended_at: new Date(ended).toISOString(),
      basis: CHECKPOINT_BASIS,
    };
  };
  const before = typeof kept === "string" ? JSON.parse(kept) : kept;
  for (const [name, c] of Object.entries((before ?? {}) as Record<string, Checkpoint>)) take(name, c, keptBy);
  // What the collector says of what it measured on is its version: one from before measured on every file.
  // A copy this server made (`importDemo`) brings what it kept, which says what it was measured on.
  const onBasis = measuresOnBasis(upload.session?.collector_version);
  for (const c of Array.isArray(upload.checkpoints) ? upload.checkpoints : []) {
    if (onBasis) take(c?.checkpoint, { ...c, basis: CHECKPOINT_BASIS });
    else if (copied) take(c?.checkpoint, c as Partial<Checkpoint>);
  }
  return out;
}

/** An age's outcome count as it is kept: counts and times, and nothing else an upload may carry with one. */
type OutcomeAt = Required<Omit<OutcomeCheckpoint, "checkpoint">>;

/** The counts of an age's commits another agent's sessions made. */
const BY_AGENT_FIELDS = [
  "fix_commits",
  "likely_fix_commits",
  "lines_fixed",
  "revert_commits",
  "lines_reverted",
  "rework_commits",
  "lines_reworked",
] as const satisfies readonly (keyof OutcomesBy)[];

/** A time as an upload sends one, or none (NaN): an older server's payload may hold anything in its place. */
const timeOf = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN);

/** An agent is named as an upload names one: a short word, no more. */
export const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** No more agents than there are: the binary sends one entry for each agent. */
const MOST_AGENTS = 16;

/** Which branches an age's commits were read on, as the binary names them. Any other is `unknown`, as a reader maps an enum's. */
const SCOPES = ["head_and_default", "head_only"] as const;

/** Of an age's commits, the other agents' share: one entry for each agent, and between them no more than the age's own counts. */
function byAgentOf(o: Partial<OutcomeAt>, age: Omit<OutcomesBy, "source">): OutcomesBy[] {
  const out: OutcomesBy[] = [];
  const seen = new Set<string>();
  const left = { ...age };
  for (const b of Array.isArray(o.by_agent) ? o.by_agent : []) {
    if (out.length === MOST_AGENTS) break;
    if (!b || typeof b !== "object") continue;
    // A name, or none: anything else an older server's payload holds is not made one.
    const source = typeof b.source === "string" ? b.source : "";
    if (!AGENT_NAME.test(source) || seen.has(source)) continue;
    seen.add(source);
    const entry = { source } as OutcomesBy;
    // Likely fixes after fixes, and no more of them than its fixes: what it is not left takes nothing from the next.
    for (const field of BY_AGENT_FIELDS) {
      const asked = field === "likely_fix_commits" ? Math.min(count(b[field]), entry.fix_commits) : count(b[field]);
      entry[field] = Math.min(asked, left[field]);
      left[field] -= entry[field];
    }
    out.push(entry);
  }
  return out.sort((a, b) => a.source.localeCompare(b.source));
}

/**
 * The outcome counts a session has once an upload is stored, by age. The
 * rule is `mergeCheckpoints`', as the ledger's is for both: one kept is never
 * replaced, one of another end than the session has now is none, and of
 * what an upload brings, one counted before the session was that old is not
 * taken. A count is of the history up to that age, so a later one would be
 * the same; keeping the first keeps it so when the history is rewritten.
 */
export function mergeOutcomes(kept: unknown, upload: Upload): Record<string, OutcomeAt> {
  const ended = timeOf(upload.session?.ended_at);
  const out: Record<string, OutcomeAt> = {};
  const take = (name: unknown, o: Partial<OutcomeAt> | null | undefined) => {
    if (!CHECKPOINTS.includes(name as never) || !o || out[name as string]) return;
    if (timeOf(o.ended_at) !== ended) return;
    const at = timeOf(o.computed_at);
    if (Number.isNaN(at) || at - ended < AGE_SECONDS[name as string]! * 1000) return;
    const counts = {
      fix_commits: count(o.fix_commits),
      likely_fix_commits: Math.min(count(o.likely_fix_commits), count(o.fix_commits)),
      lines_fixed: count(o.lines_fixed),
      rework_commits: count(o.rework_commits),
      lines_reworked: count(o.lines_reworked),
      revert_commits: count(o.revert_commits),
      lines_reverted: count(o.lines_reverted),
    };
    const lines_tracked = count(o.lines_tracked);
    out[name as string] = {
      lines_tracked,
      // None from a sessionly that does not say.
      lines_landed: typeof o.lines_landed === "number" ? Math.min(count(o.lines_landed), lines_tracked) : null,
      ...counts,
      relanded: o.relanded === true,
      computed_at: new Date(at).toISOString(),
      age_seconds: count(o.age_seconds),
      ended_at: new Date(ended).toISOString(),
      late: o.late === true,
      scope: SCOPES.includes(o.scope as never) ? o.scope! : "unknown",
      by_agent: byAgentOf(o, counts),
    };
  };
  const before = typeof kept === "string" ? JSON.parse(kept) : kept;
  for (const [name, o] of Object.entries((before ?? {}) as Record<string, OutcomeAt>)) take(name, o);
  // As an upload, or a payload a server from before outcomes kept, has them: an entry that is not one is none.
  for (const o of Array.isArray(upload.outcomes) ? upload.outcomes : []) {
    if (o && typeof o === "object") take(o.checkpoint, o);
  }
  return out;
}

/**
 * What storing an upload did. `excluded` means the repository is stopped, so
 * nothing was stored. An address that belongs to someone who was removed
 * throws `RemovedPerson` instead, and nothing is stored.
 */
export type StoreResult = {
  stored: boolean;
  excluded?: true;
  /** Stored, and what decides which pull requests it counts in is not what it was (`matchedBy`). */
  changed?: boolean;
  /** Stored, and what it cost, or on which branches, is not what it was (`spentBy`): its pull requests are charged again. */
  spent?: boolean;
};

/**
 * What a session cost, as it is kept: none for a partial estimate that
 * priced nothing (`pricedNothing` in @sessionly/schema). The same was done
 * to those already kept, in db.ts.
 */
function costOf(s: NonNullable<Upload["session"]>): number | null {
  return pricedNothing(s.cost, s.usage) ? null : (s.cost?.total_usd ?? null);
}

/** True for what a pull request's number can be: a whole number that the database's integer holds. */
const isPullNumber = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 2_147_483_647;

/** Where a session ran as it was sent, which stops it, but as it is stored: a scratch directory's path is not kept. */
function placeOf(sent: Upload, kept: Upload): SessionPlace {
  const s = kept.session ?? {};
  return { repo: s.repo?.remote ?? s.repo?.root ?? null, root: s.repo?.root ?? null, cwd: sent.session?.cwd ?? null };
}

/**
 * Whether `storeUpload` would turn this upload away as things are now: its
 * person was removed or stopped the repository, the session is someone
 * else's, or it is a later sandbox's with less of a cloud session than is
 * kept. Asked before a cloud session's commands are read (activity.ts), so
 * that none is read for an upload nothing is kept of. It takes no lock, and
 * `storeUpload` decides again when it stores.
 */
export async function wouldRefuse(db: OrgDb, sent: Upload, uploader: Principal): Promise<boolean> {
  const upload = withinRepository(sent);
  const s: Session = upload.session ?? {};
  const owner = ownerOf(upload, uploader);
  if (await personRemoved(db, owner)) return true;
  if (await submissionStopped(db, owner, placeOf(sent, upload))) return true;
  const [existing] = await db.query<{ owner_email: string; runtime: string | null; prompts: number }>(
    `SELECT owner_email, runtime, prompts FROM sessions
     WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4`,
    [db.orgId, s.machine_id, s.source, s.session_id],
  );
  if (!existing) return false;
  if (existing.owner_email !== owner && !(uploader.role === "env" && existing.owner_email === uploader.email)) return true;
  return existing.runtime === "cloud" && s.runtime?.kind === "cloud" && (s.counts?.prompts ?? 0) < Number(existing.prompts);
}

/**
 * Store one session, replacing an earlier upload of the same session.
 * `stored` is false when what the server has was kept instead, or when the
 * person has stopped the repository (then a copy of theirs is removed).
 * Someone who was removed refuses the upload.
 */
export async function storeUpload(db: OrgDb, sent: Upload, uploader: Principal, { copy = false }: { copy?: boolean } = {}): Promise<StoreResult> {
  // Of the files it names, the repository's: an older collector sent the others too.
  // And never a whole shell command (activity.ts): the route takes them out as it reads them, and this is for any other way in.
  const upload = withinRepository(withoutCommands(sent));
  const s: Session = upload.session ?? {};
  const owner = { email: ownerOf(upload, uploader) };
  const cloud = s.runtime?.kind === "cloud";
  const counts = s.counts ?? {};
  const key = [db.orgId, s.machine_id, s.source, s.session_id];
  // A session in no repository is filed under none: where it ran is no repository.
  const repoName = s.repo?.remote ?? s.repo?.root ?? null;
  const place = placeOf(sent, upload);
  // A row filed under the environment's own address is this person's too:
  // storing this would have moved it to them.
  const mayRefile = uploader.role === "env" ? uploader.email : null;
  // Before the row is read: stopping the repository removes what is there.
  await oneAtATime(db, owner.email, "storing");
  // After the lock. A removal that is deleting their sessions has either
  // finished, and this sees it, or it is waiting for this upload to commit
  // and will delete what this stores.
  if (await personRemoved(db, owner.email)) throw new RemovedPerson({ stored: false });
  if (await submissionStopped(db, owner.email, place)) {
    await dropOwn(db, key, owner.email, mayRefile, copy);
    return { stored: false, excluded: true };
  }
  // One upload of a session at a time, its first too, when there is no row
  // yet to hold: two at once would each find none, and the later would
  // replace the checkpoints the earlier brought.
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`sessionly-session:${key.join("\n")}`]);
  // Read with the row held: another upload of this same session waits for
  // this one, and compares with what it left. (Uploads of other sessions do not wait.)
  const before = await matchedBy(db, { machine_id: s.machine_id!, source: s.source!, session_id: s.session_id! }, { hold: true });
  const spentBefore = await spentBy(db, { machine_id: s.machine_id!, source: s.source!, session_id: s.session_id! });
  // The payload's outcomes as text, as `keepOutcomesFromPayloads` (db.ts) reads them: a driver would hand a JSON string over as one.
  const [existing] = await db.query<{
    owner_email: string;
    runtime: string | null;
    prompts: number;
    checkpoints: unknown;
    kept_by: string | null;
    outcomes: unknown;
    outcomes_in_payload: string | null;
    calls: string | null;
  }>(
    `SELECT owner_email, runtime, prompts, checkpoints, payload #>> '{session,collector_version}' AS kept_by,
            outcomes, (payload->'outcomes')::text AS outcomes_in_payload,
            ${cloud ? `(payload #> '{session,tool_calls}')::text` : "NULL"} AS calls
     FROM sessions
     WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4`,
    key,
  );
  if (existing && existing.owner_email !== owner.email) {
    // A session first filed under the environment's own address (the
    // platform had not named anyone yet) moves to its person.
    const refiled = uploader.role === "env" && existing.owner_email === uploader.email;
    if (!refiled) throw new Conflict("this session was uploaded by someone else");
  }
  // A cloud session can outlive its sandbox. The next sandbox has seen only
  // what happened since it started: what it sends must not replace more.
  // `wouldRefuse` has this rule too.
  if (existing?.runtime === "cloud" && cloud && (counts.prompts ?? 0) < Number(existing.prompts)) {
    return { stored: false };
  }
  const usage = s.usage ?? [];
  const rewrite = upload.rewrite ?? null;
  // Kept in the payload too, which is what the session's page reads and what a copy is made from (demo.ts).
  const checkpoints = mergeCheckpoints(existing?.checkpoints, upload, { copied: copy, keptBy: existing?.kept_by });
  // Those a server from before outcomes kept are in the payload alone until
  // `keepOutcomesFromPayloads` gets to the row, beside those kept here before
  // when it ran beside this one or was gone back to: kept already, by the
  // same rule (those kept here first, then the payload's for an age they lack;
  // one of another end than this upload's is none), so that an upload without
  // them does not drop them first.
  const outcomesBefore =
    existing &&
    mergeOutcomes(existing.outcomes, {
      session: s,
      outcomes: existing.outcomes_in_payload == null ? [] : JSON.parse(existing.outcomes_in_payload),
    } as Upload);
  const outcomes = mergeOutcomes(outcomesBefore, upload);
  const { checkpoints: _sent, outcomes: _sentOutcomes, ...rest } = upload;
  const kept = CHECKPOINTS.filter((name) => checkpoints[name]).map((name) => ({ checkpoint: name, ...checkpoints[name]! }));
  const keptOutcomes = CHECKPOINTS.filter((name) => outcomes[name]).map((name) => ({ checkpoint: name, ...outcomes[name]! }));
  // What a model said of a cloud session's commands (activity.ts) was read before this upload
  // waited for the model. Read again here, with the row held: an upload of the same session that
  // was stored meanwhile may have brought answers this one has none for.
  const named = cloud && existing?.calls && rest.session ? { session: withKept(rest.session, keptActivities(existing.calls)) } : {};
  const payload: Upload = {
    ...rest,
    ...named,
    ...(kept.length ? { checkpoints: kept } : {}),
    ...(keptOutcomes.length ? { outcomes: keptOutcomes } : {}),
  };
  const columns: Record<string, unknown> = {
    org_id: db.orgId,
    machine_id: s.machine_id,
    source: s.source,
    session_id: s.session_id,
    owner_email: owner.email,
    runtime: s.runtime?.kind ?? null,
    runtime_id: s.runtime?.id ?? null,
    // An empty one is none: the session is then its uploader's.
    user_email: s.user?.email || null,
    user_name: s.user?.name ?? null,
    repo: repoName,
    repo_root: place.root,
    cwd: s.cwd ?? null,
    branch: s.repo?.branch ?? null,
    title: s.title ?? null,
    started_at: s.started_at ?? null,
    ended_at: s.ended_at ?? null,
    duration_ms: s.duration_ms ?? null,
    active_ms: s.active_ms ?? 0,
    cost_usd: costOf(s),
    cost_source: s.cost?.source ?? null,
    unpriced_requests: s.cost?.unpriced_requests ?? 0,
    primary_model: s.models?.[0] ?? null,
    models: JSON.stringify(s.models ?? []),
    input_tokens: usage.reduce((sum, u) => sum + (u.input_tokens ?? 0), 0),
    output_tokens: usage.reduce((sum, u) => sum + (u.output_tokens ?? 0), 0),
    prompts: counts.prompts ?? 0,
    tool_calls: counts.tool_calls ?? 0,
    tool_failures: counts.tool_failures ?? 0,
    ...retryColumns(s.source!, payload.session?.tool_calls),
    subagents: counts.subagents ?? 0,
    // A collector that counts an agent's review runs sends the count, 0 too;
    // one that does not read that agent's review commands sends none.
    review_runs: counts.reviews ?? null,
    // Those that can be a pull request's number: what is sent as one is any number at all.
    review_pulls: JSON.stringify([...new Set((s.reviews ?? []).flatMap((run) => (isPullNumber(run.pull_number) ? [run.pull_number] : [])))].sort((a, b) => a - b)),
    reviews: (s.reviews ?? []).length > 0 ? JSON.stringify(s.reviews) : null,
    files_changed: counts.files_changed ?? 0,
    lines_added: counts.lines_added ?? 0,
    lines_removed: counts.lines_removed ?? 0,
    content: s.content ?? "metadata",
    captured_by: s.captured_by ?? null,
    captured_from_start: s.captured_from_start ?? true,
    collector_version: s.collector_version ?? null,
    rw_files_measured: rewrite?.files_measured ?? null,
    rw_files_rewritten: rewrite?.files_rewritten ?? null,
    rw_lines_added: rewrite?.lines_added ?? null,
    rw_lines_surviving: rewrite?.lines_surviving ?? null,
    rw_measured_at: rewrite?.measured_at ?? null,
    checkpoints: JSON.stringify(checkpoints),
    outcomes: JSON.stringify(outcomes),
    // `hashed_lines` and `agent_version` are not here: the database keeps them itself as a payload is stored.
    payload: JSON.stringify(payload),
    // A copy made by `importDemo` (demo.ts). Any other upload of the session makes it its uploader's.
    copied: copy,
    // Of its repository's files only, as made so above: `keepWithinRepository` (db.ts) passes it over.
    // Said as false, which the database keeps as true (`sessions_kept_as_now` in db.ts): a payload
    // written without it, by a server from before this, is looked at again.
    paths_checked: false,
  };
  const names = Object.keys(columns);
  const casts: Record<string, string> = {
    models: "::jsonb",
    payload: "::jsonb",
    retry_breakdown: "::jsonb",
    retry_reasons: "::jsonb",
    checkpoints: "::jsonb",
    outcomes: "::jsonb",
    review_pulls: "::jsonb",
    reviews: "::jsonb",
  };
  const placeholders = names.map((name, i) => `$${i + 1}${casts[name] ?? ""}`);
  const updates = names
    .filter((name) => !["org_id", "machine_id", "source", "session_id"].includes(name))
    // As said here, not as the row to insert was kept: that is true already.
    .map((name) => {
      if (name === "paths_checked") return "paths_checked = false";
      if (name === "retry_breakdown") return `retry_breakdown = EXCLUDED.retry_breakdown || '{"fresh":true}'::jsonb`;
      return `${name} = EXCLUDED.${name}`;
    });
  // The check above read the row a moment ago. If someone else stored this
  // very session in between, it is theirs: the update is skipped, not won by
  // whoever came last. A copy replaces only a copy.
  const stored = await db.query(
    `INSERT INTO sessions (${names.join(", ")}) VALUES (${placeholders.join(", ")})
     ON CONFLICT (org_id, machine_id, source, session_id)
     DO UPDATE SET ${updates.join(", ")}, updated_at = now()
     WHERE (sessions.owner_email = EXCLUDED.owner_email OR sessions.owner_email = $${names.length + 1})
       ${copy ? "AND sessions.copied" : ""}
     RETURNING 1`,
    [...Object.values(columns), mayRefile],
  );
  if (stored.length === 0) throw new Conflict("this session was uploaded by someone else");
  if (uploader.tokenId && !cloud && !copy) await noteMachineToken(db, owner.email, s.machine_id!, uploader.tokenId);
  const after = await matchedBy(db, { machine_id: s.machine_id!, source: s.source!, session_id: s.session_id! });
  const spentAfter = await spentBy(db, { machine_id: s.machine_id!, source: s.source!, session_id: s.session_id! });
  return { stored: true, changed: after !== before, spent: spentAfter !== spentBefore };
}

/** That a person's machine uploaded with this token just now: what names the machine (inventory.ts). */
async function noteMachineToken(db: OrgDb, email: string, machineId: string, tokenId: string): Promise<void> {
  await db.query(
    `INSERT INTO machine_tokens (org_id, owner_email, machine_id, token_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, owner_email, machine_id, token_id) DO UPDATE SET last_seen_at = clock_timestamp()`,
    [db.orgId, email, machineId, tokenId],
  );
}

/**
 * Storing a person's session and stopping a repository of theirs take turns.
 * Otherwise each could finish without seeing what the other wrote, and a
 * session would stay in a repository that is stopped. Uploads do not wait
 * for one another. Held until the transaction ends.
 */
async function oneAtATime(db: OrgDb, email: string, doing: "storing" | "stopping"): Promise<void> {
  const lock = doing === "stopping" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  await db.query(`SELECT ${lock}(hashtext($1))`, [`sessionly-stop:${db.orgId}:${email}`]);
}

/**
 * Hold uploads of this address until the transaction ends. Deleting their
 * sessions takes the same turn as stopping a repository: an upload that is
 * already storing finishes first, and one that waits finds them removed.
 */
export async function holdUploads(db: OrgDb, email: string): Promise<void> {
  await oneAtATime(db, email, "stopping");
}

/** True when this address belongs to someone who was removed. */
async function personRemoved(db: OrgDb, email: string): Promise<boolean> {
  const [row] = await db.query(`SELECT 1 AS gone FROM users WHERE org_id = $1 AND email = $2 AND removed_at IS NOT NULL`, [
    db.orgId,
    email,
  ]);
  return row != null;
}

/**
 * Delete this person's copy of one session, if it is theirs. `refiled` is the
 * address of the environment uploading it, whose copy is this person's too.
 */
async function dropOwn(db: OrgDb, key: unknown[], email: string, refiled: string | null, copy = false): Promise<void> {
  // A copy drops only a copy: one uploaded by this name is not what stopping the repository was about.
  const removed = await db.query(
    `DELETE FROM sessions
     WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4
       AND (owner_email = $5 OR owner_email = $6) ${copy ? "AND copied" : ""}
     RETURNING machine_id, source, session_id`,
    [...key, email, refiled],
  );
  await forgetLines(db, removed);
}

/**
 * A deleted session's lines go from the pull requests that kept which ones
 * they were, and with them what it contributed to each and was charged
 * there: its cost is in no pull request from then on. That it had lines
 * there, and how many, stays: the pull request then says a session of it
 * was deleted since.
 *
 * Without them its lines in each count whole, as `weigh` counts those of a
 * pull request whose lines were not kept. They go from all its pull requests
 * at once, so none is left with lines shared out with them, and what the
 * other sessions' lines count as is their own affair.
 */
export async function forgetLines(db: OrgDb, sessions: Record<string, unknown>[]): Promise<void> {
  if (sessions.length === 0) return;
  // After any report that is storing these now: it then finds the session gone, or this finds what it stored.
  await holdPullSessions(db);
  await db.query(
    `UPDATE pull_sessions p SET matched = NULL, opened_matched = NULL, weight = p.lines, opened_weight = p.opened_lines, opened_kept = NULL, opened_here = NULL,
            contributed = NULL, gone = NULL, gone_opened = NULL, charged_usd = NULL, charged_as_usd = NULL
     FROM jsonb_to_recordset($2::jsonb) AS gone(machine_id text, source text, session_id text)
     WHERE p.org_id = $1 AND p.machine_id = gone.machine_id AND p.source = gone.source
       AND p.session_id = gone.session_id
       AND (p.matched IS NOT NULL OR p.opened_matched IS NOT NULL OR p.contributed IS NOT NULL OR p.charged_usd IS NOT NULL)`,
    [db.orgId, JSON.stringify(sessions.map((s) => ({ machine_id: s.machine_id, source: s.source, session_id: s.session_id })))],
  );
}

/** Whether this person stopped the repository a session is filed under, or a folder it ran in. */
async function submissionStopped(db: OrgDb, email: string, place: SessionPlace): Promise<boolean> {
  const rules = await db.query<{ repo: string }>(
    `SELECT repo FROM repo_exclusions WHERE org_id = $1 AND owner_email = $2`,
    [db.orgId, email],
  );
  return rules.some((rule) => sessionCovered(place, rule.repo));
}

/** The repositories this person stopped, in name order, and how often they allowed one again. */
export async function listExcluded(db: OrgDb, email: string): Promise<ExcludedRepos> {
  const rows = await db.query<{ repo: string }>(
    `SELECT repo FROM repo_exclusions WHERE org_id = $1 AND owner_email = $2 ORDER BY repo`,
    [db.orgId, email],
  );
  const [allowed] = await db.query<{ times: number }>(
    `SELECT times FROM repos_allowed_again WHERE org_id = $1 AND owner_email = $2`,
    [db.orgId, email],
  );
  return { repos: rows.map((row) => row.repo), allowed_again: num(allowed?.times) };
}

/**
 * The sessions of this person the server has from one machine. A machine
 * asks after a repository was allowed again: what it sent and is not here
 * was deleted, and is sent again.
 */
export async function heldSessions(db: OrgDb, email: string, machine: string): Promise<HeldSessions> {
  const sessions = await db.query<{ source: string; session_id: string }>(
    `SELECT source, session_id FROM sessions
     WHERE org_id = $1 AND owner_email = $2 AND machine_id = $3 ORDER BY source, session_id`,
    [db.orgId, email, machine],
  );
  return { sessions };
}

/**
 * Stop `raw` for this person and delete the sessions of theirs it covers.
 * Doing it again deletes any that arrived since.
 */
export async function excludeRepo(
  db: OrgDb,
  email: string,
  raw: unknown,
): Promise<{ repo: string; sessions_removed: number; covers_folders: boolean }> {
  const parsed = parseRepo(raw);
  if (!parsed.ok) throw new RepoNameError(parsed.error);
  const { repo, coversFolders } = parsed.name;
  await oneAtATime(db, email, "stopping");
  // After the lock, so a removal that is deleting what they stopped has
  // either finished or is waiting. A preference must not land after it.
  if (await personRemoved(db, email)) throw new RemovedPerson();
  await db.query(
    `INSERT INTO repo_exclusions (org_id, owner_email, repo) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, owner_email, repo) DO NOTHING`,
    [db.orgId, email, repo],
  );
  // Which sessions the name covers is decided by the one rule everything
  // else uses, on the few places this person's sessions are from.
  const places = await db.query<{ repo: string | null; root: string | null; cwd: string | null }>(
    `SELECT DISTINCT repo, repo_root AS root, cwd FROM sessions WHERE org_id = $1 AND owner_email = $2`,
    [db.orgId, email],
  );
  const gone = places.filter((place) => sessionCovered(place, repo));
  if (gone.length === 0) return { repo, sessions_removed: 0, covers_folders: coversFolders };
  const removed = await db.query(
    `DELETE FROM sessions s
     USING unnest($3::text[], $4::text[], $5::text[]) AS gone(repo, root, cwd)
     WHERE s.org_id = $1 AND s.owner_email = $2
       AND s.repo IS NOT DISTINCT FROM gone.repo
       AND s.repo_root IS NOT DISTINCT FROM gone.root
       AND s.cwd IS NOT DISTINCT FROM gone.cwd
     RETURNING s.machine_id, s.source, s.session_id`,
    [db.orgId, email, gone.map((place) => place.repo), gone.map((place) => place.root), gone.map((place) => place.cwd)],
  );
  await forgetLines(db, removed);
  return { repo, sessions_removed: removed.length, covers_folders: coversFolders };
}

/** Allow a repository again. Returns its name, or null if it was not stopped. Nothing deleted is restored. */
export async function includeRepo(db: OrgDb, email: string, raw: unknown): Promise<string | null> {
  const parsed = parseRepo(raw);
  if (!parsed.ok) throw new RepoNameError(parsed.error);
  await oneAtATime(db, email, "stopping");
  if (await personRemoved(db, email)) throw new RemovedPerson();
  const rows = await db.query<{ repo: string }>(
    `DELETE FROM repo_exclusions WHERE org_id = $1 AND owner_email = $2 AND repo = $3 RETURNING repo`,
    [db.orgId, email, parsed.name.repo],
  );
  if (!rows[0]) return null;
  // What stopping deleted may be sent again from now on. Each machine of
  // this person sees the number change and asks what is still here.
  await db.query(
    `INSERT INTO repos_allowed_again (org_id, owner_email, times) VALUES ($1, $2, 1)
     ON CONFLICT (org_id, owner_email) DO UPDATE SET times = repos_allowed_again.times + 1`,
    [db.orgId, email],
  );
  return rows[0].repo;
}

/** `parseRepo` refused the name. The route says so as a 400. */
export class RepoNameError extends Error {}

/**
 * Take back one session its uploader no longer has: what it held is now part
 * of another session, which a second copy here would count twice. Only the
 * person it is filed under can: for an `env` token that is its own address,
 * so a cloud session filed under whoever started it stays. Returns whether
 * there was one to remove.
 */
export async function removeUpload(
  db: OrgDb,
  uploader: Principal,
  key: { machine_id: string; source: string; session_id: string },
): Promise<boolean> {
  const removed = await db.query(
    `DELETE FROM sessions
     WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4 AND owner_email = $5
     RETURNING machine_id, source, session_id`,
    [db.orgId, key.machine_id, key.source, key.session_id, uploader.email],
  );
  await forgetLines(db, removed);
  return removed.length > 0;
}

export type { GroupBy };

export interface Filters {
  /** Substring of the uploader's email. */
  user?: string;
  /** The uploader's address exactly. `user` is a substring, so it counts other people too. */
  user_is?: string;
  /** Substring of the repository. */
  repo?: string;
  /** The repository exactly, as a summary by repository names it. */
  repo_is?: string;
  /** Substring of any model used. */
  model?: string;
  /** The session's main model exactly, as a summary by model names it. */
  model_is?: string;
  /** The agent exactly: `claude-code`, `cursor`, `grok`, `codex` or `opencode`. */
  tool?: string;
  /**
   * The version of the agent exactly, as a summary by version names it after
   * the agent: `(unknown)` for sessions that name none. Of every agent with
   * that version, unless `tool` says which.
   */
  agent_version_is?: string;
  /** Where it ran: `cloud`, or `local` for a person's own machine. */
  runtime?: string;
  /** Substring of the title, repository, branch, or anything in the record. */
  q?: string;
  since?: string;
  until?: string;
  /** Lines added, from `lines_min` and to below `lines_max`: how large the work was. */
  lines_min?: number;
  lines_max?: number;
}

/**
 * WHERE clause for what `viewer` may see, narrowed by `filters`. It always
 * starts with the viewer's organisation: an admin sees all of it, anyone
 * else their own sessions in it.
 */
/** An admin sees everyone's sessions, and so does a viewer of the organisation a repository is shown in. */
export const seesAll = (p: Principal): boolean => p.role === "admin" || p.role === "viewer";

export function where(viewer: Principal, filters: Filters): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const bind = (value: unknown) => `$${params.push(value)}`;
  const like = (text: string) => bind(`%${text.replace(/[\\%_]/g, "\\$&")}%`);
  const conditions: string[] = [`org_id = ${bind(viewer.orgId)}`];
  if (!seesAll(viewer)) conditions.push(`owner_email = ${bind(viewer.email)}`);
  if (filters.user) conditions.push(`owner_email ILIKE ${like(filters.user)}`);
  if (filters.user_is) conditions.push(`owner_email = ${bind(filters.user_is)}`);
  if (filters.repo) conditions.push(`repo ILIKE ${like(filters.repo)}`);
  if (filters.repo_is === UNKNOWN) conditions.push(`repo IS NULL`);
  else if (filters.repo_is) conditions.push(`repo = ${bind(filters.repo_is)}`);
  if (filters.model) conditions.push(`models::text ILIKE ${like(filters.model)}`);
  if (filters.model_is === UNKNOWN) conditions.push(`primary_model IS NULL`);
  else if (filters.model_is) conditions.push(`primary_model = ${bind(filters.model_is)}`);
  if (filters.tool) conditions.push(`source = ${bind(filters.tool)}`);
  // One not read from its payload yet (null) names none that is known, as a summary by version has it.
  // What is asked for is cut as a version is kept, by the database as it does that: nothing but blanks is no filter.
  if (filters.agent_version_is) {
    const asked = asKeptVersion(`${bind(filters.agent_version_is)}::text`);
    conditions.push(
      `CASE ${asked} WHEN '' THEN true WHEN '${UNKNOWN}' THEN ${NAMED_VERSION} IS NULL ELSE agent_version = ${asked} END`,
    );
  }
  if (filters.runtime === "local") conditions.push(`runtime IS NULL`);
  else if (filters.runtime) conditions.push(`runtime = ${bind(filters.runtime)}`);
  if (filters.q) {
    const p = like(filters.q);
    conditions.push(
      `(title ILIKE ${p} OR repo ILIKE ${p} OR branch ILIKE ${p} OR session_id ILIKE ${p}
        OR (payload->'session'->'prompts')::text ILIKE ${p}
        OR (payload->'session'->'files')::text ILIKE ${p})`,
    );
  }
  // By when a session is seen (`SEEN_AT`): one that says no start is of the time it came.
  if (filters.since) conditions.push(`${SEEN_AT} >= ${bind(filters.since)}::timestamptz`);
  if (filters.until) conditions.push(`${SEEN_AT} < ${bind(filters.until)}::timestamptz`);
  if (filters.lines_min !== undefined) conditions.push(`lines_added >= ${bind(filters.lines_min)}`);
  if (filters.lines_max !== undefined) conditions.push(`lines_added < ${bind(filters.lines_max)}`);
  return { sql: `WHERE ${conditions.join(" AND ")}`, params };
}

/** What a summary can be grouped by, and what a group's key is then, as SQL of a session. */
export const GROUP_KEY: Record<GroupBy, string> = {
  user: `owner_email`,
  repo: `coalesce(repo, '${UNKNOWN}')`,
  model: `coalesce(primary_model, '${UNKNOWN}')`,
  tool: `source`,
  day: `to_char(${SEEN_AT} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
  runtime: `coalesce(runtime, 'local')`,
  // The agent, a blank, the version: none of the agents' names has a blank in it, and a version begins with
  // none. The agent is also the one in the group's `tools`, for whoever would not take the key apart.
  agent_version: `source || ' ' || coalesce(${NAMED_VERSION}, '${UNKNOWN}')`,
};

/** The groupings a summary takes, as they are named when one that is not is asked for. */
export const GROUPINGS = Object.keys(GROUP_KEY) as GroupBy[];

/**
 * What each session is charged to pull requests (`pull_sessions.charged_usd`,
 * see `charge` in pulls.ts): to those merged or open, and to those closed
 * without merging. Joined to `sessions`, one row for each.
 */
const CHARGED = `LEFT JOIN LATERAL (
    SELECT coalesce(sum(p.charged_usd) FILTER (WHERE r.state <> 'closed'), 0) AS in_live,
           coalesce(sum(p.charged_usd) FILTER (WHERE r.state = 'closed'), 0) AS in_closed
    FROM pull_sessions p JOIN pull_requests r ON r.org_id = p.org_id AND r.repo = p.repo AND r.number = p.number
    WHERE p.org_id = sessions.org_id AND p.machine_id = sessions.machine_id AND p.source = sessions.source
      AND p.session_id = sessions.session_id
  ) charged ON true`;

/** No more of a session than it cost: one stored a moment ago with a lower cost is charged again after. (A cost below nothing counts as none.) */
const IN_LIVE = `least(charged.in_live, greatest(coalesce(cost_usd, 0), 0))`;

/** A session whose cost leaves requests out (to models without a known price): the cost is then a floor. `costIsFloor` in @sessionly/schema, as SQL. */
const COST_PARTIAL = `cost_usd IS NOT NULL AND (cost_source = 'partial_estimate' OR unpriced_requests > 0)`;

// (A cost below nothing is not a cost: none of it in the total, as in what is charged to pull requests.)
const TOTAL_COLUMNS = `
  count(*) AS sessions,
  coalesce(sum(greatest(cost_usd, 0)), 0) AS cost_usd,
  coalesce(sum(${IN_LIVE}), 0) AS in_pr_usd,
  coalesce(sum(least(charged.in_closed, greatest(coalesce(cost_usd, 0), 0) - ${IN_LIVE})), 0) AS closed_unmerged_usd,
  count(*) FILTER (WHERE cost_usd IS NULL) AS sessions_without_cost,
  count(*) FILTER (WHERE cost_usd IS NOT NULL AND cost_source <> 'recorded') AS sessions_with_estimated_cost,
  count(*) FILTER (WHERE ${COST_PARTIAL}) AS sessions_with_cost_partial,
  sum(active_ms) AS active_ms, coalesce(sum(active_ms) FILTER (WHERE cost_usd IS NOT NULL AND active_ms > 0), 0) AS active_ms_with_cost,
  coalesce(sum(greatest(cost_usd, 0)) FILTER (WHERE active_ms > 0), 0) AS cost_usd_active, sum(prompts) AS prompts, sum(tool_calls) AS tool_calls,
  ${RETRY_TOTALS},
  sum(tool_failures) AS tool_failures, sum(files_changed) AS files_changed,
  sum(lines_added) AS lines_added, sum(lines_removed) AS lines_removed,
  sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
  sum(review_runs) AS review_runs, count(*) FILTER (WHERE review_runs IS NULL) AS sessions_reviews_unknown,
  jsonb_agg(DISTINCT source) AS tools,
  jsonb_agg(DISTINCT primary_model) FILTER (WHERE primary_model IS NOT NULL) AS models,
  sum(rw_files_measured) AS rw_files_measured, sum(rw_files_rewritten) AS rw_files_rewritten,
  sum(rw_lines_added) AS rw_lines_added, sum(rw_lines_surviving) AS rw_lines_surviving,
  count(*) FILTER (WHERE rw_lines_added > 0 OR checkpoints <> '{}'::jsonb) AS ck_sessions,
  count(*) FILTER (WHERE rw_lines_added > 0 OR checkpoints <> '{}'::jsonb OR outcomes <> '{}'::jsonb) AS oc_sessions_total,
  ${CHECKPOINTS.map(
    (age) => `count(*) FILTER (WHERE checkpoints ? '${age}') AS ck_${age}_sessions,
  sum((checkpoints #>> '{${age},added}')::double precision) AS ck_${age}_added,
  sum((checkpoints #>> '{${age},surviving}')::double precision) AS ck_${age}_surviving`,
  ).join(",\n  ")},
  ${CHECKPOINTS.map((age) => {
    const n = (field: string) => `(outcomes #>> '{${age},${field}}')::double precision`;
    return `count(*) FILTER (WHERE outcomes ? '${age}') AS oc_${age}_sessions,
  sum(${n("lines_tracked")}) AS oc_${age}_lines,
  count(*) FILTER (WHERE ${n("fix_commits")} > 0) AS oc_${age}_fixed,
  sum(${n("fix_commits")}) AS oc_${age}_fix_commits,
  sum(${n("likely_fix_commits")}) AS oc_${age}_likely,
  sum(${n("lines_fixed")}) AS oc_${age}_lines_fixed,
  count(*) FILTER (WHERE ${n("revert_commits")} > 0 AND (outcomes #>> '{${age},relanded}') IS DISTINCT FROM 'true') AS oc_${age}_reverted,
  sum(${n("revert_commits")}) AS oc_${age}_revert_commits,
  sum(${n("lines_reverted")}) AS oc_${age}_lines_reverted,
  sum(${n("rework_commits")}) AS oc_${age}_rework_commits,
  sum(${n("lines_reworked")}) AS oc_${age}_lines_reworked`;
  }).join(",\n  ")}`;

/**
 * The days a session spent its cost on, as rows `(day, part)` joined to
 * `sessions`: the share of its cost of each day it names (`cost_by_day`).
 * Its days are taken only where they can be right: from the day it is seen
 * on (`SEEN_AT`) to the day it was last stored, as a machine's clock that
 * lost its time or is ahead would else put them years away. A day it
 * spent nothing on is none of its days, as one a server from before that
 * kept may name. Else, as for a session that names none or spent nothing
 * it names, all of it is of the day it is seen on.
 */
export const SPENT_ON = `CROSS JOIN LATERAL (
    SELECT coalesce(sum((v #>> '{}')::double precision) > 0
                    AND min(k) >= ${GROUP_KEY.day}
                    AND max(k) <= to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), false) AS named,
           sum((v #>> '{}')::double precision) AS usd
    FROM jsonb_each(coalesce(cost_by_day, '{}'::jsonb)) AS named_days(k, v) WHERE (v #>> '{}')::double precision > 0
  ) spent_days
  CROSS JOIN LATERAL (
    SELECT k AS day, (v #>> '{}')::double precision / spent_days.usd AS part
    FROM jsonb_each(cost_by_day) AS named_days(k, v) WHERE spent_days.named AND (v #>> '{}')::double precision > 0
    UNION ALL
    SELECT ${GROUP_KEY.day}, 1 WHERE NOT spent_days.named
  ) spent_on`;

/**
 * The figures of a group that a summary by day spreads over the days spent
 * on: its money, each day its part of it, and the sessions whose cost is a
 * floor, by day those with a part of their cost on it, as the day's cost is
 * then a floor.
 */
const SPREAD_BY_DAY = ["cost_usd", "in_pr_usd", "closed_unmerged_usd", "cost_usd_active", "sessions_with_cost_partial"] as const;

/** Those figures, as `TOTAL_COLUMNS` has them, for a session's part of them on a day. */
const SPREAD_COLUMNS = `
  coalesce(sum(greatest(cost_usd, 0) * spent_on.part), 0) AS cost_usd,
  coalesce(sum(${IN_LIVE} * spent_on.part), 0) AS in_pr_usd,
  coalesce(sum(least(charged.in_closed, greatest(coalesce(cost_usd, 0), 0) - ${IN_LIVE}) * spent_on.part), 0) AS closed_unmerged_usd,
  coalesce(sum(greatest(cost_usd, 0) * spent_on.part) FILTER (WHERE active_ms > 0), 0) AS cost_usd_active,
  count(*) FILTER (WHERE ${COST_PARTIAL}) AS sessions_with_cost_partial`;

/**
 * Groups by day, from `groups` (by the day each session is seen on), with
 * each day's money what was spent on it: a session that went on for days
 * has its part of it on each, and counts as a session, with its other
 * figures, on the day it started. A day spent on that no session started
 * on is a group of its own. The days still add up to the total.
 */
async function spreadByDay(
  db: OrgDb,
  groups: Record<string, unknown>[],
  where: { sql: string; params: unknown[] },
): Promise<Record<string, unknown>[]> {
  const spent = await db.query<Record<string, unknown>>(
    `SELECT spent_on.day AS key, ${SPREAD_COLUMNS} FROM sessions ${CHARGED} ${SPENT_ON} ${where.sql} GROUP BY 1`,
    where.params,
  );
  const byDay = new Map(groups.map((g) => [String(g.key), g]));
  for (const g of groups) for (const f of SPREAD_BY_DAY) g[f] = 0;
  for (const row of spent) {
    let day = byDay.get(String(row.key));
    if (!day) {
      day = { key: row.key };
      byDay.set(String(row.key), day);
    }
    for (const f of SPREAD_BY_DAY) day[f] = row[f];
  }
  return [...byDay.values()].sort((a, b) => String(a.key).localeCompare(String(b.key)));
}

/** To a millionth of a dollar, as a pull request's cost is. */
const money = (usd: number): number => Math.round(usd * 1e6) / 1e6;

function totals(row: Record<string, unknown>): Totals {
  // Out of the sessions with measured lines: one with none has nothing to keep at any age.
  const kept = (age: (typeof CHECKPOINTS)[number]): KeptAt => ({
    lines_added: num(row[`ck_${age}_added`]),
    lines_surviving: num(row[`ck_${age}_surviving`]),
    sessions_reached: num(row[`ck_${age}_sessions`]),
    sessions_total: num(row.ck_sessions),
  });
  const later = (age: (typeof CHECKPOINTS)[number]): OutcomesAt => ({
    sessions_reached: num(row[`oc_${age}_sessions`]),
    // Out of the sessions with measured lines, as `kept` is, and those with outcomes counted without.
    sessions_total: num(row.oc_sessions_total),
    lines_tracked: num(row[`oc_${age}_lines`]),
    sessions_with_fix: num(row[`oc_${age}_fixed`]),
    fix_commits: num(row[`oc_${age}_fix_commits`]),
    likely_fix_commits: num(row[`oc_${age}_likely`]),
    lines_fixed: num(row[`oc_${age}_lines_fixed`]),
    sessions_reverted: num(row[`oc_${age}_reverted`]),
    revert_commits: num(row[`oc_${age}_revert_commits`]),
    lines_reverted: num(row[`oc_${age}_lines_reverted`]),
    rework_commits: num(row[`oc_${age}_rework_commits`]),
    lines_reworked: num(row[`oc_${age}_lines_reworked`]),
    by_agent: [],
  });
  return {
    key: String(row.key),
    sessions: num(row.sessions),
    cost_usd: num(row.cost_usd),
    in_pr_usd: money(num(row.in_pr_usd)),
    closed_unmerged_usd: money(num(row.closed_unmerged_usd)),
    // What is left, so that the three are the cost between them.
    not_in_pr_usd: Math.max(0, money(num(row.cost_usd) - money(num(row.in_pr_usd)) - money(num(row.closed_unmerged_usd)))),
    sessions_without_cost: num(row.sessions_without_cost),
    sessions_with_estimated_cost: num(row.sessions_with_estimated_cost),
    sessions_with_cost_partial: num(row.sessions_with_cost_partial),
    active_ms: num(row.active_ms),
    active_ms_with_cost: num(row.active_ms_with_cost),
    cost_usd_active: num(row.cost_usd_active),
    prompts: num(row.prompts),
    tool_calls: num(row.tool_calls),
    tool_failures: num(row.tool_failures),
    unchanged_retries_per_100: retriesPer100(row),
    retry_calls: num(row.retry_calls),
    retry_coverage: retryCoverage(row),
    files_changed: num(row.files_changed),
    lines_added: num(row.lines_added),
    lines_removed: num(row.lines_removed),
    input_tokens: num(row.input_tokens),
    output_tokens: num(row.output_tokens),
    review_runs: num(row.review_runs),
    sessions_reviews_unknown: num(row.sessions_reviews_unknown),
    tools: strings(row.tools).sort(),
    models: strings(row.models).sort(),
    rewrite: {
      files_measured: num(row.rw_files_measured),
      files_rewritten: num(row.rw_files_rewritten),
      lines_added: num(row.rw_lines_added),
      lines_surviving: num(row.rw_lines_surviving),
    },
    kept_1d: kept("1d"),
    kept_7d: kept("7d"),
    kept_30d: kept("30d"),
    outcomes_1d: later("1d"),
    outcomes_7d: later("7d"),
    outcomes_30d: later("30d"),
  };
}

/** Totals per group (largest cost first; days oldest first) and overall. */
export async function summarize(
  db: OrgDb,
  viewer: Principal,
  by: GroupBy,
  filters: Filters,
): Promise<{ groups: Totals[]; total: Totals }> {
  const { sql, params } = where(viewer, filters);
  const order = by === "day" ? "1" : "cost_usd DESC, 1";
  let groups = await db.query(
    `SELECT ${GROUP_KEY[by]} AS key, ${TOTAL_COLUMNS} FROM sessions ${CHARGED} ${sql} GROUP BY 1 ORDER BY ${order}`,
    params,
  );
  if (by === "day") groups = await spreadByDay(db, groups, { sql, params });
  const [total] = await db.query(`SELECT 'total' AS key, ${TOTAL_COLUMNS} FROM sessions ${CHARGED} ${sql}`, params);
  const out = { groups: groups.map(totals), total: totals(total ?? { key: "total" }) };
  // What other agents' sessions did to each group's: the groups are of the same sessions as the total, apart.
  const agents = await db.query<Record<string, unknown>>(
    `SELECT ${GROUP_KEY[by]} AS key, oc_age AS age, oc_by->>'source' AS source,
       ${BY_AGENT_FIELDS.map((f) => `sum((oc_by->>'${f}')::double precision) AS ${f}`).join(", ")}
     FROM sessions
       CROSS JOIN LATERAL jsonb_each(outcomes) AS oc_ages(oc_age, oc_at)
       CROSS JOIN LATERAL jsonb_array_elements(coalesce(oc_at->'by_agent', '[]'::jsonb)) AS oc_bys(oc_by)
     ${sql} GROUP BY 1, 2, 3 ORDER BY 3`,
    params,
  );
  const byKey = new Map(out.groups.map((g) => [g.key, g]));
  const found = new Map<Totals, Map<string, OutcomesBy>>();
  const add = (into: Totals, row: Record<string, unknown>) => {
    if (!CHECKPOINTS.includes(row.age as never)) return;
    const at = into[`outcomes_${row.age as (typeof CHECKPOINTS)[number]}`];
    const key = `${row.age} ${row.source}`;
    const agents = found.get(into) ?? found.set(into, new Map()).get(into)!;
    let b = agents.get(key);
    if (!b) {
      b = { source: String(row.source), ...Object.fromEntries(BY_AGENT_FIELDS.map((f) => [f, 0])) } as OutcomesBy;
      agents.set(key, b);
      at.by_agent.push(b);
    }
    for (const f of BY_AGENT_FIELDS) b[f] += num(row[f]);
  };
  for (const row of agents) {
    const group = byKey.get(String(row.key));
    if (group) add(group, row);
    add(out.total, row);
  }
  return out;
}



const iso = (value: unknown): string | null =>
  value == null ? null : value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();

/** Sessions the viewer may see, newest first. */
export async function listSessions(
  db: OrgDb,
  viewer: Principal,
  filters: Filters,
  page: { limit: number; offset: number; retries?: boolean },
): Promise<{ sessions: SessionRow[]; total: number }> {
  const { sql, params } = where(viewer, filters);
  const rows = await db.query(
    `SELECT machine_id, source, session_id, owner_email, runtime, repo, branch, title,
            (SELECT p->'text'->>'preview'
               FROM jsonb_array_elements(payload->'session'->'prompts') WITH ORDINALITY AS t(p, n)
              WHERE coalesce(p->'text'->>'preview', '') <> ''
              ORDER BY n LIMIT 1) AS first_prompt,
            started_at, duration_ms, active_ms, cost_usd, cost_source, unpriced_requests, primary_model, prompts,
            tool_calls, tool_failures, unchanged_retries, retry_reasons, files_changed, lines_added, lines_removed, review_runs, content,
            captured_by, rw_files_measured, rw_files_rewritten, rw_lines_added,
            rw_lines_surviving, updated_at
     FROM sessions ${sql}
     ORDER BY ${page.retries ? "unchanged_retries DESC NULLS LAST," : ""} ${SEEN_AT} DESC, session_id, machine_id, source
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, page.limit, page.offset],
  );
  const [count] = await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM sessions ${sql}`, params);
  return {
    total: num(count?.n),
    sessions: rows.map((r) => ({
      machine_id: String(r.machine_id),
      source: String(r.source),
      session_id: String(r.session_id),
      owner_email: String(r.owner_email),
      runtime: (r.runtime as string) ?? null,
      repo: (r.repo as string) ?? null,
      branch: (r.branch as string) ?? null,
      title: (r.title as string) ?? null,
      first_prompt: (r.first_prompt as string) || null,
      started_at: iso(r.started_at),
      duration_ms: numOrNull(r.duration_ms),
      active_ms: num(r.active_ms),
      cost_usd: numOrNull(r.cost_usd),
      cost_source: (r.cost_source as string) ?? null,
      unpriced_requests: num(r.unpriced_requests),
      primary_model: (r.primary_model as string) ?? null,
      prompts: num(r.prompts),
      tool_calls: num(r.tool_calls),
      tool_failures: num(r.tool_failures),
      unchanged_retries: numOrNull(r.unchanged_retries),
      retry_reasons: r.retry_reasons == null ? null : strings(r.retry_reasons) as SessionRow["retry_reasons"],
      files_changed: num(r.files_changed),
      lines_added: num(r.lines_added),
      lines_removed: num(r.lines_removed),
      review_runs: numOrNull(r.review_runs),
      content: String(r.content),
      captured_by: (r.captured_by as string) ?? null,
      rewrite:
        r.rw_files_measured == null
          ? null
          : {
              files_measured: num(r.rw_files_measured),
              files_rewritten: num(r.rw_files_rewritten),
              lines_added: num(r.rw_lines_added),
              lines_surviving: num(r.rw_lines_surviving),
            },
      updated_at: iso(r.updated_at) ?? "",
    })),
  };
}

/** One session as uploaded, or null if it doesn't exist or isn't the viewer's to see. */
export async function getSession(
  db: OrgDb,
  viewer: Principal,
  key: { machine_id: string; source: string; session_id: string },
): Promise<SessionDetail | null> {
  const rows = await db.query<{ owner_email: string; updated_at: unknown; payload: unknown; paths_checked: boolean | null; retries: string | null }>(
    `SELECT owner_email, updated_at, payload, paths_checked,
            (retry_breakdown || jsonb_build_object('unchanged', unchanged_retries, 'after_change', retries_after_change,
                                                    'calls', retry_calls, 'reasons', retry_reasons))::text AS retries
     FROM sessions
     WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4`,
    [db.orgId, key.machine_id, key.source, key.session_id],
  );
  const row = rows[0];
  if (!row || (!seesAll(viewer) && row.owner_email !== viewer.email)) return null;
  const payload = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as Upload;
  // One stored before, not yet made what it would be stored as now (`keepWithinRepository` in db.ts), is shown as that.
  const upload = row.paths_checked ? payload : storedNow(payload);
  return { owner_email: row.owner_email, updated_at: iso(row.updated_at) ?? "", upload, retries: row.retries ? JSON.parse(row.retries) : null };
}

/**
 * Files that agents changed in the sessions the viewer may see: how much was
 * added and removed, and how much of what was added is still there.
 */
export async function listFiles(
  db: OrgDb,
  viewer: Principal,
  filters: Filters,
  limit: number,
): Promise<{ files: FileRow[]; total: number }> {
  const { sql, params: asked } = where(viewer, filters);
  // A file outside the repository is none of its files, nor is any of a home directory kept in git, nor of
  // a session in no repository. An upload is stored without them, and those stored before are made so
  // after the server has started (`keepWithinRepository` in db.ts): until that has come to a session,
  // they are left out here, with any that has a `..` in it, which may go above the repository.
  const params = [...asked, OUTSIDE_REPO, GOES_UP];
  const [outside, goesUp] = [`$${params.length - 1}`, `$${params.length}`];
  const and = `${sql} AND (paths_checked OR ((coalesce(payload #>> '{session,repo,root}', '') <> '~' OR runtime = 'cloud' OR machine_id = 'cloud')
    AND (coalesce(payload #>> '{session,repo,root}', '') <> '' OR coalesce(payload #>> '{session,repo,remote}', '') <> ''))) AND`;
  const ours = (path: string) => `(paths_checked OR (${path} !~ ${outside} AND ${path} !~ ${goesUp}))`;
  const changed = `sessions CROSS JOIN LATERAL
    jsonb_array_elements(coalesce(payload->'session'->'files', '[]'::jsonb)) AS f
    ${and} coalesce((f->>'writes')::double precision, 0) > 0 AND ${ours("f->>'path'")}`;
  const rows = await db.query(
    `SELECT f->>'path' AS path,
            count(DISTINCT machine_id || '/' || source || '/' || session_id) AS sessions,
            sum(coalesce((f->>'lines_added')::double precision, 0)) AS lines_added,
            sum(coalesce((f->>'lines_removed')::double precision, 0)) AS lines_removed,
            bool_or(coalesce((f->>'created')::boolean, false)) AS created,
            max(started_at) AS last_changed,
            jsonb_agg(DISTINCT source) AS tools
     FROM ${changed}
     GROUP BY 1 ORDER BY 3 DESC, 1 LIMIT $${params.length + 1}`,
    [...params, limit],
  );
  const [count] = await db.query<{ n: unknown }>(
    `SELECT count(DISTINCT f->>'path') AS n FROM ${changed}`,
    params,
  );
  const measured = await db.query(
    `SELECT r->>'path' AS path,
            sum(coalesce((r->>'lines_added')::double precision, 0)) AS lines_added,
            sum(coalesce((r->>'lines_surviving')::double precision, 0)) AS lines_surviving,
            bool_and(coalesce((r->>'exists')::boolean, true)) AS exists_now
     FROM sessions CROSS JOIN LATERAL
       jsonb_array_elements(coalesce(payload->'rewrite'->'files', '[]'::jsonb)) AS r
     ${and} ${ours("r->>'path'")} GROUP BY 1`,
    params,
  );
  const rewrite = new Map(measured.map((r) => [String(r.path), r]));
  return {
    total: num(count?.n),
    files: rows.map((r) => {
      const m = rewrite.get(String(r.path));
      return {
        path: String(r.path),
        sessions: num(r.sessions),
        lines_added: num(r.lines_added),
        lines_removed: num(r.lines_removed),
        created: r.created === true,
        last_changed: iso(r.last_changed),
        tools: strings(r.tools).sort(),
        rewrite: m
          ? {
              lines_added: num(m.lines_added),
              lines_surviving: num(m.lines_surviving),
              exists: m.exists_now !== false,
            }
          : null,
      };
    }),
  };
}

/** Values to offer in the dashboard's filters. */
export async function filterOptions(
  db: OrgDb,
  viewer: Principal,
): Promise<{ users: string[]; repos: string[]; models: string[]; tools: string[]; runtimes: string[] }> {
  const { sql, params } = where(viewer, {});
  const column = async (expr: string) =>
    (
      await db.query<{ v: string }>(
        `SELECT DISTINCT ${expr} AS v FROM sessions ${sql} ORDER BY 1`,
        params,
      )
    )
      .map((r) => r.v)
      .filter((v) => v != null);
  return {
    users: await column("owner_email"),
    repos: await column("repo"),
    models: await column("primary_model"),
    tools: await column("source"),
    runtimes: await column("coalesce(runtime, 'local')"),
  };
}
