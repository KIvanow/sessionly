// The HTTP API: uploads from the `sessionly` binary, and the questions the
// dashboard asks. Everything under /api/v1 needs a bearer token.
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context, type Handler } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  authenticate,
  createToken,
  listTokens,
  revokeToken,
  type Bootstrap,
  type Principal,
  type Role,
} from "./auth.ts";
import type { Db, OrgDb } from "./db.ts";
import { keptActivities, mayNeedNaming, named, type Activity } from "./activity.ts";
import { attention } from "./attention.ts";
import { compare, COMPARE_BY, type Age } from "./compare/index.ts";
import { exportLines } from "./export.ts";
import { EVENTS, GRACE_DAYS, INACTIVE_DAYS, inventory, versionTimeline } from "./inventory.ts";
import * as mcp from "./mcp.ts";
import { allowed, exportKey, onceEvery } from "./limits.ts";
import { openRoutes } from "./open.ts";
import { emailFrom, forgetAccount, listUsers, orgName, removeUser, UserProblem } from "./users.ts";
import {
  AGENT_NAME,
  CHECKPOINTS,
  Conflict,
  excludeRepo,
  filterOptions,
  getSession,
  heldSessions,
  includeRepo,
  listExcluded,
  listFiles,
  GROUPINGS,
  listSessions,
  RemovedPerson,
  RepoNameError,
  removeUpload,
  storeUpload,
  wouldRefuse,
  summarize,
  type StoreResult,
  type Filters,
  type GroupBy,
} from "./sessions.ts";
import type { AuthOptions, CompareBy, PullAfterMergeReport, PullCiReport, PullDetail, PullOutcomesBy, PullOutcomesReport, PullReport, ReportingPolicy, Telemetry } from "@sessionly/schema";
import {
  BadReport,
  checkReport,
  getPull,
  listPulls,
  chargeSession,
  rematchPull,
  rematchPulls,
  pullsAddedTo,
  MOST_COUNT,
  pullCommented,
  pullReported,
  pullsStale,
  storePull,
  summarizePulls,
  findingsToCheck,
  type PullFilters,
} from "./pulls.ts";
import { BadPrices, checkPrices, reviewPrices, setReviewPrices } from "./review-prices.ts";
import { afterMergeOf, checkAfterMerge, pullsDue, storeAfterMerge } from "./after-merge.ts";
import { checkCiReport, ciDue, ciOf, ciPending, storeCi } from "./ci.ts";
import { checkOutcomes, laterOfPulls, outcomesDue, outcomesOf, storeOutcomes, summarizeOutcomes } from "./outcomes.ts";
import { uploadProblems, type Upload } from "./validate.ts";

/** A record lists every tool call, so a long session is several megabytes. */
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

export type Env = {
  Variables: {
    principal: Principal;
    db: OrgDb;
    /** An upload or a pull request report, already parsed and checked. */
    upload?: Upload;
    report?: PullReport;
    afterMerge?: PullAfterMergeReport;
    outcomes?: PullOutcomesReport;
    ci?: PullCiReport;
    /** The session an upload stored: the pull requests it adds lines to are matched again once it is committed. */
    stored?: { machine_id: string; source: string; session_id: string };
    /** And one it stored with another cost, or other branches: its pull requests are charged again then too. */
    spent?: { machine_id: string; source: string; session_id: string };
  };
};

/**
 * The authenticated API router. Every route on it has `c.get("principal")`,
 * who is asking, and `c.get("db")`, the database as their organisation sees
 * it: the only way a route reaches data.
 */
export type Api = Hono<Env>;

/**
 * Adds routes to the authenticated API. This is how optional parts plug in
 * without the core depending on them. A route reaches data through
 * `c.get("db")` and nothing else: an extension is not given the database.
 */
export type Extension = (api: Api) => void;

/**
 * A service many organisations share (ee/src/hosted): signing in and signing
 * up, which come before anyone is known and so see every organisation.
 * Without it the server is one of your own, whose dashboard opens without
 * signing in.
 */
export interface Hosting {
  /** What `/api/v1/auth/options` answers. */
  offers: AuthOptions;
  /**
   * How people get in and how much they may ask: a hosted service's, which
   * counts requests unless told otherwise. The only accounts a server with a
   * hosting has (`Options` takes no others then).
   */
  accounts: Accounts;
  /** Adding a person, on /users, for admins: the core answers 409 no_sign_in without a hosting. */
  addUser: Handler<Env>;
  /** On the server, ahead of everything else: its routes that need no token. */
  open(app: Hono<Env>): void;
  /** On the API, after the large bodies are read and before the transaction a request runs in. */
  early(api: Api): void;
  /** Its routes on the API, as an extension's. */
  routes: Extension;
  /** Started with the server: what it does now and then. */
  start?(): void;
  /** Said once the server listens. */
  said?: string[];
}

/** How people get in, and how much they may ask. */
export interface Accounts {
  /** Whose the dashboard of a server of your own is, opened without signing in (SESSIONLY_ADMIN_EMAIL). */
  admin?: string;
  /** The server is behind a proxy of its own, whose X-Forwarded-For can be believed. */
  trustProxy?: boolean;
  /** Requests a token may make a minute. Not counted if unset. */
  ratePerMinute?: number;
}

class BadRequest extends Error {}

/** Whether a time is one there is: 30 February is read as a day in March, which is another. */
const validTime = (at: string): boolean => {
  const read = new Date(at);
  return !Number.isNaN(read.getTime()) && read.toISOString().slice(0, 19) === at.slice(0, 19) && read.getUTCFullYear() >= 1970;
};


/** Thrown to undo what a request wrote, once its answer is already decided. */
class Undo extends Error {}

/** How long after it failed charging a session to its pull requests is tried again, each time it fails, in milliseconds. */
const CHARGE_RETRIES_MS = [30_000, 5 * 60_000, 30 * 60_000];

