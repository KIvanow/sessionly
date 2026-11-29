import { randomBytes, randomUUID, createHash } from "node:crypto";
import { ApiError, KEPT, mergeCiOf, outcomesOf, type Api, type Extension, type Job, type OrgDb, type OrgScope } from "@sessionly/server";
import type { Entitlements } from "../entitlements.ts";
import { deliver, hookUrl, maskedUrl, signature, type Sent } from "./net.ts";

// Webhooks when an agent-written pull request is reverted, the commit it was merged as fails CI,
// or fix commits change its lines (feature: outcome_alerts). Only ids and counts are sent: no
// title, no person, no path, no message, no check name. Changed by a fix is linked, not caused.
// An event is sent once a hook, at least once (`Sessionly-Delivery` names it, to tell a second).

export const EVENTS = ["revert", "base_red", "fixes"] as const;
export type AlertEvent = (typeof EVENTS)[number];

/** Hooks an organisation may have. */
const MOST_HOOKS = 10;
/** An event's own time must be within this of now, as later commits are read for 30 days. */
const WITHIN_MS = 30 * 24 * 3600_000;
/** Looked for again this far back of the last look, for rows stored meanwhile. */
const OVERLAP_MS = 5 * 60_000;
/** Attempts after the first, and when: then it has failed. */
const RETRIES_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000, 12 * 3600_000];
/** A hook failing this long is turned off. */
const FAILING_MS = 3 * 24 * 3600_000;
/** Deliveries done, kept this long: longer than an event's time may be from now, so none is sent twice. */
const KEPT_MS = 90 * 24 * 3600_000;
/** Claimed at once, and for how long. */
const BATCH = 5;
const LEASE_MS = 2 * 60_000;
/** Deliveries a run sends at most, of one organisation. */
const MOST_A_RUN = 20;
/** The tests a hook may have queued at once. */
const MOST_TESTS = 3;
const DAY = 24 * 3600_000;

const iso = (value: unknown): string | null => (value == null ? null : (value instanceof Date ? value : new Date(String(value))).toISOString());
const time = (value: unknown): number => (value instanceof Date ? value : new Date(String(value))).getTime();

interface Hook {
  id: string;
  url: string;
  secret: string;
  events: AlertEvent[];
  events_since: Partial<Record<AlertEvent, string>>;
  fix_count: number;
  likely_only: boolean;
  disabled_at: string | null;
  failing_since: string | null;
}

const hookOf = (row: Record<string, unknown>): Hook => ({
  id: String(row.id),
  url: String(row.url),
  secret: String(row.secret),
  events: (Array.isArray(row.events) ? row.events : []).filter((e): e is AlertEvent => (EVENTS as readonly string[]).includes(e)),
  events_since: (row.events_since && typeof row.events_since === "object" ? row.events_since : {}) as Hook["events_since"],
  fix_count: Number(row.fix_count),
  likely_only: row.likely_only === true,
  disabled_at: iso(row.disabled_at),
  failing_since: iso(row.failing_since),
});

/** A hook as the API shows it: the URL masked, the secret never. */
const shown = (row: Record<string, unknown>) => {
  const hook = hookOf(row);
  return {
    id: hook.id,
    url: maskedUrl(hook.url),
    events: hook.events,
    events_since: hook.events_since,
    fix_count: hook.fix_count,
    likely_only: hook.likely_only,
    disabled_at: hook.disabled_at,
    failing_since: hook.failing_since,
    created_by: String(row.created_by),
    created_at: iso(row.created_at),
    updated_by: String(row.updated_by),
    updated_at: iso(row.updated_at),
  };
};

const newSecret = () => randomBytes(32).toString("hex");

/** Settings: whether private addresses (and HTTP) may be sent to, which only a server of your own may allow. */
export interface AlertSettings {
  allowPrivate?: boolean;
}