/** An error an extension wants answered with a given status and a stable code. */
export class ApiError extends Error {
  status: 400 | 403 | 404 | 409;
  code: string;
  constructor(status: 400 | 403 | 404 | 409, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function time(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new BadRequest(`${name} is not a date or time`);
  return date.toISOString();
}

/**
 * What a request to match pull requests again asks for: one (`repo` and
 * `number`), or those the list's filters choose. Anything that cannot be
 * read as that is refused: left out, it would choose more than was meant.
 */
function matchAsked(sent: unknown): { repo?: string; repo_is?: string; state?: string; since?: string; started?: string; number?: number } {
  if (typeof sent !== "object" || sent === null || Array.isArray(sent)) throw new BadRequest("the body is not a JSON object");
  const body = sent as Record<string, unknown>;
  const said = (key: string) => {
    const value = body[key];
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") throw new BadRequest(`${key} must be text`);
    return value;
  };
  const asked = { repo: said("repo"), repo_is: said("repo_is"), state: said("state"), since: said("since"), started: said("started") };
  if (!("number" in body)) return asked;
  const number = body.number;
  // No higher than the column holds.
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 2147483647) {
    throw new BadRequest("number must be a pull request number");
  }
  return { ...asked, number };
}

function filtersFrom(query: Record<string, string>): Filters {
  const filters: Filters = {
    user: query.user || undefined,
    user_is: query.user_is || undefined,
    repo: query.repo || undefined,
    repo_is: query.repo_is || undefined,
    model: query.model || undefined,
    model_is: query.model_is || undefined,
    tool: query.tool || undefined,
    agent_version_is: query.agent_version_is || undefined,
    runtime: whereItRan(query.runtime),
    q: query.q || undefined,
    since: time(query.since, "since"),
    until: time(query.until, "until"),
    lines_min: lines(query.lines_min, "lines_min"),
    lines_max: lines(query.lines_max, "lines_max"),
  };
  // From and to below: one that ends before it starts is a mistake, not a range of no session.
  if (filters.lines_min !== undefined && filters.lines_max !== undefined && filters.lines_min > filters.lines_max) {
    throw new BadRequest("lines_min must not be more than lines_max");
  }
  return filters;
}

/** A number of lines asked for, or none. */
function lines(value: string | undefined, name: string): number | undefined {
  return value === undefined || value === "" ? undefined : wholeNumber(value, 0, Number.MAX_SAFE_INTEGER, name);
}

/** `true` or `false`, and false when left out. */
function flag(value: string | undefined, name: string): boolean {
  if (value && value !== "true" && value !== "false") throw new BadRequest(`${name} must be true or false`);
  return value === "true";
}

function whereItRan(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value !== "local" && value !== "cloud") throw new BadRequest("runtime must be local or cloud");
  return value;
}

function wholeNumber(value: string | undefined, fallback: number, max: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  // Digits and nothing else: a blank is not 0, nor `1e2` a hundred.
  const n = /^[0-9]+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n)) throw new BadRequest(`${name} must be a whole number`);
  return Math.min(n, max);
}

/**
 * Writes out why requests failed: the first few in any ten seconds as they
 * are, and of the rest how many there were, once the ten seconds are over.
 * With the database away every request fails for one reason, thousands of
 * them a second, and a log of nothing else buries what began it.
 */
export function failureLog(
  options: {
    each?: number;
    ms?: number;
    say?: (what: unknown) => void;
    now?: () => number;
    /** Run `fn` in `ms`: a timer that does not keep the process alive, unless a test has its own. */
    later?: (fn: () => void, ms: number) => void;
  } = {},
): (err: unknown) => void {
  const {
    each = 5,
    ms = 10_000,
    say = console.error,
    now = Date.now,
    later = (fn, wait) => void setTimeout(fn, wait).unref(),
  } = options;
  let began = -Infinity;
  let said = 0;
  let left = 0;
  let waiting = false;
  /** Say how many were left out, if any were. */
  const count = () => {
    if (left) say(`${left} more requests failed in those ${ms / 1000} seconds, and are not written out.`);
    left = 0;
  };
  /**
   * Have the count said when the ten seconds that are running end, whether
   * or not anything fails after them. One timer at a time: if by then other
   * ten seconds are running, with requests left out of their own, it waits
   * for those to end too.
   */
  const sayAtTheEnd = () => {
    if (waiting) return;
    waiting = true;
    later(
      () => {
        waiting = false;
        if (now() - began >= ms) count();
        else if (left) sayAtTheEnd();
      },
      Math.max(0, ms - (now() - began)),
    );
  };
  return (err) => {
    if (now() - began >= ms) {
      count();
      began = now();
      said = 0;
    }
    if (said < each) {
      said++;
      say(err);
      return;
    }
    left++;
    sayAtTheEnd();
  };
}

export type Options = CommonOptions &
  (
    | {
        /** A service many organisations share, with its own accounts. */
        hosting: Hosting;
        accounts?: never;
      }
    | {
        /** None: a server of your own. */
        hosting?: undefined;
        accounts?: Accounts;
      }
  );

interface CommonOptions {
  bootstrap?: Bootstrap;
  /** Folder with the built dashboard, served at the root if given. */
  webRoot?: string;
  extensions?: Extension[];
  /** Where the dashboard counts which of its pages are opened; none: it counts nothing. */
  telemetry?: Telemetry | null;
  /** What the committers kept of a pull request are hashed with (SESSIONLY_HASH_KEY); none: a plain hash. */
  hashKey?: string;
  /** What names what shell commands were doing, for sessions in the cloud (activity.ts); none: commands are not asked for, and not read. */
  activity?: Activity | null;
  /** In place of `CHARGE_RETRIES_MS`: tests do not wait that long. */
  chargeRetriesMs?: number[];
  /** Handed what goes on after an upload was answered (its pull requests matched and charged again): tests wait for it, and so does a server that is stopping. */
  background?: (work: Promise<void>) => void;
  /**
   * What an organisation sets for every repository's Action (an edition's
   * feature), read in the request's own transaction: what `GET /prs/policy`
   * answers. None: every repository's own inputs.
   */
  reportingPolicy?: (db: OrgDb) => Promise<ReportingPolicy | null>;
}

/**
 * What the dashboard may load and talk to: itself, and the address it counts
 * its pages at if it does. Its token is kept in the browser's storage, so a
 * script from anywhere else must never run there: the counting is part of the
 * dashboard's own code, and only sends.
 */
export function dashboardPolicy(telemetry?: Telemetry | null): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    telemetry ? `connect-src 'self' ${new URL(telemetry.host).origin}` : "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * `ownerDb` sees every organisation's rows. Here it only finds whose token a
 * request carries and opens that organisation's transaction; no route below
 * may touch it (`scripts/check-unscoped.mjs` checks each line it is on).
 */
/**
 * Reading pull requests takes several statements, whose figures and
 * sessions have to be of one moment: a report stored between two of them
 * would otherwise leave lines of before beside costs of after. So does an
 * inventory, whose machines and changes are read apart, a comparison,
 * whose groups and cohort are, a summary, whose groups, the days they
 * were spent on (by day) and total are, and what needs attention, whose
 * sessions, days and models are.
 */
const readsAsOne = (method: string, path: string): boolean =>
  method === "GET" &&
  (/\/prs(?:\/[a-z]+){0,2}$/.test(path) || path === "/api/v1/inventory" || path === "/api/v1/compare" || path === "/api/v1/summary" ||
    path === "/api/v1/attention");

/** What a ci token may ask for: pull request reports, what is due after merging, and the organisation's policy for its Action. The whole path, so no other route ending so is one. */
const REPORTING = { PUT: /^\/api\/v1\/prs(?:\/after-merge|\/outcomes|\/ci|\/comment)?$/, GET: /^\/api\/v1\/prs(?:(?:\/outcomes|\/ci)?\/due|\/policy|\/stale|\/findings)$/ };
const PING = "/api/v1/ping";
/**
 * A session's two addresses for an upload: the second for one that brings
 * whole shell commands, which only it reads. A server from before naming
 * them has no such address, and refuses one sent there (404, or 403 for an
 * env token) where it would have kept the commands sent to the first.
 */
const UPLOAD = ["/sessions/:machine/:source/:session", "/sessions/:machine/:source/:session/commands"];
/** A session's address, as either of `UPLOAD` names it. */
const uploadAddress = (c: Context<Env>) => c.req.param() as { machine: string; source: string; session: string };
const UPLOAD_WITH_COMMANDS = /^\/api\/v1\/sessions\/[^/]+\/[^/]+\/[^/]+\/commands$/;