/** The events, fix count and whether likely fixes only, as sent; checked. */
function settingsOf(body: Record<string, unknown>, partial: boolean) {
  const bad = (message: string): never => {
    throw new ApiError(400, "bad_hook", message);
  };
  const out: { events?: AlertEvent[]; fix_count?: number; likely_only?: boolean } = {};
  if (body.events !== undefined || !partial) {
    if (!Array.isArray(body.events) || body.events.length === 0 || !body.events.every((e) => (EVENTS as readonly unknown[]).includes(e))) {
      bad(`events must be a list of ${EVENTS.join(", ")}`);
    }
    out.events = [...new Set(body.events as AlertEvent[])];
  }
  if (body.fix_count !== undefined) {
    if (!Number.isInteger(body.fix_count) || (body.fix_count as number) < 1 || (body.fix_count as number) > 100) bad("fix_count must be a whole number from 1 to 100");
    out.fix_count = body.fix_count as number;
  }
  if (body.likely_only !== undefined) {
    if (typeof body.likely_only !== "boolean") bad("likely_only must be true or false");
    out.likely_only = body.likely_only as boolean;
  }
  return out;
}

/** The hooks' routes, for admins: reads need the feature in a license, changes one active or in its grace. */
export function outcomeAlertsApi(ent: Entitlements, settings: AlertSettings = {}, now: () => Date = () => new Date()): Extension {
  const admin = (c: { get(k: "principal"): { role: string } }) => {
    if (c.get("principal").role !== "admin") throw new ApiError(403, "admins_only", "Only an admin can do this.");
  };
  const json = async (c: { req: { json(): Promise<unknown> } }) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "bad_hook", "send the hook as an object");
    return body as Record<string, unknown>;
  };
  const url = (text: unknown) => {
    const checked = hookUrl(text, settings.allowPrivate);
    if ("problem" in checked) throw new ApiError(400, "bad_hook", `url must be ${checked.problem}`);
    return checked.url;
  };
  const found = async (db: OrgDb, id: string) => {
    const [row] = await db.query<Record<string, unknown>>(`SELECT * FROM ee_outcome_alert_hooks WHERE org_id = $1 AND id = $2`, [db.orgId, id]);
    if (!row) throw new ApiError(404, "no_hook", "No such hook.");
    return row;
  };
  return (api: Api) => {
    api.get("/outcomes/alerts/hooks", async (c) => {
      admin(c);
      const db = c.get("db");
      await ent.require(db, "outcome_alerts", "read");
      const rows = await db.query<Record<string, unknown>>(`SELECT * FROM ee_outcome_alert_hooks WHERE org_id = $1 ORDER BY created_at, id`, [db.orgId]);
      return c.json({ hooks: rows.map(shown) });
    });
    api.post("/outcomes/alerts/hooks", async (c) => {
      admin(c);
      const db = c.get("db");
      await ent.require(db, "outcome_alerts", "write");
      const body = await json(c);
      const given = settingsOf(body, false);
      const at = now().toISOString();
      const by = c.get("principal").email;
      const id = `hook_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
      const secret = newSecret();
      // One at a time for an organisation, so two at once cannot make an eleventh.
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('ee_outcome_alert_hooks:' || $1, 0))`, [db.orgId]);
      const [{ n } = { n: 0 }] = await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM ee_outcome_alert_hooks WHERE org_id = $1`, [db.orgId]);
      if (Number(n) >= MOST_HOOKS) throw new ApiError(409, "too_many_hooks", `An organisation has at most ${MOST_HOOKS} hooks.`);
      const since = Object.fromEntries(given.events!.map((e) => [e, at]));
      await db.query(
        `INSERT INTO ee_outcome_alert_hooks (org_id, id, url, secret, events, events_since, fix_count, likely_only, created_by, created_at, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10::timestamptz, $9, $10::timestamptz)`,
        [db.orgId, id, url(body.url), secret, JSON.stringify(given.events), JSON.stringify(since), given.fix_count ?? 3, given.likely_only ?? false, by, at],
      );
      // The secret is said once, now: it is never answered again.
      return c.json({ ...shown(await found(db, id)), secret }, 201);
    });
    api.patch("/outcomes/alerts/hooks/:id", async (c) => {
      admin(c);
      const db = c.get("db");
      await ent.require(db, "outcome_alerts", "write");
      const row = await found(db, c.req.param("id"));
      const hook = hookOf(row);
      const body = await json(c);
      const given = settingsOf(body, true);
      if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw new ApiError(400, "bad_hook", "enabled must be true or false");
      const at = now().toISOString();
      const events = given.events ?? hook.events;
      const reenabled = body.enabled === true && hook.disabled_at !== null;
      // An event turned on, or a hook on again, is told of from now: not of what came meanwhile.
      const since = Object.fromEntries(events.map((e) => [e, !reenabled && hook.events.includes(e) && hook.events_since[e] ? hook.events_since[e] : at]));
      await db.query(
        `UPDATE ee_outcome_alert_hooks SET url = $3, events = $4::jsonb, events_since = $5::jsonb, fix_count = $6, likely_only = $7,
           disabled_at = CASE WHEN $8::boolean IS NULL THEN disabled_at WHEN $8 THEN NULL ELSE coalesce(disabled_at, $9::timestamptz) END,
           failing_since = CASE WHEN $8 THEN NULL ELSE failing_since END,
           updated_by = $10, updated_at = $9::timestamptz
         WHERE org_id = $1 AND id = $2`,
        [
          db.orgId, hook.id, body.url === undefined ? hook.url : url(body.url), JSON.stringify(events), JSON.stringify(since),
          given.fix_count ?? hook.fix_count, given.likely_only ?? hook.likely_only, body.enabled === undefined ? null : body.enabled, at, c.get("principal").email,
        ],
      );
      if (body.enabled === false) await failPending(db, `AND hook_id = $2`, [hook.id], "disabled", at);
      return c.json(shown(await found(db, hook.id)));
    });
    api.delete("/outcomes/alerts/hooks/:id", async (c) => {
      admin(c);
      const db = c.get("db");
      await ent.require(db, "outcome_alerts", "write");
      await found(db, c.req.param("id"));
      await db.query(`DELETE FROM ee_outcome_alert_hooks WHERE org_id = $1 AND id = $2`, [db.orgId, c.req.param("id")]);
      return c.json({ deleted: true });
    });
    api.post("/outcomes/alerts/hooks/:id/secret", async (c) => {
      admin(c);
      const db = c.get("db");
      await ent.require(db, "outcome_alerts", "write");
      const hook = hookOf(await found(db, c.req.param("id")));
      const secret = newSecret();
      await db.query(`UPDATE ee_outcome_alert_hooks SET secret = $3, updated_by = $4, updated_at = $5::timestamptz WHERE org_id = $1 AND id = $2`, [
        db.orgId, hook.id, secret, c.get("principal").email, now().toISOString(),
      ]);
      return c.json({ id: hook.id, secret });
    });
    // A test is queued, and the job sends it: a request holds a transaction, and on the embedded database its one connection.
    api.post("/outcomes/alerts/hooks/:id/test", async (c) => {
      admin(c);
      const db = c.get("db");
      await ent.require(db, "outcome_alerts", "write");
      const hook = hookOf(await found(db, c.req.param("id")));
      if (hook.disabled_at) throw new ApiError(409, "hook_disabled", "The hook is turned off.");
      const [{ n } = { n: 0 }] = await db.query<{ n: unknown }>(
        `SELECT count(*) AS n FROM ee_outcome_alerts WHERE org_id = $1 AND hook_id = $2 AND kind = 'test' AND status = 'pending'`,
        [db.orgId, hook.id],
      );
      if (Number(n) >= MOST_TESTS) throw new ApiError(409, "tests_pending", `At most ${MOST_TESTS} tests wait at once.`);
      const sha = randomBytes(10).toString("hex");
      const at = now().toISOString();
      await db.query(
        `INSERT INTO ee_outcome_alerts (org_id, hook_id, kind, repo, number, sha, next_at, created_at) VALUES ($1, $2, 'test', '', 0, $3, $4::timestamptz, $4::timestamptz)`,
        [db.orgId, hook.id, sha, at],
      );
      return c.json({ delivery: deliveryId(db.orgId, hook.id, "test", "", 0, sha), queued: true }, 202);
    });
    api.get("/outcomes/alerts/deliveries", async (c) => {
      admin(c);
      const db = c.get("db");
      await ent.require(db, "outcome_alerts", "read");
      const hook = c.req.query("hook");
      const rows = await db.query<Record<string, unknown>>(
        `SELECT hook_id, kind, repo, number, sha, status, attempts, next_at, last_status, last_error, created_at, finished_at
         FROM ee_outcome_alerts WHERE org_id = $1 AND ($2::text IS NULL OR hook_id = $2) ORDER BY created_at DESC LIMIT 50`,
        [db.orgId, hook ?? null],
      );
      return c.json({
        deliveries: rows.map((r) => ({
          delivery: deliveryId(db.orgId, String(r.hook_id), String(r.kind), String(r.repo), Number(r.number), String(r.sha)),
          hook: String(r.hook_id),
          event: String(r.kind),
          repo: String(r.repo) || null,
          number: Number(r.number) || null,
          sha: String(r.sha) || null,
          status: String(r.status),
          attempts: Number(r.attempts),
          next_at: r.status === "pending" ? iso(r.next_at) : null,
          last_status: r.last_status == null ? null : Number(r.last_status),
          last_error: r.last_error == null ? null : String(r.last_error),
          created_at: iso(r.created_at),
          finished_at: iso(r.finished_at),
        })),
      });
    });
  };
}

/** The id of a delivery, the same at every attempt: what a receiver tells a second one by. */
export const deliveryId = (org: string, hook: string, kind: string, repo: string, number: number, sha: string) =>
  `dlv_${createHash("sha256").update([org, hook, kind, repo, number, sha].join("\n")).digest("hex").slice(0, 32)}`;

async function failPending(db: OrgDb, where: string, params: unknown[], why: string, at: string) {
  await db.query(
    `UPDATE ee_outcome_alerts SET status = 'failed', last_error = $${params.length + 2}, finished_at = $${params.length + 3}::timestamptz, claimed_until = NULL, claimed_by = NULL
     WHERE org_id = $1 AND status = 'pending' ${where}`,
    [db.orgId, ...params, why, at],
  );
}

/** What a run of the alerts job is given: the time, and how it sends (a test sends nothing). */
export interface AlertDeps {
  now?: () => Date;
  send?: (url: string, body: string, headers: Record<string, string>) => Promise<Sent>;
  allowPrivate?: boolean;
}

/** The job: every minute, of each organisation with hooks, the events looked for and the deliveries due sent. */
export function alertJobs(ent: Entitlements, deps: AlertDeps = {}): Job[] {
  return [{ name: "outcome alerts", everyMs: 60_000, run: (org, signal) => alertRun(org, ent, deps, signal) }];
}

/** One run of the alerts job for one organisation. */
export async function alertRun(org: OrgScope, ent: Entitlements, deps: AlertDeps = {}, signal?: AbortSignal): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const started = now();
  const at = started.toISOString();
  const hooks = await org.inOrg(async (db) => {
    const rows = await db.query<Record<string, unknown>>(`SELECT * FROM ee_outcome_alert_hooks WHERE org_id = $1`, [db.orgId]);
    return rows.map(hookOf);
  });
  if (hooks.length === 0) return;
  // Sent only while the license is active or in its grace; after, what waits fails, and the hooks stay readable.
  if (!(await org.inOrg((db) => ent.can(db, "outcome_alerts", "write")))) {
    await org.inOrg((db) => failPending(db, "", [], "license", at));
    return;
  }
  const live = hooks.filter((h) => !h.disabled_at && h.events.length > 0);
  if (live.length > 0) await look(org, live, started);
  await org.inOrg((db) =>
    db.query(`DELETE FROM ee_outcome_alerts WHERE org_id = $1 AND status <> 'pending' AND finished_at < $2::timestamptz`, [db.orgId, new Date(started.getTime() - KEPT_MS).toISOString()]),
  );
  await send(org, deps, started, signal);
}

/**
 * Look for the events stored since the last look (a little before it, for rows stored
 * meanwhile), each counted when its own time, which does not move, is on or after its hook's
 * `events_since` for it and within 30 days.
 */
async function look(org: OrgScope, hooks: Hook[], started: Date) {
  const nowMs = started.getTime();
  const floor = nowMs - WITHIN_MS;
  const last = await org.inOrg(async (db) => {
    const [row] = await db.query<{ scanned_at: unknown }>(`SELECT scanned_at FROM ee_outcome_alert_scans WHERE org_id = $1`, [db.orgId]);
    return row ? time(row.scanned_at) : null;
  });
  const from = new Date(Math.max(floor, last == null ? floor : last - OVERLAP_MS)).toISOString();
  const kept = `EXISTS (SELECT 1 FROM pull_sessions s WHERE s.org_id = p.org_id AND s.repo = p.repo AND s.number = p.number AND ${KEPT})`;
  const sinceOf = (hook: Hook, event: AlertEvent) => Math.max(floor, hook.events_since[event] ? time(hook.events_since[event]) : nowMs);
  const raise = async (db: OrgDb, hook: Hook, kind: AlertEvent, repo: string, number: number, sha: string) => {
    await db.query(
      `INSERT INTO ee_outcome_alerts (org_id, hook_id, kind, repo, number, sha, next_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $7::timestamptz) ON CONFLICT DO NOTHING`,
      [db.orgId, hook.id, kind, repo, number, sha, started.toISOString()],
    );
  };
  // Reverts and fixes: of the pull requests a later commit was stored for since.
  if (hooks.some((h) => h.events.includes("revert") || h.events.includes("fixes"))) {
    const changed = await org.inOrg((db) =>
      db.query<{ repo: string; number: number; merged_at: unknown }>(
        `SELECT DISTINCT c.repo, c.number, p.merged_at FROM pull_outcome_commits c JOIN pull_requests p ON p.org_id = c.org_id AND p.repo = c.repo AND p.number = c.number
         WHERE c.org_id = $1 AND c.kind IN ('revert', 'fix') AND c.stored_at >= $2::timestamptz AND c.landed_at >= $3::timestamptz
           AND p.state = 'merged' AND p.merged_at IS NOT NULL AND ${kept}`,
        [db.orgId, from, new Date(floor).toISOString()],
      ),
    );
    for (const pull of changed) {
      await org.inOrg(async (db) => {
        const outcomes = await outcomesOf(db, pull.repo, Number(pull.number), nowMs);
        if (!outcomes) return;
        const counted = outcomes.commits.filter((c) => c.counted);
        for (const hook of hooks) {
          if (hook.events.includes("revert")) {
            for (const c of counted.filter((c) => c.kind === "revert" && time(c.landed_at) >= sinceOf(hook, "revert"))) {
              await raise(db, hook, "revert", pull.repo, Number(pull.number), c.sha);
            }
          }
          if (hook.events.includes("fixes")) {
            const end = time(pull.merged_at) + 7 * DAY;
            const fixes = counted
              .filter((c) => c.kind === "fix" && (!hook.likely_only || c.likely) && time(c.landed_at) <= end)
              .map((c) => time(c.landed_at))
              .sort((a, b) => a - b);
            // Once a pull request, when its Nth lands: which commit is the Nth can change as sessions are matched again.
            const nth = fixes[hook.fix_count - 1];
            if (nth !== undefined && nth >= sinceOf(hook, "fixes")) await raise(db, hook, "fixes", pull.repo, Number(pull.number), "");
          }
        }
      });
    }
  }
  // The commit a pull request was merged as, whose CI failed, read since.
  if (hooks.some((h) => h.events.includes("base_red"))) {
    await org.inOrg(async (db) => {
      const red = await db.query<{ repo: string; number: number; sha: string; known_at: unknown }>(
        `SELECT p.repo, p.number, p.merge_commit_sha AS sha, coalesce(p.merge_known_at, p.merged_at) AS known_at FROM pull_requests p
         WHERE p.org_id = $1 AND p.state = 'merged' AND p.merge_commit_sha IS NOT NULL AND p.merge_ci->>'state' = 'failure'
           AND (CASE WHEN p.merge_ci->>'checked_at' ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (p.merge_ci->>'checked_at')::timestamptz END) >= $2::timestamptz
           AND coalesce(p.merge_known_at, p.merged_at) >= $3::timestamptz AND ${kept}`,
        [db.orgId, from, new Date(floor).toISOString()],
      );
      for (const pull of red) {
        for (const hook of hooks.filter((h) => h.events.includes("base_red") && time(pull.known_at) >= sinceOf(h, "base_red"))) {
          await raise(db, hook, "base_red", pull.repo, Number(pull.number), pull.sha);
        }
      }
    });
  }
  await org.inOrg((db) =>
    db.query(
      `INSERT INTO ee_outcome_alert_scans (org_id, scanned_at) VALUES ($1, $2::timestamptz) ON CONFLICT (org_id) DO UPDATE SET scanned_at = EXCLUDED.scanned_at`,
      [db.orgId, started.toISOString()],
    ),
  );
}

interface Due {
  hook_id: string;
  kind: string;
  repo: string;
  number: number;
  sha: string;
  attempts: number;
}

/** What is sent for an event, from what is known now; or why it is not sent ("dropped"), or that it waits. */
async function payloadOf(db: OrgDb, due: Due, nowMs: number): Promise<{ body: Record<string, unknown> } | { dropped: string } | { later: true }> {
  const delivery = deliveryId(db.orgId, due.hook_id, due.kind, due.repo, due.number, due.sha);
  if (due.kind === "test") return { body: { event: "test", delivery, org: db.orgId, sent_at: new Date(nowMs).toISOString() } };
  const [pull] = await db.query<Record<string, unknown>>(
    `SELECT url, merged_at, merge_ci, coalesce(merge_known_at, merged_at) AS known_at, outcomes_scanned_until FROM pull_requests WHERE org_id = $1 AND repo = $2 AND number = $3 AND state = 'merged'`,
    [db.orgId, due.repo, due.number],
  );
  if (!pull) return { dropped: "pull request gone" };
  const sessions = await db.query<{ source: string; lines: unknown }>(
    `SELECT s.source, s.lines FROM pull_sessions s WHERE s.org_id = $1 AND s.repo = $2 AND s.number = $3 AND ${KEPT}`,
    [db.orgId, due.repo, due.number],
  );
  if (sessions.length === 0) return { dropped: "no agent lines kept" };
  const base = {
    event: due.kind,
    delivery,
    org: db.orgId,
    repo: due.repo,
    number: due.number,
    url: pull.url == null ? null : String(pull.url),
    merged_at: iso(pull.merged_at),
    agent_lines: sessions.reduce((n, s) => n + Number(s.lines), 0),
    tools: [...new Set(sessions.map((s) => s.source))].sort(),
    sent_at: new Date(nowMs).toISOString(),
  };
  if (due.kind === "base_red") {
    const ci = mergeCiOf(pull.merge_ci, pull.known_at == null ? null : time(pull.known_at), nowMs);
    if (ci?.state !== "failure") return { dropped: "its CI is no longer red" };
    return { body: { ...base, commit: { sha: due.sha }, ci: { state: ci.state, failed: ci.failed, total: ci.total } } };
  }
  const outcomes = await outcomesOf(db, due.repo, due.number, nowMs);
  const counted = outcomes?.commits.filter((c) => c.counted) ?? [];
  if (due.kind === "revert") {
    const c = counted.find((c) => c.sha === due.sha && c.kind === "revert");
    // Read again from the merge: its rows come back once the reading is done.
    if (!c) return pull.outcomes_scanned_until == null ? { later: true } : { dropped: "the revert is no longer counted" };
    return { body: { ...base, commit: { sha: c.sha, url: c.url, kind: c.kind, signals: c.signals, landed_at: c.landed_at, agent_lines: c.agent_lines } } };
  }
  const end = time(pull.merged_at) + 7 * DAY;
  const fixes = counted.filter((c) => c.kind === "fix" && time(c.landed_at) <= end);
  if (fixes.length === 0) return pull.outcomes_scanned_until == null ? { later: true } : { dropped: "no fix is counted any more" };
  return { body: { ...base, fixes: { count: fixes.length, likely: fixes.filter((c) => c.likely).length, days: 7 } } };
}

/** When the next attempt is, after `attempts` (the one that failed included), or null: it has failed. */
function retryAt(attempts: number, nowMs: number, retryAfter: string | null): number | null {
  const wait = RETRIES_MS[attempts - 1];
  if (wait === undefined) return null;
  const asked = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
  return nowMs + Math.min(Math.max(wait, asked), RETRIES_MS.at(-1)!);
}

/** Send what is due, a few at a time under a lease of this run's, each outside any transaction. */
async function send(org: OrgScope, deps: AlertDeps, started: Date, signal?: AbortSignal) {
  const now = deps.now ?? (() => new Date());
  const sender = deps.send ?? ((url, body, headers) => deliver(url, body, headers, { allowPrivate: deps.allowPrivate }));
  const lease = randomUUID();
  let sent = 0;
  while (sent < MOST_A_RUN && !signal?.aborted) {
    const at = now();
    const claimed = await org.inOrg((db) =>
      db.query<Due & { url: string; secret: string }>(
        `UPDATE ee_outcome_alerts a SET claimed_until = $2::timestamptz, claimed_by = $3
         FROM ee_outcome_alert_hooks h
         WHERE a.org_id = $1 AND h.org_id = a.org_id AND h.id = a.hook_id AND h.disabled_at IS NULL
           AND (a.org_id, a.hook_id, a.kind, a.repo, a.number, a.sha) IN (
             SELECT org_id, hook_id, kind, repo, number, sha FROM ee_outcome_alerts
             WHERE org_id = $1 AND status = 'pending' AND next_at <= $4::timestamptz AND (claimed_until IS NULL OR claimed_until < $4::timestamptz)
             ORDER BY next_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
         RETURNING a.hook_id, a.kind, a.repo, a.number, a.sha, a.attempts, h.url, h.secret`,
        [org.id, new Date(at.getTime() + LEASE_MS).toISOString(), lease, at.toISOString()],
      ),
    );
    if (claimed.length === 0) return;
    for (const due of claimed) {
      sent += 1;
      const key = [due.hook_id, due.kind, due.repo, Number(due.number), due.sha];
      const made = await org.inOrg((db) => payloadOf(db, { ...due, number: Number(due.number) }, now().getTime()));
      // Kept only while this run's lease holds: another that took it over records its own.
      const record = (set: string, params: unknown[]) =>
        org.inOrg((db) =>
          db.query(
            `UPDATE ee_outcome_alerts SET ${set}, claimed_until = NULL, claimed_by = NULL
             WHERE org_id = $1 AND hook_id = $2 AND kind = $3 AND repo = $4 AND number = $5 AND sha = $6 AND claimed_by = $7`,
            [db.orgId, ...key, lease, ...params],
          ),
        );
      const doneAt = now().toISOString();
      if ("dropped" in made) {
        await record(`status = 'dropped', last_error = $8, finished_at = $9::timestamptz`, [made.dropped, doneAt]);
        continue;
      }
      if ("later" in made) {
        await record(`next_at = $8::timestamptz`, [new Date(now().getTime() + 10 * 60_000).toISOString()]);
        continue;
      }
      const body = JSON.stringify(made.body);
      const t = Math.floor(now().getTime() / 1000);
      const answer = await sender(due.url, body, {
        "user-agent": "sessionly-alerts",
        "sessionly-event": due.kind,
        "sessionly-delivery": String(made.body.delivery),
        "sessionly-signature": signature(due.secret, t, body),
      });
      const attempts = Number(due.attempts) + 1;
      const nowMs = now().getTime();
      const status = "status" in answer ? answer.status : null;
      if (status !== null && status >= 200 && status < 300) {
        await record(`status = 'sent', attempts = $8, last_status = $9, last_error = NULL, finished_at = $10::timestamptz`, [attempts, status, doneAt]);
        await org.inOrg((db) => db.query(`UPDATE ee_outcome_alert_hooks SET failing_since = NULL WHERE org_id = $1 AND id = $2`, [db.orgId, due.hook_id]));
        continue;
      }
      const error = "error" in answer ? answer.error : status !== null && status >= 300 && status < 400 ? "redirect" : `http_${status}`;
      // Worth trying again: a network's or a server's trouble, or asked to wait. Not a refusal, nor an address that may not be reached.
      const again = "error" in answer ? answer.error !== "address_refused" : [408, 425, 429].includes(status!) || status! >= 500;
      const next = again ? retryAt(attempts, nowMs, "status" in answer ? answer.retryAfter : null) : null;
      if (next !== null) await record(`attempts = $8, last_status = $9, last_error = $10, next_at = $11::timestamptz`, [attempts, status, error, new Date(next).toISOString()]);
      else await record(`status = 'failed', attempts = $8, last_status = $9, last_error = $10, finished_at = $11::timestamptz`, [attempts, status, error, doneAt]);
      // A hook failing for days, or told it is gone (410), is turned off.
      await org.inOrg(async (db) => {
        const [hook] = await db.query<{ failing_since: unknown }>(
          `UPDATE ee_outcome_alert_hooks SET failing_since = coalesce(failing_since, $3::timestamptz) WHERE org_id = $1 AND id = $2 RETURNING failing_since`,
          [db.orgId, due.hook_id, doneAt],
        );
        if (status === 410 || (hook && nowMs - time(hook.failing_since) >= FAILING_MS)) {
          await db.query(`UPDATE ee_outcome_alert_hooks SET disabled_at = $3::timestamptz WHERE org_id = $1 AND id = $2 AND disabled_at IS NULL`, [db.orgId, due.hook_id, doneAt]);
          await failPending(db, `AND hook_id = $2`, [due.hook_id], status === 410 ? "gone" : "failing", doneAt);
        }
      });
    }
  }
}