export function createApp(ownerDb: Db, options: Options = {}): Hono<Env> {
  const api = new Hono<Env>();
  const accounts = (options.hosting ? options.hosting.accounts : options.accounts) ?? {};

  api.use("*", async (c, next) => {
    const principal = await authenticate(ownerDb, c.req.header("authorization"), options.bootstrap, {
      hosted: options.hosting !== undefined,
    });
    if (!principal) return c.json({ error: "missing or unknown token" }, 401);
    if (accounts.ratePerMinute) {
      const within = await allowed(ownerDb, `token:${principal.tokenId ?? "environment"}`, 60, accounts.ratePerMinute);
      if (!within) return c.json({ error: "too many requests; try again in a minute", code: "rate_limited" }, 429);
    }
    // A ci token reports pull requests and does nothing else: as they are,
    // counted again after merging, the later commits of merged ones, and
    // what CI said of their commits, each of which it first asks which are
    // due for.
    if (principal.role === "ci") {
      const reporting =
        (c.req.method === "PUT" && REPORTING.PUT.test(c.req.path)) || (c.req.method === "GET" && REPORTING.GET.test(c.req.path));
      if (!reporting && c.req.path !== PING) {
        return c.json({ error: "this token only reports pull requests" }, 403);
      }
    }
    // An env token uploads the sessions of a cloud environment and does nothing
    // else, but for taking one back: as for anyone, only one filed under the
    // token's own address, never one filed under a person the platform named.
    if (principal.role === "env") {
      const uploading =
        ((c.req.method === "PUT" || c.req.method === "DELETE") && /^\/api\/v1\/sessions\/[^/]+\/[^/]+\/[^/]+$/.test(c.req.path)) ||
        (c.req.method === "PUT" && UPLOAD_WITH_COMMANDS.test(c.req.path));
      if (!uploading && c.req.path !== PING) {
        return c.json({ error: "this token only uploads sessions" }, 403);
      }
    }
    // A viewer, of the organisation a repository is shown in, reads and does nothing else, but for signing out.
    if (principal.role === "viewer") {
      const signingOut = c.req.method === "DELETE" && c.req.path === "/api/v1/auth/session";
      if (c.req.method !== "GET" && !signingOut) {
        return c.json({ error: "a viewer can only look", code: "viewer" }, 403);
      }
    }
    c.set("principal", principal);
    await next();
  });

  api.use(
    "*",
    bodyLimit({
      maxSize: MAX_UPLOAD_BYTES,
      onError: (c) => c.json({ error: "the request is too large" }, 413),
    }),
  );

  // The two large bodies are parsed and checked before the transaction
  // below begins, so that no database connection (or the embedded database,
  // which is a single one) is held while megabytes of JSON are read through.
  api.on("PUT", UPLOAD, async (c, next) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "the body is not JSON" }, 400);
    }
    const problems = uploadProblems(body);
    if (problems) return c.json({ error: "the upload does not match the schema", problems }, 422);
    const upload = body as Upload;
    const s = upload.session ?? {};
    const { machine, source, session } = uploadAddress(c);
    if (!s.machine_id || !s.source || !s.session_id) {
      return c.json({ error: "session.machine_id, source and session_id are required" }, 422);
    }
    if (s.machine_id !== machine || s.source !== source || s.session_id !== session) {
      return c.json({ error: "the address does not match the session in the body" }, 422);
    }
    if (s.content === "local") {
      return c.json({ error: "local records are not for upload; send previews or metadata" }, 422);
    }
    // A whole shell command is never stored: the model is asked what it was
    // doing, here and not in the transaction below, which holds the
    // organisation's uploads while it runs. What was said of the session's
    // commands before is read first, in a transaction of its own.
    let kept: ReturnType<typeof keptActivities> = new Map();
    // Commands are read only from the address for them: any sent to the other are taken out unread.
    let read = UPLOAD_WITH_COMMANDS.test(c.req.path) ? (options.activity ?? null) : null;
    // Without a model nothing is read, and `storeUpload` keeps what was said before.
    if (read && mayNeedNaming(upload)) {
      const row = await ownerDb.asOrg(c.get("principal").orgId, async (db) => {
        // An upload that will not be stored has its commands taken out unread: a repository its person stopped, above all.
        // Stopped by now, that is: one stopped while its commands are being read is refused when it is stored, the commands already read.
        if (await wouldRefuse(db, upload, c.get("principal"))) return null;
        const [row] = await db.query<{ calls: unknown }>(
          `SELECT payload #> '{session,tool_calls}' AS calls FROM sessions
           WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4`,
          [db.orgId, machine, source, session],
        );
        return row ?? {};
      });
      if (row === null) read = null;
      else kept = keptActivities(row.calls);
    }
    c.set("upload", await named(upload, kept, read, undefined, c.get("principal").orgId));
    await next();
  });
  api.put("/prs", async (c, next) => {
    if (c.get("principal").role === "member") {
      return c.json({ error: "reporting pull requests needs a ci or admin token" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "the body is not JSON" }, 400);
    }
    c.set("report", checkReport(body));
    await next();
  });

  // A file's every line, as hashes, for each file asked for: parsed out here too.
  api.put("/prs/after-merge", async (c, next) => {
    const role = c.get("principal").role;
    if (role !== "admin" && role !== "ci") {
      return c.json({ error: "reporting pull requests needs a ci or admin token" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "the body is not JSON" }, 400);
    }
    c.set("afterMerge", checkAfterMerge(body));
    await next();
  });

  // A base branch's later commits, for the pull requests merged into it that
  // are due: parsed here too. Kept further down (after a hosting's hooks).
  api.put("/prs/outcomes", async (c, next) => {
    const role = c.get("principal").role;
    if (role !== "admin" && role !== "ci") {
      return c.json({ error: "reporting pull requests needs a ci or admin token" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "the body is not JSON" }, 400);
    }
    c.set("outcomes", checkOutcomes(body));
    await next();
  });

  // What CI said of heads and merge commits: parsed here too, for a hosting's hooks.
  api.put("/prs/ci", async (c, next) => {
    const role = c.get("principal").role;
    if (role !== "admin" && role !== "ci") {
      return c.json({ error: "reporting pull requests needs a ci or admin token" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "the body is not JSON" }, 400);
    }
    c.set("ci", checkCiReport(body));
    await next();
  });

  // Matching again the pull requests the list's filters choose. Each has a
  // transaction of its own, so this is answered here, before the one the
  // rest of a request runs in: none is held for as long as all of them take.
  api.post("/prs/match", async (c, next) => {
    const asked = matchAsked(await c.req.json().catch(() => null));
    if (asked.number !== undefined) return next();
    adminsOnly(c.get("principal"));
    const filters = pullFilters({ repo: asked.repo ?? "", repo_is: asked.repo_is ?? "", state: asked.state ?? "", since: asked.since ?? "" });
    const each = <T>(fn: (db: OrgDb) => Promise<T>) => ownerDb.asOrg(c.get("principal").orgId, fn);
    return c.json(await rematchPulls(each, filters, time(asked.started, "started"), options.hashKey, failed));
  });

  // The pull requests a session just stored adds lines to are found and
  // matched again once it is committed, each in a transaction of its own, as
  // above. What fails is logged: the session is stored all the same. The
  // upload is not kept waiting for any of it: a report may hold the
  // organisation's lines for longer than whoever uploads waits for an answer,
  // and the session is stored. Its pull requests are a moment behind it.
  api.on("PUT", UPLOAD, async (c, next) => {
    await next();
    const stored = c.get("stored");
    const spent = c.get("spent");
    if (c.res.status !== 200 || (!spent && !stored)) return;
    // The body as it was sent, whole commands and all, is let go: what goes on below holds `c` for as long as it takes (tries again included).
    c.req.bodyCache = {};
    // What fails (a report held the organisation's lines for too long) is tried again, later each
    // time: a session's last upload is followed by no other that would charge it.
    const charging = async (key: NonNullable<typeof spent>, tries: number[]): Promise<void> => {
      try {
        await ownerDb.asOrg(c.get("principal").orgId, (db) => chargeSession(db, key));
      } catch (err) {
        failed(err);
        const [wait, ...rest] = tries;
        if (wait != null) setTimeout(() => void charging(key, rest), wait).unref();
      }
    };
    const after = async (): Promise<void> => {
      // What it cost, or where, is another: its pull requests are charged again, whether or not
      // any of them has other lines of it now.
      if (spent) await charging(spent, options.chargeRetriesMs ?? CHARGE_RETRIES_MS);
      if (!stored) return;
      try {
        for (const { repo, number } of await ownerDb.asOrg(c.get("principal").orgId, (db) => pullsAddedTo(db, stored, options.hashKey))) {
          try {
            await ownerDb.asOrg(c.get("principal").orgId, (db) => rematchPull(db, repo, number, options.hashKey, { uploaded: true }));
          } catch (err) {
            failed(err);
          }
        }
      } catch (err) {
        failed(err);
      }
    };
    const work = after();
    options.background?.(work);
  });

  // The organisation's data, as a file. Read a page at a time, each in its
  // own transaction, and before the one transaction the rest of a request
  // runs in: the embedded database has a single connection, and holding it
  // for the whole download would stop every other request. The next page is
  // read when the client takes another line, so a slow download does not
  // queue the rest of the organisation.
  api.get("/export", async (c) => {
    const p = c.get("principal");
    if (!p.owner) return c.json({ error: "only the owner of an organisation can do this" }, 403);
    // Counted from the last export that was allowed, inside one transaction so
    // two at once cannot both pass. A refusal above takes none of the ten minutes.
    const within = await ownerDb.transaction((tx) => onceEvery(tx, exportKey(p.orgId), 600));
    if (!within) {
      return c.json(
        { error: "an organisation can be exported once every ten minutes; try again later", code: "rate_limited" },
        429,
      );
    }
    const exportedAt = new Date().toISOString();
    const filename = `sessionly-${p.orgId}-${exportedAt.slice(0, 10)}.jsonl`;
    c.header("content-type", "application/x-ndjson; charset=utf-8");
    c.header("content-disposition", `attachment; filename="${filename}"`);
    const each = <T>(fn: (db: OrgDb) => Promise<T>) => ownerDb.asOrg(c.get("principal").orgId, fn);
    const encoder = new TextEncoder();
    const lines = exportLines(each, exportedAt);
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const next = await lines.next();
          if (next.done) {
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`));
        } catch (err) {
          controller.error(err);
        }
      },
      async cancel() {
        await lines.return(undefined);
      },
    });
    return c.body(body);
  });

  options.hosting?.early(api);

  // The later commits parsed above, kept with one transaction for each pull
  // request they are read for, before the one the rest of a request runs in:
  // none is held while the others are walked.
  api.put("/prs/outcomes", async (c) => {
    const each = <T>(fn: (db: OrgDb) => Promise<T>) => ownerDb.asOrg(c.get("principal").orgId, fn);
    return c.json(await storeOutcomes(each, c.get("outcomes")!, options.hashKey));
  });

  // The rest of the request runs in one transaction, as the organisation of
  // its token: `c.get("db")` sees that organisation's rows and no others.
  api.use("*", async (c, next) => {
    // Any other body is read first too, so that a slow sender holds no
    // connection. As text, which is what an upload or a report was parsed
    // from and is kept: asking for bytes would make a second copy of it.
    if (c.req.raw.body) await c.req.text();
    try {
      await ownerDb.asOrg(c.get("principal").orgId, async (orgDb) => {
        c.set("db", orgDb);
        await next();
        // A handler that threw has been answered for already (see onError).
        // What it wrote before throwing must not stay.
        if (c.error) throw new Undo();
      }, { snapshot: readsAsOne(c.req.method, c.req.path) });
    } catch (err) {
      if (!(err instanceof Undo)) throw err;
    }
  });

  const failed = failureLog();
  api.onError((err, c) => {
    if (err instanceof BadRequest || err instanceof RepoNameError) {
      return c.json({ error: err.message }, 400);
    }
    if (err instanceof RemovedPerson) {
      return c.json({ error: err.message, code: "person_removed", ...err.answer }, 403);
    }
    if (err instanceof BadReport) return c.json({ error: err.message }, 422);
    if (err instanceof ApiError) return c.json({ error: err.message, code: err.code }, err.status);
    if (err instanceof UserProblem) return c.json({ error: err.message, code: err.code }, err.status);
    failed(err);
    return c.json({ error: "internal error" }, 500);
  });

  const whoami = (p: Principal) => ({ ok: true, org: p.orgId, email: p.email, name: p.name, role: p.role });
  // `activity`: this server names what shell commands were doing, and a collector in the cloud may send them whole.
  api.get("/ping", (c) => c.json({ ...whoami(c.get("principal")), ...(options.activity?.reads() ? { activity: options.activity.model } : {}) }));
  api.get("/me", async (c) => {
    const p = c.get("principal");
    return c.json({
      ...whoami(p),
      org_name: await orgName(c.get("db")),
      signed_in: p.userId !== null,
      owner: p.owner,
      opened: p.opened === true,
    });
  });

  // Sign out: the token someone got by signing in stops working.
  api.delete("/auth/session", async (c) => {
    const p = c.get("principal");
    const db = c.get("db");
    if (p.tokenId) {
      await db.query(
        `UPDATE tokens SET revoked_at = now() WHERE org_id = $1 AND id = $2 AND sign_in IS NOT NULL`,
        [db.orgId, p.tokenId],
      );
    }
    return c.json({ signed_out: true });
  });

  // A person's own tokens, for their machines: what `sessionly connect` is given.
  const mine = new Hono<Env>();
  mine.use("*", async (c, next) => {
    const role = c.get("principal").role;
    if (role !== "admin" && role !== "member") return c.json({ error: "this token is not a person's" }, 403);
    await next();
  });
  mine.get("/", async (c) => {
    const db = c.get("db");
    const tokens = await db.query(
      `SELECT id, email, name, role, created_at, last_used_at, revoked_at FROM tokens
       WHERE org_id = $1 AND email = $2 AND role = 'member' AND sign_in IS NULL ORDER BY created_at`,
      [db.orgId, c.get("principal").email],
    );
    return c.json({ tokens });
  });
  mine.post("/", async (c) => {
    const p = c.get("principal");
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : null;
    // Always a member's: it uploads this person's sessions and reads only those.
    const created = await createToken(c.get("db"), { email: p.email, name, role: "member", userId: p.userId });
    return c.json({ ...created, email: p.email, name, role: "member" }, 201);
  });
  mine.delete("/:id", async (c) => {
    const db = c.get("db");
    const rows = await db.query(
      `UPDATE tokens SET revoked_at = now()
       WHERE org_id = $1 AND id = $2 AND email = $3 AND role = 'member' AND sign_in IS NULL AND revoked_at IS NULL
       RETURNING id`,
      [db.orgId, c.req.param("id"), c.get("principal").email],
    );
    return rows.length ? c.json({ revoked: true }) : c.json({ error: "no such active token" }, 404);
  });
  api.route("/me/tokens", mine);

  api.on("PUT", UPLOAD, async (c) => {
    const upload = c.get("upload");
    if (!upload) throw new Error("the upload was not checked");
    const { machine, source, session } = uploadAddress(c);
    const key = { machine_id: machine, source, session_id: session };
    let result: StoreResult;
    try {
      result = await storeUpload(c.get("db"), upload, c.get("principal"));
    } catch (err) {
      if (err instanceof Conflict) return c.json({ error: err.message }, 409);
      throw err;
    }
    // Uploaded again at every turn, mostly as it was: then no pull request has anything new.
    if (result.stored && result.changed) c.set("stored", key);
    if (result.stored && result.spent) c.set("spent", key);
    // Not stored, and not excluded: the server already has more of this cloud session.
    // Excluded: the person stopped the repository, so the session was not kept.
    const { changed: _, spent: __, ...answer } = result;
    return c.json(answer);
  });

  // The uploader takes a session back: its machine no longer has it as one
  // (a subagent's thread, since folded into the session that started it).
  // Having none of theirs to remove is an answer too, not a failure: a 404
  // here is left to mean a server that has no such address yet.
  api.delete("/sessions/:machine/:source/:session", async (c) => {
    const { machine, source, session } = c.req.param();
    const removed = await removeUpload(c.get("db"), c.get("principal"), {
      machine_id: machine,
      source,
      session_id: session,
    });
    return c.json({ removed });
  });

  api.get("/summary", async (c) => {
    const query = c.req.query();
    const by = (query.by ?? "user") as GroupBy;
    if (!GROUPINGS.includes(by)) {
      throw new BadRequest(`by must be ${GROUPINGS.slice(0, -1).join(", ")} or ${GROUPINGS.at(-1)}`);
    }
    return c.json(await summarize(c.get("db"), c.get("principal"), by, filtersFrom(query)));
  });

  // What needs a look: models with no price, and spending far above the usual. A member's are their own.
  api.get("/attention", async (c) => c.json(await attention(c.get("db"), c.get("principal"), filtersFrom(c.req.query()))));

  // For anyone who may read sessions: a member's are their own.
  api.get("/mcp", async (c) => {
    const { server, ...query } = c.req.query();
    const filters = filtersFrom(query);
    const db = c.get("db");
    const viewer = c.get("principal");
    // A name like ".." cannot travel in a URL path segment.
    return c.json(server === undefined ? await mcp.servers(db, viewer, filters) : await mcp.tools(db, viewer, filters, server));
  });
  api.get("/mcp/:server", async (c) =>
    c.json(await mcp.tools(c.get("db"), c.get("principal"), filtersFrom(c.req.query()), c.req.param("server"))),
  );

  api.get("/compare", async (c) => {
    const query = c.req.query();
    const by = (query.by || "tool") as CompareBy;
    if (!COMPARE_BY.includes(by)) throw new BadRequest(`by must be ${COMPARE_BY.slice(0, -1).join(", ")} or ${COMPARE_BY.at(-1)}`);
    const age = (query.age || "7d") as Age;
    if (!CHECKPOINTS.includes(age)) throw new BadRequest(`age must be ${CHECKPOINTS.slice(0, -1).join(", ")} or ${CHECKPOINTS.at(-1)}`);
    const tools = [...new Set((query.tools ?? "").split(",").map((t) => t.trim()).filter(Boolean))];
    if (!tools.every((t) => AGENT_NAME.test(t))) throw new BadRequest("tools must be agents, between commas");
    const asked = {
      by,
      age,
      tools,
      common_users: flag(query.common_users, "common_users"),
      common_repos: flag(query.common_repos, "common_repos"),
      filters: filtersFrom(query),
    };
    return c.json(await compare(c.get("db"), c.get("principal"), asked));
  });

  api.get("/inventory", async (c) => {
    const query = c.req.query();
    const options = {
      graceDays: wholeNumber(query.grace_days, GRACE_DAYS, 3650, "grace_days"),
      inactiveDays: wholeNumber(query.inactive_days, INACTIVE_DAYS, 3650, "inactive_days"),
      eventsLimit: wholeNumber(query.events_limit, EVENTS.limit, EVENTS.most, "events_limit"),
    };
    return c.json(await inventory(c.get("db"), c.get("principal"), filtersFrom(query), options));
  });

  api.get("/inventory/timeline", async (c) => {
    const query = c.req.query();
    const bucket = query.bucket || "week";
    if (bucket !== "day" && bucket !== "week") throw new BadRequest("bucket must be day or week");
    return c.json(await versionTimeline(c.get("db"), c.get("principal"), filtersFrom(query), bucket));
  });

  api.get("/sessions", async (c) => {
    const query = c.req.query();
    const page = {
      retries: query.sort === "retries",
      limit: wholeNumber(query.limit, 50, 500, "limit"),
      offset: wholeNumber(query.offset, 0, Number.MAX_SAFE_INTEGER, "offset"),
    };
    return c.json(await listSessions(c.get("db"), c.get("principal"), filtersFrom(query), page));
  });

  // Which sessions of theirs the server has from one machine, whoever asks:
  // an admin's machine is told of the admin's sessions, like anyone's.
  api.get("/sessions/held", async (c) => {
    const p = c.get("principal");
    if (p.role !== "admin" && p.role !== "member") return c.json({ error: "this token is not a person's" }, 403);
    const machine = c.req.query("machine");
    if (!machine) throw new BadRequest("name the machine");
    return c.json(await heldSessions(c.get("db"), p.email, machine));
  });

  api.get("/sessions/:machine/:source/:session", async (c) => {
    const { machine, source, session } = c.req.param();
    const found = await getSession(c.get("db"), c.get("principal"), {
      machine_id: machine,
      source,
      session_id: session,
    });
    return found ? c.json(found) : c.json({ error: "no such session" }, 404);
  });

  api.get("/files", async (c) => {
    const query = c.req.query();
    const limit = wholeNumber(query.limit, 200, 2000, "limit");
    return c.json(await listFiles(c.get("db"), c.get("principal"), filtersFrom(query), limit));
  });

  api.get("/filters", async (c) => c.json(await filterOptions(c.get("db"), c.get("principal"))));

  // Repositories a person stopped submitting. Only their own sessions are
  // deleted; a token that is not a person's cannot do this (ci and env are
  // already refused above, and this refuses anything else).
  const excluded = new Hono<Env>();
  excluded.use("*", async (c, next) => {
    const role = c.get("principal").role;
    if (role !== "admin" && role !== "member") return c.json({ error: "this token is not a person's" }, 403);
    await next();
  });
  excluded.get("/", async (c) => c.json(await listExcluded(c.get("db"), c.get("principal").email)));
  excluded.put("/", async (c) => {
    // Any JSON is a body, `null` too: only an object can name a repository.
    const body = (await c.req.json().catch(() => null)) as { repo?: unknown } | null;
    return c.json(await excludeRepo(c.get("db"), c.get("principal").email, body?.repo));
  });
  excluded.delete("/", async (c) => {
    const repo = await includeRepo(c.get("db"), c.get("principal").email, c.req.query("repo"));
    return repo ? c.json({ repo, removed: true }) : c.json({ error: "no such repository" }, 404);
  });
  api.route("/repos/excluded", excluded);

  // Pull requests: the GitHub Action reports them, admins read them.
  const adminsOnly = (p: Principal) => {
    if (p.role !== "admin") throw new ApiError(403, "admins_only", "admins only");
  };
  /** What an admin can read, a viewer can read too. */
  const readersOnly = (p: Principal) => {
    if (p.role !== "admin" && p.role !== "viewer") throw new ApiError(403, "admins_only", "admins only");
  };
  const pullFilters = (query: Record<string, string>): PullFilters => {
    const state = query.state || undefined;
    if (state && !["open", "merged", "closed"].includes(state)) {
      throw new BadRequest("state must be open, merged or closed");
    }
    // `repo_is`: exactly a repository (its own name, the one its branch is in, or another it goes by), not a substring.
    return { repo: query.repo || undefined, sessions_repo: query.repo_is || undefined, state, since: time(query.since, "since") };
  };
  // Answered with the heads of it whose CI is still pending: the same run reads them.
  api.put("/prs", async (c) => {
    const report = c.get("report");
    if (!report) throw new Error("the report was not checked");
    const attribution = await storePull(c.get("db"), report, options.hashKey);
    // `reported_at` is what a comment written from this answer is as of: the Action says it back (`PUT /prs/comment`).
    // `event` is what the report is kept as, which the comment's words go by.
    const reported = await pullReported(c.get("db"), report.repo, report.number);
    return c.json({ stored: true, attribution, reported_at: reported?.at ?? null, event: reported?.event ?? report.event, ci_pending: await ciPending(c.get("db"), report.repo, report.number) });
  });
  // A merged pull request's agent lines counted again on the branch it was
  // merged into: the Action asks which are due, reads their files there, and
  // sends those as hashes.
  const reportersOnly = (p: Principal) => {
    if (p.role !== "admin" && p.role !== "ci") throw new ApiError(403, "admins_only", "reporting pull requests needs a ci or admin token");
  };
  api.get("/prs/due", async (c) => {
    reportersOnly(c.get("principal"));
    const repo = c.req.query("repo");
    if (!repo) throw new BadRequest("repo is required");
    return c.json({ due: await pullsDue(c.get("db"), repo.replace(/\/+$/, "")) });
  });
  // Where the pull request's local review runs' findings point, and when each ran: the Action says what followed them.
  api.get("/prs/findings", async (c) => {
    reportersOnly(c.get("principal"));
    const query = c.req.query();
    if (!query.repo) throw new BadRequest("repo is required");
    const number = wholeNumber(query.number, 0, MOST_COUNT, "number");
    if (number < 1) throw new BadRequest("number must be a pull request number");
    return c.json(await findingsToCheck(c.get("db"), query.repo.replace(/\/+$/, ""), number));
  });
  // What hosted review bots cost, as admins enter it: the review value rows spread it.
  api.get("/review-prices", async (c) => {
    readersOnly(c.get("principal"));
    return c.json({ prices: await reviewPrices(c.get("db")) });
  });
  api.put("/review-prices", async (c) => {
    adminsOnly(c.get("principal"));
    try {
      const prices = checkPrices(await c.req.json().catch(() => null));
      return c.json({ prices: await setReviewPrices(c.get("db"), prices) });
    } catch (err) {
      if (err instanceof BadPrices) throw new BadRequest(err.message);
      throw err;
    }
  });
  // Pull requests whose comment no longer says what the server has, with what it is to say: a
  // scheduled run of the Action rewrites those.
  api.get("/prs/stale", async (c) => {
    reportersOnly(c.get("principal"));
    const repo = c.req.query("repo");
    if (!repo) throw new BadRequest("repo is required");
    return c.json({ stale: await pullsStale(c.get("db"), repo.replace(/\/+$/, "")) });
  });
  // The Action wrote a pull request's comment from figures as of a time the server gave it, or found none to rewrite.
  api.put("/prs/comment", async (c) => {
    reportersOnly(c.get("principal"));
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw new BadRequest("the body is not a JSON object");
    if (typeof body.repo !== "string" || body.repo === "") throw new BadRequest("repo is required");
    if (!Number.isInteger(body.number) || (body.number as number) < 1 || (body.number as number) > MOST_COUNT) throw new BadRequest("number must be a pull request number");
    if (typeof body.written !== "boolean") throw new BadRequest("written must be true or false");
    const asOf = body.as_of ?? null;
    if (asOf !== null && (typeof asOf !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/.test(asOf) || !validTime(asOf))) throw new BadRequest("as_of must be a time the server gave");
    const stored = await pullCommented(c.get("db"), body.repo.replace(/\/+$/, ""), body.number as number, body.written, asOf);
    return stored ? c.json({ stored }) : c.json({ error: "no such pull request" }, 404);
  });
  api.put("/prs/after-merge", async (c) => {
    const report = c.get("afterMerge");
    if (!report) throw new Error("the report was not checked");
    const stored = await storeAfterMerge(c.get("db"), report);
    return stored ? c.json({ stored }) : c.json({ error: "no such pull request" }, 404);
  });
  // Merged pull requests whose later commits are to be read; and `since`,
  // from the Action's `outcomes-since`, to read those of earlier ones too.
  api.get("/prs/outcomes/due", async (c) => {
    reportersOnly(c.get("principal"));
    const repo = c.req.query("repo");
    if (!repo) throw new BadRequest("repo is required");
    return c.json(await outcomesDue(c.get("db"), repo.replace(/\/+$/, ""), time(c.req.query("since"), "since") ?? null));
  });
  // What the organisation sets for every repository's Action, if anything: asked once a run, when it reads later commits or CI.
  api.get("/prs/policy", async (c) => {
    reportersOnly(c.get("principal"));
    return c.json({ policy: (await options.reportingPolicy?.(c.get("db"))) ?? null });
  });
  // Commits whose CI the Action is to read: heads still pending, and merge commits not known yet.
  api.get("/prs/ci/due", async (c) => {
    reportersOnly(c.get("principal"));
    const repo = c.req.query("repo");
    if (!repo) throw new BadRequest("repo is required");
    return c.json(await ciDue(c.get("db"), repo.replace(/\/+$/, "")));
  });
  api.put("/prs/ci", async (c) => {
    const report = c.get("ci");
    if (!report) throw new Error("the report was not checked");
    return c.json(await storeCi(c.get("db"), report));
  });
  // What later commits did to merged pull requests' lines, summed by group (merge clock).
  api.get("/prs/outcomes/summary", async (c) => {
    readersOnly(c.get("principal"));
    const query = c.req.query();
    const by = (query.by || "tool") as PullOutcomesBy;
    if (!["tool", "model", "user", "repo", "day"].includes(by)) throw new BadRequest("by must be tool, model, user, repo or day");
    const filters = pullFilters({ repo: query.repo ?? "", repo_is: query.repo_is ?? "", state: "", since: query.since ?? "" });
    for (const flag of ["single", "cohort"]) {
      if (query[flag] && !["true", "false"].includes(query[flag]!)) throw new BadRequest(`${flag} must be true or false`);
    }
    return c.json(
      await summarizeOutcomes(c.get("db"), by, {
        ...filters,
        until: time(query.until, "until"),
        single: query.single === "true",
        cohort: query.cohort === "true",
        tool: query.tool || undefined,
        model: query.model || undefined,
        user: query.user || undefined,
      }),
    );
  });
  api.get("/prs/summary", async (c) => {
    readersOnly(c.get("principal"));
    return c.json(await summarizePulls(c.get("db"), pullFilters(c.req.query())));
  });
  // The repository's name has slashes in it, so it is asked for by query.
  api.get("/prs/detail", async (c) => {
    readersOnly(c.get("principal"));
    const query = c.req.query();
    if (!query.repo) throw new BadRequest("repo is required");
    const number = wholeNumber(query.number, 0, 2 ** 31 - 1, "number");
    const pull = await getPull(c.get("db"), query.repo, number);
    if (!pull) return c.json({ error: "no such pull request" }, 404);
    const ci = await ciOf(c.get("db"), query.repo, number);
    return c.json({
      ...pull,
      // Whether CI was red where each session's lines arrived, beside the session.
      sessions: pull.sessions && pull.sessions.map((s) => ({ ...s, red_on_arrival: ci.red_on_arrival.get(`${s.machine_id}\n${s.source}\n${s.session_id}`) ?? null })),
      after_merge: await afterMergeOf(c.get("db"), query.repo, number),
      outcomes: await outcomesOf(c.get("db"), query.repo, number),
      heads: ci.heads,
      merge_ci: ci.merge_ci,
      merge_commit_sha: ci.merge_commit_sha,
      merge_known_at: ci.merge_known_at,
    } satisfies PullDetail);
  });
  // Match one pull request's lines again against the sessions held now.
  // (Several, which the list's filters choose, are matched further up.)
  api.post("/prs/match", async (c) => {
    adminsOnly(c.get("principal"));
    const { repo, number } = matchAsked(await c.req.json().catch(() => null));
    if (!repo) throw new BadRequest("repo is required");
    const matched = await rematchPull(c.get("db"), repo, number!, options.hashKey);
    if (!matched) return c.json({ error: "no such pull request" }, 404);
    if (matched === "needs_report") {
      throw new ApiError(
        409,
        "needs_report",
        "this pull request was last reported before what it is matched by was kept; the Action has to report it once more",
      );
    }
    return c.json(matched);
  });
  api.get("/prs", async (c) => {
    readersOnly(c.get("principal"));
    const query = c.req.query();
    const page = {
      limit: wholeNumber(query.limit, 50, 500, "limit"),
      offset: wholeNumber(query.offset, 0, Number.MAX_SAFE_INTEGER, "offset"),
    };
    const list = await listPulls(c.get("db"), pullFilters(query), page);
    // What later commits and CI did to the merged ones, as each one's own page has it.
    const later = await laterOfPulls(c.get("db"), list.pulls.filter((p) => p.state === "merged").map((p) => ({ repo: p.repo, number: p.number })));
    return c.json({
      ...list,
      pulls: list.pulls.map((p) => (p.state === "merged" ? { ...p, later: later.get(`${p.repo}\n${p.number}`)?.later ?? null, merge_ci_state: later.get(`${p.repo}\n${p.number}`)?.merge_ci ?? null } : p)),
    });
  });

  // Token management, for admins.
  const admin = new Hono<Env>();
  admin.use("*", async (c, next) => {
    if (c.get("principal").role !== "admin") return c.json({ error: "admins only" }, 403);
    await next();
  });
  admin.get("/", async (c) => c.json({ tokens: await listTokens(c.get("db")) }));
  admin.post("/", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const email = emailFrom(body.email);
    const role = (body.role ?? "member") as Role;
    if (!email) throw new BadRequest("email is required, as a plain address of 254 characters at most");
    if (role !== "admin" && role !== "member" && role !== "ci" && role !== "env") {
      throw new BadRequest("role must be admin, member, ci or env");
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;
    const created = await createToken(c.get("db"), { email, name, role });
    // The only time the token itself is returned.
    return c.json({ ...created, email, name, role }, 201);
  });
  admin.delete("/:id", async (c) =>
    (await revokeToken(c.get("db"), c.req.param("id")))
      ? c.json({ revoked: true })
      : c.json({ error: "no such active token" }, 404),
  );
  api.route("/tokens", admin);

  // The people of the organisation, for admins. On the hosted service they
  // are added there (ee/src/hosted); a server of your own has those it had
  // when it had signing in, for an admin to remove.
  const users = new Hono<Env>();
  users.use("*", async (c, next) => {
    if (c.get("principal").role !== "admin") return c.json({ error: "admins only" }, 403);
    await next();
  });
  users.get("/", async (c) => c.json({ users: await listUsers(c.get("db")) }));
  users.post(
    "/",
    options.hosting?.addUser ?? ((c) => c.json({ error: "signing in is not set up here; create a token instead", code: "no_sign_in" }, 409)),
  );
  users.delete("/:id", async (c) => {
    // data=true also deletes their sessions and the repositories they stopped.
    // Anything else is the removal alone, as it always was.
    await removeUser(c.get("db"), c.req.param("id"), c.get("principal"), { data: c.req.query("data") === "true" });
    return c.json({ removed: true });
  });
  // Let someone in with another account than the one they signed in with:
  // for anyone but oneself, the owner included, who cannot be removed.
  users.post("/:id/forget-account", async (c) =>
    c.json(await forgetAccount(c.get("db"), { id: c.req.param("id") }, c.get("principal"))),
  );
  api.route("/users", users);

  if (options.hosting) {
    options.hosting.routes(api);
  } else {
    // A server of one team has no request to delete its organisation: whoever runs it drops the database.
    api.delete("/org", (c) => {
      if (!c.get("principal").owner) return c.json({ error: "only the owner of an organisation can do this" }, 403);
      return c.json(
        { error: "deleting an organisation is for the hosted service; on a server of your own, drop the database" },
        403,
      );
    });
  }
  for (const extend of options.extensions ?? []) extend(api);

  const app = new Hono<Env>();
  // For whatever keeps the server running: alive, and able to reach its database.
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    try {
      await ownerDb.query(`SELECT 1`);
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  options.hosting?.open(app);
  // What it offers, and opening a dashboard, need no token, so they come before the API that does.
  app.route("/api/v1/auth", openRoutes(ownerDb, { ...accounts, offers: options.hosting?.offers }));
  // Asked before anyone signs in, so that a page is counted whoever opens it.
  const telemetry = options.telemetry ?? null;
  app.get("/api/v1/telemetry", (c) => c.json(telemetry));
  app.route("/api/v1", api);
  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));
  if (options.webRoot) {
    const policy = dashboardPolicy(telemetry);
    app.use("/*", async (c, next) => {
      await next();
      c.header("Content-Security-Policy", policy);
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Referrer-Policy", "no-referrer");
    });
    app.use("/*", serveStatic({ root: options.webRoot }));
  }
  return app;
}
