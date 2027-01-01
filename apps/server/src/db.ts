// Database access. The server speaks Postgres. Without a DATABASE_URL it runs
// on PGlite (Postgres compiled to WebAssembly, stored in a local folder), so a
// single process is enough to try it or to self-host for a small team.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import type { Upload } from "@sessionly/schema";
import { retryColumns } from "./retries.ts";
import { asKeptVersion } from "./kept-version.ts";
import { SEEN_AT } from "./seen-at.ts";
import { CHECKPOINT_BASIS, COUNTED_ON, mergeOutcomes, ofBasis, storedNow } from "./sessions.ts";
import { FILE_COUNTS, FROM_ROOT, GOES_UP, OUTSIDE_REPO, REWRITE_FIGURES } from "./within-repo.ts";

/** Anything a statement can be sent to. */
export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

/**
 * The database as one organisation sees it. Every statement runs as the
 * database's app role (see `APP_ROLE`), for which row-level security hides
 * and refuses the rows of any other organisation. This is what request
 * handlers get.
 */
export interface OrgDb extends Queryable {
  readonly orgId: string;
}

/**
 * The database as its owner sees it: every organisation's rows. Only the few
 * places that run before an organisation is known use it (finding a token,
 * signing up, the command line); `scripts/check-unscoped.mjs` keeps that
 * list short.
 */
export interface Db extends Queryable {
  /**
   * Run `fn` as the app role with row-level security set to `orgId`, in one
   * transaction. With `snapshot`, every statement of it sees the database as
   * it was when the first one ran: for a request that only reads, and reads
   * in several statements what has to agree.
   */
  asOrg<T>(orgId: string, fn: (db: OrgDb) => Promise<T>, options?: { snapshot?: boolean }): Promise<T>;
  /**
   * Run `fn` in one transaction, as the owner. `patient` is for bringing the
   * database up to date: no limit on how long a statement may take, since a
   * large table takes as long as it takes, and the copies that wait for the
   * one that is doing it wait as long.
   */
  transaction<T>(fn: (tx: Queryable) => Promise<T>, options?: { patient?: boolean; snapshot?: boolean }): Promise<T>;
  close(): Promise<void>;
}

/**
 * The name of the role requests run as, as SQL. Each database has its own:
 * roles belong to the whole cluster, and one shared name would let the user
 * of another database on it (a staging copy, say) take this one's role too.
 *
 * The name is made from a hash of the database's name, so it is 30 bytes
 * whatever the database is called (Postgres cuts names at 63 bytes, not
 * characters), and two long names that begin alike do not end up sharing one.
 */
export const APP_ROLE = `('sessionly_app_' || left(encode(sha256(convert_to(current_database(), 'UTF8')), 'hex'), 16))`;

/** The same name, worked out here for the database called `database`. */
export function appRoleOf(database: string): string {
  return `sessionly_app_${createHash("sha256").update(database, "utf8").digest("hex").slice(0, 16)}`;
}

/**
 * Makes the role if it is missing, and lets this user switch to it if it may
 * not yet. A user who may create roles does both for itself. One who may not
 * (the kind a managed database's panel creates) needs `roleSetup` run by the
 * database's admin; after that there is nothing left for this to do.
 */
const ROLE_STEP = `DO $$
   DECLARE app text := ${APP_ROLE};
   BEGIN
     IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = app) THEN
       EXECUTE format('CREATE ROLE %I NOLOGIN', app);
     END IF;
     IF NOT pg_has_role(current_user::name, app::name, 'SET') THEN
       EXECUTE format('GRANT %I TO %I', app, current_user);
     END IF;
   END $$`;

/**
 * What the admin of a database runs, connected to that database, when its
 * user `user` may not create roles. It works out the role's name itself, so
 * it is the same text for every database, and it can be run again (after the
 * database was renamed or restored under another name, say).
 */
export function roleSetup(user: string): string {
  return [
    `DO $$`,
    `DECLARE app text := 'sessionly_app_' || left(encode(sha256(convert_to(current_database(), 'UTF8')), 'hex'), 16);`,
    `BEGIN`,
    `  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = app) THEN`,
    `    EXECUTE format('CREATE ROLE %I NOLOGIN', app);`,
    `  END IF;`,
    `  EXECUTE format('GRANT %I TO %I', app, '${user.replace(/'/g, "''")}');`,
    `END $$;`,
  ].join("\n");
}

/** The oldest Postgres this runs on. */
const OLDEST_POSTGRES = 16;

/**
 * Why a server of this version (`server_version_num`) will not do, if it
 * will not. Before 16 a user who may create roles can grant itself any role
 * of the cluster, another database's app role included, and "may switch to
 * a role" cannot be granted apart from "is a member of it".
 */
export function versionProblem(num: number): string | null {
  if (num >= OLDEST_POSTGRES * 10000) return null;
  const version = num >= 100000 ? `${Math.floor(num / 10000)}.${num % 10000}` : String(num);
  return `Sessionly needs Postgres ${OLDEST_POSTGRES} or later; this server is ${version}.`;
}

/** What `toApp` granted, by the statement it made: what a start checks is still in place. */
const GRANTS = new Map<string, Grant>();
interface Grant {
  privileges: string[];
  /** Tables, or one schema. */
  on: string[];
  schema: boolean;
}

/** A name as SQL may spell it, whatever is in it. */
const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** A transaction all of whose statements see what the first one saw. */
const SNAPSHOT = " ISOLATION LEVEL REPEATABLE READ";

/** What turns a transaction into one organisation's view. `SET LOCAL` ends with it. */
async function enter(tx: Queryable, role: string, orgId: string): Promise<OrgDb> {
  await tx.query(`SET LOCAL ROLE ${quoted(role)}`);
  await tx.query(`SELECT set_config('sessionly.org_id', $1, true)`, [orgId]);
  return { orgId, query: tx.query };
}

/**
 * A setting that is a count: a whole number above 0 in plain digits, no
 * larger than the database's integers go. Undefined if it is not set, or set
 * to anything else: "0.5", "1e3" and "0x10" are not taken for a number that
 * whoever wrote them may not have meant.
 */
export function count(value: string | undefined): number | undefined {
  const text = value?.trim() ?? "";
  const n = /^[0-9]{1,10}$/.test(text) ? Number(text) : 0;
  return n > 0 && n <= 2_147_483_647 ? n : undefined;
}

/** The settings of the connections to Postgres, each a count. */
export const DB_COUNTS = ["SESSIONLY_DB_POOL", "SESSIONLY_DB_QUERY_SECONDS"] as const;

/**
 * The most a setting that is a length of time may be: a day, in seconds. A
 * very large number, written to mean "no limit", is not one: past 24 days a
 * timer here goes off at once, and a little further the database refuses the
 * number. Either way every request would fail.
 */
const DAY_SECONDS = 86_400;
const AT_MOST: Record<string, number> = { SESSIONLY_DB_QUERY_SECONDS: DAY_SECONDS };

/** A setting that is a count, no larger than it may be. */
export function capped(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const n = count(env[name]);
  return n === undefined ? undefined : Math.min(n, AT_MOST[name] ?? n);
}

/**
 * What to say of each of `names` that will not be used as it is set: one
 * that `count` does not take, and one above what it may be.
 */
export function misset(env: NodeJS.ProcessEnv, names: readonly string[]): string[] {
  return names.flatMap((name) => {
    if (!env[name]?.trim()) return [];
    const n = count(env[name]);
    if (n === undefined) {
      return [`${name} is "${env[name]}", which is not a whole number above 0: it is left out, and the default applies.`];
    }
    const most = AT_MOST[name];
    return most !== undefined && n > most ? [`${name} is ${n}, and may be ${most} at most (a day): ${most} is used.`] : [];
  });
}

/**
 * How long a request waits for a connection: for the server to answer a new
 * one, or for one of the pool's to come free. Without a limit, a host that
 * never answers hangs the start, and a pool with every connection taken
 * holds its requests for good.
 */
const CONNECT_MS = 10_000;

/**
 * How long a statement may take, in seconds, unless SESSIONLY_DB_QUERY_SECONDS
 * says otherwise. A database that fails over can leave its old connections
 * open and silent: nothing sent on one is answered or refused. Without a
 * limit every request that gets such a connection waits for good, and holds
 * the connection while it does.
 */
const QUERY_SECONDS = 30;

/**
 * How long a connection may sit silent before the system asks the other end
 * whether it is still there, which is how one that nobody is using is found
 * to be gone.
 */
const KEEP_ALIVE_MS = 10_000;

/** A statement with this side's limit on how long its answer may take, which pg's types leave out. */
const within = (text: string, values: unknown[] | undefined, ms: number | undefined) =>
  ({ text, values, query_timeout: ms }) as pg.QueryConfig;

/** Where a Postgres address points, without the user or the password. */
function hostOf(url: string): string {
  try {
    const { hostname, port } = new URL(url);
    return `${hostname || "localhost"}:${port || 5432}`;
  } catch {
    return "its address";
  }
}

/**
 * `postgres://…` connects to a Postgres server. `memory://` is an in-memory
 * database for tests. Anything else is a folder for an embedded database.
 */
export async function openDb(
  url: string,
  options: {
    /** Stop short of the newest migrations: how a test gets a database as an older server left it. */
    migrations?: number;
    /** Connections kept at most (Postgres only). Default: SESSIONLY_DB_POOL, or 10. */
    pool?: number;
    /** How long to wait for a connection, in milliseconds (Postgres only). Default: ten seconds. */
    connectMs?: number;
    /** How long a statement may take, in milliseconds (Postgres only). Default: SESSIONLY_DB_QUERY_SECONDS, or 30 seconds. */
    queryMs?: number;
  } = {},
): Promise<Db> {
  let db: Db;
  // Known once the migrations have run.
  let appRole = "";
  // An error of opening the database, said so that it can be acted on.
  let named = (err: unknown) => err;
  if (/^postgres(ql)?:\/\//.test(url)) {
    const max = options.pool ?? count(process.env.SESSIONLY_DB_POOL) ?? 10;
    const connectMs = options.connectMs ?? CONNECT_MS;
    const queryMs = Math.min(
      options.queryMs ?? (capped(process.env, "SESSIONLY_DB_QUERY_SECONDS") ?? QUERY_SECONDS) * 1000,
      DAY_SECONDS * 1000,
    );
    // The database is told the limit and ends a statement that passes it,
    // which leaves the connection usable. This side waits a little longer
    // than that before it gives up itself: by then the database is not
    // answering at all, and the connection is thrown away.
    const giveUpMs = Math.ceil(queryMs * 1.2);
    const pool = new pg.Pool({
      connectionString: url,
      max,
      connectionTimeoutMillis: connectMs,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEP_ALIVE_MS,
      // The limit for a statement on its own, outside a transaction: the
      // database then ends it too, and does not go on with it after this
      // side has given up. Set on each connection before anyone is handed
      // it. Through a pooler that hands out a connection per transaction it
      // may land on another connection, where it is the same limit anyway.
      // If the database will not have it set, this side's limit still holds.
      onConnect: async (client: pg.ClientBase): Promise<void> => {
        try {
          await client.query(within(`SET statement_timeout = ${queryMs}`, undefined, giveUpMs));
        } catch (err) {
          if (!(err instanceof pg.DatabaseError)) throw err;
        }
      },
    });
    // A connection the database closes (a failover, a restart, an admin)
    // says so with an event, and an event nobody hears ends the process.
    // The pool hears it only while the connection sits unused, and a
    // connection passes between a request and the pool at moments when
    // neither a request nor the pool is listening yet. So each connection
    // gets a listener of its own for as long as it lives.
    const said = new WeakSet<object>();
    // A connection closing says so more than once: said here once.
    const lost = (client: object, err: Error) => {
      if (said.has(client)) return;
      said.add(client);
      console.error(`A database connection was lost: ${err.message}`);
    };
    pool.on("connect", (client) => client.on("error", (err) => lost(client, err)));
    // What the pool says of a connection it dropped while unused, which
    // must be heard as well.
    pool.on("error", (err, client) => lost(client, err));
    const transaction: Db["transaction"] = async (fn, { patient = false, snapshot = false } = {}) => {
      const client = await pool.connect();
      // Set if the connection may still be inside the transaction: it is
      // then thrown away, not handed to the next request with a role and an
      // organisation still set on it.
      let unsure: Error | undefined;
      // A connection lost while a request has it is one of those: whatever
      // statement comes next fails for that request, and no other.
      const mine = (err: Error) => {
        unsure ??= err;
      };
      client.on("error", mine);
      const run = async (text: string, params?: unknown[]) => {
        try {
          return await client.query(within(text, params, patient ? undefined : giveUpMs));
        } catch (err) {
          // The database saying no (a row that breaks a rule, a statement
          // that took too long) leaves the connection as it was. Anything
          // else is the connection itself: no answer in time, or gone.
          if (!(err instanceof pg.DatabaseError)) mine(err as Error);
          throw err;
        }
      };
      try {
        // The limits end with the transaction, so they hold through a
        // pooler that hands out a connection per transaction, and cost no
        // exchange of their own. The second is for a transaction whose
        // server went away in the middle of it: the rows it had locked are
        // let go, and not kept until the system notices.
        const limit = patient ? 0 : queryMs;
        await run(
          `BEGIN${snapshot ? SNAPSHOT : ""}; SET LOCAL statement_timeout = ${limit}; SET LOCAL idle_in_transaction_session_timeout = ${limit}`,
        );
        const out = await fn({ query: async (text, params) => (await run(text, params)).rows });
        try {
          await run("COMMIT");
        } catch (err) {
          unsure = err as Error;
          throw err;
        }
        return out;
      } catch (err) {
        if (!unsure) {
          await run("ROLLBACK").catch((failed: Error) => {
            unsure = failed;
          });
        }
        throw err;
      } finally {
        client.removeListener("error", mine);
        client.release(unsure);
      }
    };
    db = {
      // One statement on its own has the connection's limit (see above) and
      // this side's. The pool throws away a connection whose statement
      // failed, whatever the reason.
      query: async (text, params) => (await pool.query(within(text, params, giveUpMs))).rows,
      transaction,
      asOrg: (orgId, fn, options) => transaction(async (tx) => fn(await enter(tx, appRole, orgId)), options),
      close: () => pool.end(),
    };
    // A host that takes the connection and says nothing is named, with how
    // long it was given: "timeout" alone says neither.
    named = (err) =>
      err instanceof Error && /timeout.*connect|connect.*timeout/i.test(err.message)
        ? new Error(`The database at ${hostOf(url)} did not answer within ${connectMs / 1000} seconds (${err.message}).`)
        : err;
  } else {
    let lite: PGlite;
    if (url === "memory://") {
      lite = new PGlite();
    } else {
      const dir = url.replace(/^file:/, "");
      mkdirSync(dir, { recursive: true });
      lite = new PGlite(dir);
    }
    const transaction: Db["transaction"] = (fn, { snapshot = false } = {}) =>
      lite.transaction(async (tx) => {
        if (snapshot) await tx.query(`SET TRANSACTION${SNAPSHOT}`);
        return fn({ query: async (text, params) => (await tx.query(text, params as unknown[])).rows as never[] });
      }) as Promise<never>;
    db = {
      query: async (text, params) => (await lite.query(text, params as unknown[])).rows as never[],
      transaction,
      asOrg: (orgId, fn, options) => transaction(async (tx) => fn(await enter(tx, appRole, orgId)), options),
      close: () => lite.close(),
    };
  }
  try {
    const [version] = await db.query<{ num: string }>(`SELECT current_setting('server_version_num') AS num`);
    const problem = versionProblem(Number(version?.num));
    if (problem) throw new Error(problem);
    await runMigrations(db, "migrations", MIGRATIONS.slice(0, options.migrations));
    appRole = (await db.query<{ role: string }>(`SELECT ${APP_ROLE} AS role`))[0]?.role ?? "";
  } catch (err) {
    await db.close().catch(() => {});
    throw named(err);
  }
  return db;
}

/**
 * The sessions whose payload has outcome counts other than those kept
 * (`keepOutcomesFromPayloads`), as their index (`sessions_outcomes_to_keep`)
 * is built: the payload of a session stored here has those kept, by age,
 * and nothing else, and none when none are. A server from before them keeps
 * an upload's in the payload alone. Never changed once shipped: the job
 * finds them by the index only while its condition is the index's.
 */
const OUTCOMES_TO_KEEP = `coalesce(payload->'outcomes', '[]'::jsonb) <> ('[]'::jsonb
     || CASE WHEN outcomes ? '1d' THEN (outcomes->'1d') || '{"checkpoint":"1d"}'::jsonb ELSE '[]'::jsonb END
     || CASE WHEN outcomes ? '7d' THEN (outcomes->'7d') || '{"checkpoint":"7d"}'::jsonb ELSE '[]'::jsonb END
     || CASE WHEN outcomes ? '30d' THEN (outcomes->'30d') || '{"checkpoint":"30d"}'::jsonb ELSE '[]'::jsonb END)`;

/**
 * What is kept as a session's agent version (`sessions.agent_version`), as
 * SQL of its `payload`: the upload's `session.agent_version` with no blanks,
 * tabs or line ends around it, and at most 64 characters, cut and then
 * trimmed again so that it never ends in one: an upload is checked to send
 * text or nothing as a version, not how long it is or what is in it. ''
 * where it is not text, which only a payload stored otherwise than as an
 * upload can hold. The payload is opened
 * once: `OFFSET 0` keeps the database from writing the reading of it out
 * in each place its result is used. A migration made the database's own function of this: one that
 * changes it has to make that function again, and read the sessions
 * already here again.
 */
function agentVersionOf(payload: string): string {
  return `(SELECT CASE WHEN jsonb_typeof(sent.version) = 'string'
                       THEN ${asKeptVersion("sent.version #>> '{}'")} ELSE '' END
           FROM (SELECT ${payload} #> '{session,agent_version}' AS version OFFSET 0) AS sent)`;
}

// Each entry runs once, in order. Add to the end; never edit an entry that
// has shipped.
const MIGRATIONS: string[] = [
  `CREATE TABLE tokens (
     id           text PRIMARY KEY,
     token_hash   text NOT NULL UNIQUE,
     email        text NOT NULL,
     name         text,
     role         text NOT NULL CHECK (role IN ('admin', 'member')),
     created_at   timestamptz NOT NULL DEFAULT now(),
     last_used_at timestamptz,
     revoked_at   timestamptz
   )`,
  `CREATE TABLE sessions (
     machine_id          text NOT NULL,
     source              text NOT NULL,
     session_id          text NOT NULL,
     -- who uploaded it: the owner of the token, not what the record claims
     owner_email         text NOT NULL,
     user_email          text,
     user_name           text,
     repo                text,
     branch              text,
     title               text,
     started_at          timestamptz,
     ended_at            timestamptz,
     duration_ms         double precision,
     active_ms           double precision NOT NULL DEFAULT 0,
     cost_usd            double precision,
     cost_source         text,
     unpriced_requests   double precision NOT NULL DEFAULT 0,
     primary_model       text,
     models              jsonb NOT NULL DEFAULT '[]',
     input_tokens        double precision NOT NULL DEFAULT 0,
     output_tokens       double precision NOT NULL DEFAULT 0,
     prompts             integer NOT NULL DEFAULT 0,
     tool_calls          integer NOT NULL DEFAULT 0,
     tool_failures       integer NOT NULL DEFAULT 0,
     subagents           integer NOT NULL DEFAULT 0,
     files_changed       integer NOT NULL DEFAULT 0,
     lines_added         double precision NOT NULL DEFAULT 0,
     lines_removed       double precision NOT NULL DEFAULT 0,
     content             text NOT NULL,
     captured_by         text,
     captured_from_start boolean NOT NULL DEFAULT true,
     collector_version   text,
     rw_files_measured   integer,
     rw_files_rewritten  integer,
     rw_lines_added      double precision,
     rw_lines_surviving  double precision,
     rw_measured_at      timestamptz,
     payload             jsonb NOT NULL,
     first_received_at   timestamptz NOT NULL DEFAULT now(),
     updated_at          timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (machine_id, source, session_id)
   )`,
  `CREATE INDEX sessions_started ON sessions (started_at DESC)`,
  `CREATE INDEX sessions_owner ON sessions (owner_email)`,
  // A third kind of token, for the GitHub Action.
  `ALTER TABLE tokens DROP CONSTRAINT tokens_role_check`,
  `ALTER TABLE tokens ADD CONSTRAINT tokens_role_check CHECK (role IN ('admin', 'member', 'ci'))`,
  `CREATE TABLE pull_requests (
     repo                text NOT NULL,
     number              integer NOT NULL,
     head_repo           text,
     title               text,
     url                 text,
     author              text NOT NULL,
     state               text NOT NULL,
     draft               boolean NOT NULL DEFAULT false,
     head_ref            text,
     base_ref            text,
     created_at          timestamptz,
     merged_at           timestamptz,
     closed_at           timestamptz,
     first_event         text NOT NULL,
     last_event          text NOT NULL,
     commits             integer NOT NULL DEFAULT 0,
     reviews             integer NOT NULL DEFAULT 0,
     changes_requested   integer NOT NULL DEFAULT 0,
     review_comments     integer NOT NULL DEFAULT 0,
     bot_review_comments integer NOT NULL DEFAULT 0,
     review_rounds       integer NOT NULL DEFAULT 0,
     files_without_diff  integer NOT NULL DEFAULT 0,
     -- added lines per file, as hashes: when first reported, and now
     first_files         jsonb NOT NULL,
     last_files          jsonb NOT NULL,
     attribution         jsonb NOT NULL,
     first_seen_at       timestamptz NOT NULL DEFAULT now(),
     updated_at          timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (repo, number)
   )`,
  `CREATE INDEX sessions_repo ON sessions (repo)`,
  // Sessions that ran in the cloud, and a kind of token for where they run.
  `ALTER TABLE sessions ADD COLUMN runtime text`,
  `ALTER TABLE sessions ADD COLUMN runtime_id text`,
  `ALTER TABLE tokens DROP CONSTRAINT tokens_role_check`,
  `ALTER TABLE tokens ADD CONSTRAINT tokens_role_check CHECK (role IN ('admin', 'member', 'ci', 'env'))`,
  // Organisations. Every row belongs to one, and every key starts with it.
  // A self-hosted install has the one made here.
  `CREATE TABLE orgs (
     id         text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
     name       text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     -- set when its owner asks for it to be deleted; the rows go later
     deleted_at timestamptz
   )`,
  `INSERT INTO orgs (id, name) VALUES ('default', 'Default')`,
  `ALTER TABLE tokens ADD COLUMN org_id text NOT NULL DEFAULT 'default' REFERENCES orgs ON DELETE CASCADE`,
  `ALTER TABLE sessions ADD COLUMN org_id text NOT NULL DEFAULT 'default' REFERENCES orgs ON DELETE CASCADE`,
  `ALTER TABLE pull_requests ADD COLUMN org_id text NOT NULL DEFAULT 'default' REFERENCES orgs ON DELETE CASCADE`,
  `ALTER TABLE tokens ALTER COLUMN org_id DROP DEFAULT`,
  `ALTER TABLE sessions ALTER COLUMN org_id DROP DEFAULT`,
  `ALTER TABLE pull_requests ALTER COLUMN org_id DROP DEFAULT`,
  `ALTER TABLE sessions DROP CONSTRAINT sessions_pkey`,
  `ALTER TABLE sessions ADD PRIMARY KEY (org_id, machine_id, source, session_id)`,
  `ALTER TABLE pull_requests DROP CONSTRAINT pull_requests_pkey`,
  `ALTER TABLE pull_requests ADD PRIMARY KEY (org_id, repo, number)`,
  `DROP INDEX sessions_started`,
  `CREATE INDEX sessions_started ON sessions (org_id, started_at DESC)`,
  `DROP INDEX sessions_owner`,
  `CREATE INDEX sessions_owner ON sessions (org_id, owner_email)`,
  `DROP INDEX sessions_repo`,
  `CREATE INDEX sessions_repo ON sessions (org_id, repo)`,
  `CREATE INDEX tokens_org ON tokens (org_id)`,
  // A token from signing in by email lasts a week.
  `ALTER TABLE tokens ADD COLUMN expires_at timestamptz`,
  // Row-level security. Requests run as the database's app role, which sees
  // and writes only the rows of the organisation set for its transaction;
  // with none set, no rows at all. The owner of the tables (who runs these
  // migrations) is not subject to the policies.
  ROLE_STEP,
  toApp(`USAGE ON SCHEMA public`),
  toApp(`SELECT, INSERT, UPDATE, DELETE ON tokens, sessions, pull_requests`),
  toApp(`SELECT ON orgs`),
  ...["tokens", "sessions", "pull_requests"].flatMap((table) => rowLevelSecurity(table)),
  ...rowLevelSecurity("orgs", "id"),
  // People. A person is a user of an organisation; one address can be a user
  // of several. Tokens made by signing in, or for a person's machines, are
  // tied to the user, so removing someone stops them.
  `CREATE TABLE users (
     id         text PRIMARY KEY,
     org_id     text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     email      text NOT NULL,
     role       text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
     created_at timestamptz NOT NULL DEFAULT now(),
     removed_at timestamptz
   )`,
  `CREATE UNIQUE INDEX users_org_email ON users (org_id, email)`,
  // signing in looks an address up across organisations
  `CREATE INDEX users_email ON users (email)`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON users`),
  ...rowLevelSecurity("users"),
  `ALTER TABLE tokens ADD COLUMN user_id text REFERENCES users ON DELETE CASCADE`,
  `ALTER TABLE tokens ADD COLUMN sign_in text CHECK (sign_in IN ('email'))`,
  // Links sent by email: to sign in, or to finish signing up. Only a hash is
  // kept, and a link works once. No organisation and no row-level security:
  // these are read before anyone is known, by the owner alone. A request may
  // add one (an invitation) and nothing more.
  `CREATE TABLE login_codes (
     code_hash  text PRIMARY KEY,
     purpose    text NOT NULL CHECK (purpose IN ('sign_in', 'signup')),
     user_id    text REFERENCES users ON DELETE CASCADE,
     -- for signing up, before there is a user or an organisation
     email      text,
     org_name   text,
     expires_at timestamptz NOT NULL
   )`,
  toApp(`INSERT ON login_codes`),
  // How often something was asked for lately, to say no to too much of it.
  `CREATE TABLE rate_counters (
     key          text NOT NULL,
     window_start timestamptz NOT NULL,
     n            integer NOT NULL,
     PRIMARY KEY (key, window_start)
   )`,
  // Who added a person, and when they first used a link of this
  // organisation's. Until they have, its name is not put in a message to them.
  `ALTER TABLE users ADD COLUMN invited_by text`,
  `ALTER TABLE users ADD COLUMN confirmed_at timestamptz`,
  // A link someone was sent on being added, apart from one they asked for.
  `ALTER TABLE login_codes DROP CONSTRAINT login_codes_purpose_check`,
  `ALTER TABLE login_codes ADD CONSTRAINT login_codes_purpose_check CHECK (purpose IN ('sign_in', 'signup', 'invite'))`,
  `CREATE INDEX login_codes_user ON login_codes (user_id)`,
  // How a person was added: by someone who had signed in, whose address is
  // then known to be theirs, or with a token, whose address is whatever its
  // maker typed. Only the first is shown to the person as who added them.
  `ALTER TABLE users ADD COLUMN invited_via text CHECK (invited_via IN ('sign_in', 'token'))`,
  // People from before sign-ins were noted have signed in if a session of
  // theirs was ever made, or if they are the owner, who signed up by a link.
  `UPDATE users u
   SET confirmed_at = coalesce(
     (SELECT min(t.created_at) FROM tokens t WHERE t.user_id = u.id AND t.sign_in = 'email'),
     CASE WHEN u.role = 'owner' THEN u.created_at END)
   WHERE u.confirmed_at IS NULL`,
  // Signing in is with Google or GitHub now, and no link is sent to anyone.
  // What a provider says of someone who has just come back from it (the
  // addresses it vouches for, the main one first) is kept for the few
  // minutes they take to choose an organisation or name a new one. Like the
  // links before it, it is read by the owner alone; a request can do
  // nothing with it.
  `DROP TABLE login_codes`,
  `CREATE TABLE sign_in_codes (
     code_hash  text PRIMARY KEY,
     provider   text NOT NULL CHECK (provider IN ('google', 'github')),
     emails     text[] NOT NULL CHECK (cardinality(emails) > 0),
     expires_at timestamptz NOT NULL
   )`,
  // A session says which of them it was made with. Sessions from links
  // ('email') stay as they are until they run out.
  `ALTER TABLE tokens DROP CONSTRAINT tokens_sign_in_check`,
  `ALTER TABLE tokens ADD CONSTRAINT tokens_sign_in_check CHECK (sign_in IN ('email', 'google', 'github'))`,
  // Which account a provider said someone is, by the provider's own number
  // for it, beside the addresses. A sign-in that was waiting for its
  // organisation to be chosen when this is added is started again.
  `DELETE FROM sign_in_codes`,
  `ALTER TABLE sign_in_codes ADD COLUMN account text NOT NULL`,
  // The account a person first signed in to an organisation with. From then
  // on only that account gets in as them: a provider goes on vouching for
  // an address after its mailbox has passed to someone else.
  `ALTER TABLE users ADD COLUMN sign_in_provider text CHECK (sign_in_provider IN ('google', 'github'))`,
  `ALTER TABLE users ADD COLUMN sign_in_account text`,
  `ALTER TABLE users ADD CONSTRAINT users_sign_in_account_check CHECK ((sign_in_provider IS NULL) = (sign_in_account IS NULL))`,
  // how many organisations an account owns is counted when it makes another
  `CREATE INDEX users_sign_in_account ON users (sign_in_provider, sign_in_account) WHERE sign_in_account IS NOT NULL`,
  // A sign-in that has come back from its provider, so that the same one
  // does not come back twice. Like the codes, no request reaches it.
  `CREATE TABLE sign_in_states (
     state_hash text PRIMARY KEY,
     expires_at timestamptz NOT NULL
   )`,
  // When a person was last added, or let in anew: what the list of places
  // someone was added to is ordered by. `created_at` stays when they first were.
  `ALTER TABLE users ADD COLUMN invited_at timestamptz`,
  // Having signed in means with an account that is kept. People who signed
  // in before one was kept have none, and would be whoever came first under
  // their address, taken straight in. They are as people who were added and
  // have not signed in: asked, and shown that they have not been here
  // before, and the account they then come with is theirs. (Nothing but
  // trial databases has such people: no release kept sign-ins without it.)
  `UPDATE users SET confirmed_at = NULL WHERE confirmed_at IS NOT NULL AND sign_in_account IS NULL`,
  `ALTER TABLE users ADD CONSTRAINT users_confirmed_with_account CHECK (confirmed_at IS NULL OR sign_in_account IS NOT NULL)`,
  // A pull request's page: per file, the lines an agent wrote, and which
  // sessions wrote them; and its reviews and comments, as who, when, where
  // and a link to GitHub, never their text. Null on a pull request last
  // reported before these were kept.
  `ALTER TABLE pull_requests ADD COLUMN detail jsonb`,
  `ALTER TABLE pull_requests ADD COLUMN feedback jsonb`,
  // How many reviews and comments there are, when that is more than are kept.
  `ALTER TABLE pull_requests ADD COLUMN feedback_total integer`,
  // A person can stop a repository. Sessions of theirs already submitted from
  // it are deleted, and a later upload of it is not stored. The name is the
  // one a session is filed under (its remote, or its path). A path also
  // covers directories inside it; a remote is only itself.
  `CREATE TABLE repo_exclusions (
     org_id      text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     owner_email text NOT NULL,
     repo        text NOT NULL,
     created_at  timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (org_id, owner_email, repo)
   )`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON repo_exclusions`),
  ...rowLevelSecurity("repo_exclusions"),
  // How many times a person allowed a repository again. What stopping it
  // deleted can be sent again from then on, and a machine cannot know that
  // by itself: it compares this number with the one it saw last.
  `CREATE TABLE repos_allowed_again (
     org_id      text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     owner_email text NOT NULL,
     times       integer NOT NULL,
     PRIMARY KEY (org_id, owner_email)
   )`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON repos_allowed_again`),
  ...rowLevelSecurity("repos_allowed_again"),
  // Where a session ran, beside the name it is filed under: a stopped folder
  // also covers a clone inside it that is filed under its remote.
  `ALTER TABLE sessions ADD COLUMN repo_root text`,
  `ALTER TABLE sessions ADD COLUMN cwd text`,
  `UPDATE sessions SET repo_root = payload #>> '{session,repo,root}', cwd = payload #>> '{session,cwd}'`,
  // What a pull request's lines are matched by, beside what was kept
  // already: whose sessions count, and the other names of its repository.
  // With them its lines can be matched again without a new report, when
  // sessions arrive after the last one. Whose sessions count is kept as a
  // hash of each address its commits were made with, never the address: it
  // only has to be told which of the people with sessions here they are.
  // Null on a pull request last reported before they were kept: that one
  // waits for its next report.
  `ALTER TABLE pull_requests ADD COLUMN committers jsonb`,
  `ALTER TABLE pull_requests ADD COLUMN aliases jsonb`,
  // When its lines were last matched: by a report, or again since.
  `ALTER TABLE pull_requests ADD COLUMN matched_at timestamptz DEFAULT now()`,
  `UPDATE pull_requests SET matched_at = updated_at`,
  // Which version of the Action last reported a pull request. Null when the
  // report named none, which an Action from before it said does.
  `ALTER TABLE pull_requests ADD COLUMN reporter_version text`,
  // Who sent the report. The version above is kept only when this is
  // `sessionly-action` and the version can be read. A name whose version
  // cannot is kept, and is not read as an older Action. Null, with no
  // version, is an Action from before this was sent: the report named no
  // reporter. A reporter that was present but did not fit is stored as
  // `unknown`, another client, and is not judged. Another client's name
  // is kept so that report is not read as one.
  `ALTER TABLE pull_requests ADD COLUMN reporter_name text`,
  // Rows stored before a report said who sent it. An empty name is not a
  // client: one has to be at least one character, so a later report cannot
  // send this. These rows are not judged. A report that names no one still
  // stores null, and is.
  `UPDATE pull_requests SET reporter_name = '' WHERE reporter_name IS NULL`,
  // How many line hashes a session uploaded: what its lines in a pull
  // request are a share of, for what it cost there. Kept beside the payload
  // so that reading it does not open the payload, and by the database
  // itself whenever a payload is stored, so that a server from before this,
  // still running beside a newer one, keeps it too. Sessions already here
  // are counted after the server has started, some at a time
  // (`countHashedLines`): null until then, and counted from the payload.
  `ALTER TABLE sessions ADD COLUMN hashed_lines integer`,
  `CREATE INDEX sessions_uncounted ON sessions (org_id) WHERE hashed_lines IS NULL`,
  `CREATE FUNCTION sessions_hashed_lines() RETURNS trigger LANGUAGE plpgsql AS $f$
   BEGIN
     NEW.hashed_lines := (
       SELECT coalesce(sum(jsonb_array_length(l->'hashes')), 0)
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.payload->'lines') = 'array' THEN NEW.payload->'lines' ELSE '[]'::jsonb END) AS l
       WHERE jsonb_typeof(l->'hashes') = 'array');
     RETURN NEW;
   END $f$`,
  `CREATE TRIGGER sessions_hashed_lines BEFORE INSERT OR UPDATE OF payload ON sessions
   FOR EACH ROW EXECUTE FUNCTION sessions_hashed_lines()`,
  // The sessions with lines in a pull request, as rows, so that all the pull
  // requests a session has lines in can be found by the session: its cost is
  // split between them. `matched` is which lines, as the hashes by file;
  // `weight` is how many they count as, a line that is in several pull
  // requests being shared out between them. Null and the number of lines
  // for one from before these were kept, until it is matched again, and
  // for a session deleted since: its lines are not kept past it.
  // `opened_lines`, `opened_matched` and `opened_weight` are the same of the
  // lines the pull request was first reported with: a session all of whose
  // lines went in review stays here by them, with no lines. Null from
  // before, likewise.
  `CREATE TABLE pull_sessions (
     org_id     text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     repo       text NOT NULL,
     number     integer NOT NULL,
     machine_id text NOT NULL,
     source     text NOT NULL,
     session_id text NOT NULL,
     lines      integer NOT NULL,
     weight     double precision NOT NULL,
     matched    jsonb,
     opened_lines integer,
     opened_weight double precision,
     opened_matched jsonb,
     PRIMARY KEY (org_id, repo, number, machine_id, source, session_id),
     FOREIGN KEY (org_id, repo, number) REFERENCES pull_requests ON DELETE CASCADE
   )`,
  `CREATE INDEX pull_sessions_session ON pull_sessions (org_id, machine_id, source, session_id)`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON pull_sessions`),
  ...rowLevelSecurity("pull_sessions"),
  `INSERT INTO pull_sessions (org_id, repo, number, machine_id, source, session_id, lines, weight)
   SELECT p.org_id, p.repo, p.number, s.machine_id, s.source, s.session_id, s.lines, s.lines
   FROM pull_requests p,
        jsonb_to_recordset(CASE WHEN jsonb_typeof(p.detail->'sessions') = 'array' THEN p.detail->'sessions' ELSE '[]'::jsonb END)
          AS s(machine_id text, source text, session_id text, lines integer)
   WHERE s.machine_id IS NOT NULL AND s.source IS NOT NULL AND s.session_id IS NOT NULL AND s.lines IS NOT NULL
   ON CONFLICT DO NOTHING`,
  // A short history of a pull request's figures: what they were each time
  // they moved, and which sessions accounted for them. No line hashes. A
  // pull request already stored gets one row from the figures it has now,
  // so the next change has something to be compared with. Taken from
  // `pull_sessions`, which is where those sessions are kept.
  `CREATE TABLE pull_request_reports (
     id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     org_id           text NOT NULL,
     repo             text NOT NULL,
     number           integer NOT NULL,
     at               timestamptz NOT NULL DEFAULT clock_timestamp(),
     event            text NOT NULL,
     commits          integer NOT NULL,
     lines            integer NOT NULL,
     agent_lines      integer NOT NULL,
     sessions         jsonb NOT NULL,
     reporter_version text,
     FOREIGN KEY (org_id, repo, number) REFERENCES pull_requests (org_id, repo, number) ON DELETE CASCADE
   )`,
  `CREATE INDEX pull_request_reports_pr ON pull_request_reports (org_id, repo, number, at DESC, id DESC)`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON pull_request_reports`),
  ...rowLevelSecurity("pull_request_reports"),
  `INSERT INTO pull_request_reports (org_id, repo, number, at, event, commits, lines, agent_lines, sessions, reporter_version)
   SELECT p.org_id, p.repo, p.number, coalesce(p.matched_at, p.updated_at), p.last_event, p.commits,
          coalesce((p.attribution #>> '{now,lines}')::integer, 0),
          coalesce((p.attribution #>> '{now,agent_lines}')::integer, 0),
          coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'machine_id', s.machine_id,
              'source', s.source,
              'session_id', s.session_id,
              'lines', s.lines
            ))
            FROM pull_sessions s
            WHERE s.org_id = p.org_id AND s.repo = p.repo AND s.number = p.number AND s.lines > 0
          ), '[]'::jsonb),
          p.reporter_version
   FROM pull_requests p`,
  // The owner can mark the organisation deleted. The row stays until the
  // purge, which runs as the database's owner and is what removes it.
  // After the migrations that have already shipped: a database on those
  // must still be able to take this one.
  toApp(`UPDATE ON orgs`),
  // A session copied into the organisation one repository is shown in, by
  // `importDemo` (demo.ts): only such a row is replaced or removed by the next
  // import. Any other upload of the session makes it its uploader's again.
  `ALTER TABLE sessions ADD COLUMN copied boolean NOT NULL DEFAULT false`,
  // In that organisation: by which paths not shown a pull request's files,
  // lines and comments were last taken out of (a hash, as `rulesOf` makes it).
  // One kept by others has them taken out again at the next import.
  `ALTER TABLE pull_requests ADD COLUMN shown_rules text`,
  // Anyone who signs in may join the organisation a repository is shown in
  // (demo.ts) as a viewer: they see all of it, as an admin does, and change
  // nothing (app.ts).
  `ALTER TABLE users DROP CONSTRAINT users_role_check`,
  `ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner', 'admin', 'member', 'viewer'))`,
  `ALTER TABLE tokens DROP CONSTRAINT tokens_role_check`,
  `ALTER TABLE tokens ADD CONSTRAINT tokens_role_check CHECK (role IN ('admin', 'member', 'ci', 'env', 'viewer'))`,
  // What a session's rewrite measurement was 1, 7 and 30 days after it ended
  // (an upload's `checkpoints`), by age: {"7d": {added, surviving,
  // measured_at, age_seconds, ended_at}}. Counts and times. Beside the payload, so that
  // a summary does not open it. One kept is not replaced by a later upload.
  `ALTER TABLE sessions ADD COLUMN checkpoints jsonb NOT NULL DEFAULT '{}'`,
  // A server from before this kept an upload's checkpoints in the payload
  // alone, where a machine updated ahead of it sent them: taken from there,
  // by the rule an upload is stored by (`mergeCheckpoints` in sessions.ts).
  // Such a session may never be uploaded again.
  `UPDATE sessions s SET checkpoints = found.kept
   FROM (
     SELECT u.org_id, u.machine_id, u.source, u.session_id, jsonb_object_agg(c->>'checkpoint', c - 'checkpoint') AS kept
     FROM sessions u, jsonb_array_elements(u.payload->'checkpoints') AS c
     WHERE jsonb_typeof(u.payload->'checkpoints') = 'array'
       AND c->>'checkpoint' IN ('1d', '7d', '30d')
       AND c->>'ended_at' IS NOT NULL AND c->>'measured_at' IS NOT NULL
       AND (c->>'ended_at')::timestamptz = (u.payload #>> '{session,ended_at}')::timestamptz
     GROUP BY u.org_id, u.machine_id, u.source, u.session_id
   ) found
   WHERE s.org_id = found.org_id AND s.machine_id = found.machine_id AND s.source = found.source AND s.session_id = found.session_id`,
  // A merged pull request's agent lines counted again on the branch it was
  // merged into, 7 and 30 days after: how many were looked for, how many
  // were there, and how old the merge was. One row for each age, written
  // once. Apart from the reports of a pull request and their history.
  `CREATE TABLE pull_after_merge (
     org_id      text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     repo        text NOT NULL,
     number      integer NOT NULL,
     checkpoint  text NOT NULL CHECK (checkpoint IN ('7d', '30d')),
     agent_lines integer NOT NULL,
     surviving   integer NOT NULL,
     measured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     age_seconds integer NOT NULL,
     PRIMARY KEY (org_id, repo, number, checkpoint),
     FOREIGN KEY (org_id, repo, number) REFERENCES pull_requests (org_id, repo, number) ON DELETE CASCADE
   )`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON pull_after_merge`),
  ...rowLevelSecurity("pull_after_merge"),
  // From when an organisation's pull requests are counted after merging. An
  // age one reached before that was not counted then, and is not made up
  // later. For the organisations already here that is now.
  `ALTER TABLE orgs ADD COLUMN after_merge_since timestamptz NOT NULL DEFAULT now()`,
  // Of what a session's lines a pull request was opened with count as, what
  // those still there, in any of its pull requests, count as (see `weighKept`
  // in pulls.ts). Null from before, until the pull request is matched again.
  `ALTER TABLE pull_sessions ADD COLUMN opened_kept double precision`,
  // And how many of those lines are still in that pull request itself, a line
  // as often as both have it: what a session from before these were kept is
  // taken not to have, of the lines that survived there.
  `ALTER TABLE pull_sessions ADD COLUMN opened_here integer`,
  // What a session contributed to a pull request at any time: the lines it
  // has there now, those the pull request was first reported with, and those
  // it had at a report between that are gone since, as the hashes by file.
  // It only grows (see `contributedAfter` in contributed.ts): what the session is
  // charged there (`charged_usd`, see `charge`) is split by it, so review
  // taking lines out does not make a pull request cheaper.
  // `contributed_lines` is null from before, until the server has charged
  // the sessions it held (run.ts); `contributed` is null for one whose lines
  // were not kept, and past a session that was deleted, with its charge.
  `ALTER TABLE pull_sessions ADD COLUMN contributed jsonb`,
  `ALTER TABLE pull_sessions ADD COLUMN contributed_lines integer`,
  `ALTER TABLE pull_sessions ADD COLUMN charged_usd double precision`,
  // Which of the lines it had in the pull request went from its files since:
  // they stay the session's whatever is matched after (see `contributedAfter`).
  // Null from before, and with `contributed`.
  `ALTER TABLE pull_sessions ADD COLUMN gone jsonb`,
  // And which of those are lines the pull request was first reported with:
  // they are there to match by still, and stay the session's only while the
  // match gives it them. Null from before, and with `gone`.
  `ALTER TABLE pull_sessions ADD COLUMN gone_opened jsonb`,
  // Review runs (`/code-review` and the like). Null for a session from a
  // collector that did not count them: not known, which is not none.
  `ALTER TABLE sessions ADD COLUMN review_runs integer`,
  // The pull request numbers its review runs name, as a list: a pull request
  // finds the sessions that reviewed it without reading every session's record.
  `ALTER TABLE sessions ADD COLUMN review_pulls jsonb`,
  // The runs themselves, beside the session: a list of pull requests reads
  // them for each one without taking every session's whole record out. Null
  // where there is none. And the sessions that have any, by repository, which
  // is how a pull request looks for them.
  `ALTER TABLE sessions ADD COLUMN reviews jsonb`,
  `UPDATE sessions SET reviews = payload->'session'->'reviews' WHERE review_runs > 0`,
  `CREATE INDEX sessions_reviewed ON sessions (org_id, repo) WHERE review_runs > 0`,
  // A server of your own opens its dashboard without signing in: what the
  // dashboard is handed then is a session of its own kind ('open'), which
  // runs out as the others do and is no one's sign-in.
  `ALTER TABLE tokens DROP CONSTRAINT tokens_sign_in_check`,
  `ALTER TABLE tokens ADD CONSTRAINT tokens_sign_in_check CHECK (sign_in IN ('email', 'google', 'github', 'open'))`,
  // Who reviewed a pull request on GitHub, and whose feedback each of its
  // rounds followed (`reviewSplit` in reviews.ts): worked out when a report
  // is stored, so that a list does not read every pull request's reviews and
  // comments. `round_authors` is what the Action says of each round, null
  // from one that did not; the rest is derived from what was already kept,
  // and holds no path and no text. `review_split_rule` and `review_split_at`
  // say by which rule and from which report it was worked out: the server
  // goes through those it has that are from before either (`unsplitPulls`).
  // `round_authors_at` is the report `round_authors` came with: a server
  // from before this, storing a later report beside this one, leaves the
  // rounds of the report before, which are then not that report's.
  `ALTER TABLE pull_requests
     ADD COLUMN round_authors jsonb,
     ADD COLUMN round_authors_at timestamptz,
     ADD COLUMN review_split jsonb,
     ADD COLUMN review_split_rule integer,
     ADD COLUMN review_split_at timestamptz`,
  // What later commits did to a session's lines 1, 7 and 30 days after it
  // ended (an upload's `outcomes`, read from the repository's history on the
  // machine), by age: {"7d": {lines_tracked, fix_commits, ...}}. Counts and
  // times. Beside the payload, like `checkpoints`, and kept by the same rule.
  `ALTER TABLE sessions ADD COLUMN outcomes jsonb NOT NULL DEFAULT '{}'`,
  // The sessions whose outcome counts a server from before them stored in
  // the payload (`keepOutcomesFromPayloads`): one that ran beside this one,
  // or was gone back to, before or after this one kept some. Found without
  // reading every payload, and none once they are all kept.
  `CREATE INDEX sessions_outcomes_to_keep ON sessions (org_id, machine_id, source, session_id) WHERE ${OUTCOMES_TO_KEEP}`,
  // Which commits a pull request is at: its head as last reported, and once
  // merged the commit it was merged as. Null from an Action before 0.5.0.
  // Of its lines as last reported, those 3 or more sessions wrote in their
  // file (`common_lines`, {path: [hashes]}): a later commit that removes
  // only these does not count. Worked out each time it is matched; null for
  // one matched before this, until its later commits are first stored
  // (`keepCommonLines`).
  // And what later commits on its base branch did to its lines (outcomes.ts):
  // how far that branch has been read for it, and which of its lines it
  // still has there as of then, by file (`outcomes_held`: the pull request's
  // own line hashes, which `last_files` holds already, and where commits
  // moved them). Null while it was never read. The commits the branch was
  // read up to for it (`outcomes_tips`, at most 20 SHAs): every later commit
  // reachable from one of them was sent, whatever its date; null while not
  // known. And when the Action said that branch is gone (`outcomes_gone_at`):
  // its later commits cannot be read, so it is not asked for again, and
  // counts nowhere. And when a run last said it could not read it
  // (`outcomes_unread_at`): one not read since goes behind those read
  // longer ago, so a branch no run can read holds back none.
  `ALTER TABLE pull_requests
     ADD COLUMN head_sha text,
     ADD COLUMN merge_commit_sha text,
     ADD COLUMN common_lines jsonb,
     ADD COLUMN outcomes_scanned_until timestamptz,
     ADD COLUMN outcomes_held jsonb,
     ADD COLUMN outcomes_tips jsonb,
     ADD COLUMN outcomes_gone_at timestamptz,
     ADD COLUMN outcomes_unread_at timestamptz`,
  // From when an organisation's merged pull requests have their later
  // commits read: 30 days before it began to, the longest age, so the first
  // run has some to show. Those are history, so the Action can be asked to
  // read earlier ones too (its `outcomes-since` input).
  `ALTER TABLE orgs ADD COLUMN outcomes_since timestamptz NOT NULL DEFAULT now() - interval '30 days'`,
  // Later commits on a merged pull request's base branch that removed or
  // changed its lines: what kind each is, and which of the pull request's
  // own lines it removed (`removed`, {path: [hashes]}, no other hash). Who
  // they count against is worked out as they are read, from the sessions'
  // lines as matched then. Written once, but for `relands`: the later
  // commit that reverted a revert. Those of a pull request read again from
  // the merge (a session matched later with lines in a new file) go.
  `CREATE TABLE pull_outcome_commits (
     org_id        text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     repo          text NOT NULL,
     number        integer NOT NULL,
     sha           text NOT NULL,
     kind          text NOT NULL CHECK (kind IN ('revert', 'fix', 'rework')),
     signals       jsonb NOT NULL,
     landed_at     timestamptz NOT NULL,
     url           text,
     by_pull       integer,
     removed       jsonb NOT NULL,
     removed_total double precision,
     relands       text,
     relanded_at   timestamptz,
     stored_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
     PRIMARY KEY (org_id, repo, number, sha),
     FOREIGN KEY (org_id, repo, number) REFERENCES pull_requests (org_id, repo, number) ON DELETE CASCADE
   )`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON pull_outcome_commits`),
  ...rowLevelSecurity("pull_outcome_commits"),
  // How far each base branch has been read, and the commit it was at.
  `CREATE TABLE repo_outcome_scans (
     org_id        text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     repo          text NOT NULL,
     branch        text NOT NULL,
     scanned_until timestamptz NOT NULL,
     tip           text,
     updated_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
     PRIMARY KEY (org_id, repo, branch)
   )`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON repo_outcome_scans`),
  ...rowLevelSecurity("repo_outcome_scans"),
  // Each head commit a pull request was reported at (ci.ts): when a report
  // first named it, what CI said of it (`ci_state`, pending until a run
  // says, and none after 7 days of nobody saying; the counts and when they
  // were read), and which of the pull request's line hashes were new at it
  // against the head reported before (`hashes`, {path: [hashes]}, the pull
  // request's own lines, which `last_files` holds already): a session's
  // lines arrived with the first head that has one of them, and whether CI
  // was red there is worked out as it is read, from the sessions' lines as
  // matched then. The names of the checks that failed (`failed_checks`)
  // only where the Action was asked to send them. At most 100 heads a pull
  // request, the oldest dropped.
  `CREATE TABLE pull_heads (
     org_id            text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     repo              text NOT NULL,
     number            integer NOT NULL,
     sha               text NOT NULL,
     first_reported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     ci_state          text NOT NULL DEFAULT 'pending' CHECK (ci_state IN ('pending', 'success', 'failure', 'none')),
     ci_failed         integer,
     ci_total          integer,
     ci_cancelled      integer,
     ci_checked_at     timestamptz,
     failed_checks     jsonb,
     hashes            jsonb NOT NULL,
     PRIMARY KEY (org_id, repo, number, sha),
     FOREIGN KEY (org_id, repo, number) REFERENCES pull_requests (org_id, repo, number) ON DELETE CASCADE
   )`,
  `CREATE INDEX pull_heads_pending ON pull_heads (org_id, repo) WHERE ci_state = 'pending'`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON pull_heads`),
  ...rowLevelSecurity("pull_heads"),
  // What CI said of the commit a pull request was merged as: {state, failed,
  // total, cancelled, checked_at, failed_checks?}, the same as a head's.
  // Null while no run said. And when a report first named the commit it was
  // merged as (`merge_known_at`): the 7 days it is asked for count from
  // then, as a head's from when it was first reported, so one reported long
  // after merging (a backfill) is read too. Null before 0.5.0 reports it.
  `ALTER TABLE pull_requests ADD COLUMN merge_ci jsonb, ADD COLUMN merge_known_at timestamptz`,
  // Later commits by when they were stored, as what came since is looked for (an edition's alerts).
  `CREATE INDEX pull_outcome_commits_stored ON pull_outcome_commits (org_id, stored_at)`,
  // And pull requests by when they were matched again, for the same.
  `CREATE INDEX pull_requests_matched ON pull_requests (org_id, matched_at)`,
  // Which way of charging a session (`CHARGED_AS` in pulls.ts) its `charged_usd`
  // was worked out by, and what it came to then (`charged_as_usd`): a server
  // from before, beside this one while it is replaced or gone back to, charges
  // it again its own way and leaves these as they were, and the two then
  // differ. Null from before the way was said. Any of these is charged again
  // (run.ts).
  `ALTER TABLE pull_sessions ADD COLUMN charged_as integer, ADD COLUMN charged_as_usd double precision`,
  // Of a session that names no branch the second way charges as the first
  // did: it is not gone through again for that.
  `UPDATE pull_sessions p SET charged_as = 2, charged_as_usd = p.charged_usd
   WHERE NOT EXISTS (
     SELECT 1 FROM sessions x
     WHERE x.org_id = p.org_id AND x.machine_id = p.machine_id AND x.source = p.source AND x.session_id = p.session_id
       AND jsonb_path_exists(x.payload, '$.session.cost.by_branch[*] ? (@.branch.type() == "string")'))`,
  // The version of the agent's CLI a session ran on (the upload's
  // `session.agent_version`), beside the payload so that what counts
  // sessions by version does not open it (`agentVersionOf`). Kept by the
  // database itself whenever a payload is stored, as `hashed_lines` is and
  // for the same reason. Null: not read yet, of a session already here,
  // which is read after the server has started (`readAgentVersions`). '':
  // read, and the session names none (Grok's before its hooks kept it,
  // Cursor's without hooks), or names something that is not text.
  `ALTER TABLE sessions ADD COLUMN agent_version text`,
  // Those not read yet, in the order they are read in: each lot is found without going through the rest.
  `CREATE INDEX sessions_unversioned ON sessions (org_id, machine_id, source, session_id) WHERE agent_version IS NULL`,
  `CREATE FUNCTION sessions_agent_version() RETURNS trigger LANGUAGE plpgsql AS $f$
   BEGIN
     NEW.agent_version := ${agentVersionOf("NEW.payload")};
     RETURN NEW;
   END $f$`,
  `CREATE TRIGGER sessions_agent_version BEFORE INSERT OR UPDATE OF payload ON sessions
   FOR EACH ROW EXECUTE FUNCTION sessions_agent_version()`,
  // Sessions by when each counts as seen (`SEEN_AT`), which every time asked
  // for goes by (`since`, `until`, a day, a week). An index of what is
  // worked out, not a column kept: adding one would write every session
  // again, payload and all, with nothing else let at the table meanwhile.
  // This reads two times of each session and no payload.
  `CREATE INDEX sessions_seen ON sessions (org_id, (${SEEN_AT}) DESC)`,
  `ALTER TABLE sessions ADD COLUMN starting_context double precision, ADD COLUMN mcp jsonb`,
  `CREATE INDEX sessions_unread_mcp ON sessions (org_id, machine_id, source, session_id) WHERE mcp IS NULL`,
  `CREATE FUNCTION session_starting_context(p jsonb) RETURNS double precision LANGUAGE sql IMMUTABLE AS $f$
     SELECT CASE WHEN jsonb_typeof(n) = 'number' THEN n::double precision END
     FROM (SELECT p #> '{session,starting_context,input_tokens}' AS n) x
   $f$`,
  `CREATE FUNCTION session_mcp(p jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$
     WITH calls AS (
       SELECT substring(c->>'tool' FROM 6) AS qualified, c->>'status' AS status,
              CASE WHEN jsonb_typeof(c->'duration_ms') = 'number' THEN (c->>'duration_ms')::numeric END AS duration
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p #> '{session,tool_calls}') = 'array'
                                    THEN p #> '{session,tool_calls}' ELSE '[]'::jsonb END) c
       WHERE starts_with(c->>'tool', 'mcp__')
     ), named AS (
       SELECT split_part(qualified, '__', 1) AS server, substring(qualified FROM strpos(qualified, '__') + 2) AS tool,
              status, duration FROM calls WHERE strpos(qualified, '__') > 1
     ), tools AS (
       SELECT server, tool, count(*) AS calls, count(*) FILTER (WHERE status = 'failed') AS failed,
              count(*) FILTER (WHERE status IN ('denied','rejected','interrupted')) AS not_run,
              sum(duration) AS duration_ms
       FROM named WHERE tool <> '' GROUP BY server, tool
     ), servers AS (
       SELECT server, sum(calls) AS calls, sum(failed) AS failed, sum(not_run) AS not_run, sum(duration_ms) AS duration_ms,
              jsonb_object_agg(tool, to_jsonb(t) - 'server' - 'tool') AS tools
       FROM tools t GROUP BY server
     )
     SELECT coalesce(jsonb_object_agg(server, to_jsonb(s) - 'server'), '{}'::jsonb) FROM servers s
   $f$`,
  `CREATE FUNCTION sessions_context() RETURNS trigger LANGUAGE plpgsql AS $f$
   BEGIN
     NEW.starting_context := session_starting_context(NEW.payload);
     NEW.mcp := session_mcp(NEW.payload);
     RETURN NEW;
   END $f$`,
  `CREATE TRIGGER sessions_context BEFORE INSERT OR UPDATE OF payload ON sessions
   FOR EACH ROW EXECUTE FUNCTION sessions_context()`,
  // What a pull request's comment on GitHub says, as the Action tells it: `comment_at` is when the
  // figures it was written from were the server's (the report clock of a report, or when the server
  // handed them out), null with no comment that is known of. `attribution_at` is when the figures
  // were last changed, by matching again or by a report. A comment is behind when that is later than it.
  `ALTER TABLE pull_requests ADD COLUMN comment_at timestamptz, ADD COLUMN attribution_at timestamptz`,
  // A partial estimate that priced nothing is no cost: an older collector sent
  // one, as $0.00, for a session all on models without a known price. The
  // rule is `pricedNothing` in @sessionly/schema, as SQL (`costOf` in
  // sessions.ts applies it to an upload). Only those sessions are written again.
  `UPDATE sessions SET cost_usd = NULL
   WHERE cost_source = 'partial_estimate' AND cost_usd <= 0
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload #> '{session,usage}') = 'array'
                                               THEN payload #> '{session,usage}' ELSE '[]'::jsonb END) u
       WHERE CASE WHEN jsonb_typeof(u->'estimated_cost_usd') = 'number' THEN (u->>'estimated_cost_usd')::double precision > 0 ELSE false END
     )`,
  // Sessions stored before a file outside a session's repository was none of
  // its files. A session in no repository was filed under where it ran, and is
  // filed under none; a home directory kept in git (an older collector sent it
  // as a repository at `~`) is no repository either, but for a cloud
  // sandbox's, which may well be its checkout (`inCloud` in within-repo.ts).
  // Only these columns here: what the payloads hold of files outside the
  // repository is taken out after the server has started
  // (`keepWithinRepository`), which tells a home directory by the payload's
  // `session.repo.root`, left as it was.
  `UPDATE sessions SET repo = NULL WHERE repo_root IS NULL AND repo = cwd`,
  `UPDATE sessions SET repo = NULL, repo_root = NULL WHERE repo_root = '~' AND runtime IS DISTINCT FROM 'cloud' AND machine_id <> 'cloud'`,
  // Whether a session holds only what is stored of one now (`withinRepository`
  // in within-repo.ts): true for one stored since, which this server makes so
  // as it stores it. Null: stored before, and made so by `keepWithinRepository`
  // after the server has started; until then what is read of it leaves out
  // what that would take out.
  `ALTER TABLE sessions ADD COLUMN paths_checked boolean`,
  `CREATE INDEX sessions_unchecked_paths ON sessions (org_id, machine_id, source, session_id) WHERE paths_checked IS NULL`,
  // Which token each of a person's machines uploaded with, and when it last
  // did: a machine is named by its token's name, its id being no name of it.
  // Written as a session is stored; gone with the token.
  `CREATE TABLE machine_tokens (
     org_id       text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     owner_email  text NOT NULL,
     machine_id   text NOT NULL,
     token_id     text NOT NULL REFERENCES tokens ON DELETE CASCADE,
     last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     PRIMARY KEY (org_id, owner_email, machine_id, token_id)
   )`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON machine_tokens`),
  ...rowLevelSecurity("machine_tokens"),
  // What a session spent on each day, UTC (the upload's `session.cost.by_day`), as `{"2026-11-20": 1.5}`,
  // beside the payload so that a summary by day does not open it (`SPENT_ON` in sessions.ts). Kept by the
  // database itself whenever a payload is stored, as `agent_version` is and for the same reason. Null: not
  // read yet, of a session already here, which is read after the server has started (`readCostByDay`).
  // '{}': read, and the session names no days, or names something that is not a list of days and amounts:
  // all of its cost is then of the day it started.
  `ALTER TABLE sessions ADD COLUMN cost_by_day jsonb`,
  `CREATE INDEX sessions_unread_days ON sessions (org_id, machine_id, source, session_id) WHERE cost_by_day IS NULL`,
  // An amount is read as numeric, which no number in JSON is too large for, and one of a dollar trillion or
  // more is not taken: what is kept is read as double precision.
  `CREATE FUNCTION session_cost_by_day(p jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$
     WITH days AS (
       SELECT d->>'day' AS day,
              CASE WHEN jsonb_typeof(d->'day') = 'string'
                        AND d->>'day' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
                        AND jsonb_typeof(d->'usd') = 'number'
                   THEN CASE WHEN (d->>'usd')::numeric >= 0 AND (d->>'usd')::numeric < 1e12 THEN (d->>'usd')::numeric END
              END AS usd
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p #> '{session,cost,by_day}') = 'array'
                                      THEN p #> '{session,cost,by_day}' ELSE '[]'::jsonb END) AS e(d)
     )
     SELECT CASE WHEN (SELECT bool_and(usd IS NOT NULL) FROM days)
                 THEN (SELECT jsonb_object_agg(day, usd) FROM (SELECT day, sum(usd) AS usd FROM days GROUP BY day) AS summed)
                 ELSE '{}'::jsonb END
   $f$`,
  `CREATE FUNCTION sessions_cost_by_day() RETURNS trigger LANGUAGE plpgsql AS $f$
   BEGIN
     NEW.cost_by_day := session_cost_by_day(NEW.payload);
     RETURN NEW;
   END $f$`,
  `CREATE TRIGGER sessions_cost_by_day BEFORE INSERT OR UPDATE OF payload ON sessions
   FOR EACH ROW EXECUTE FUNCTION sessions_cost_by_day()`,
  // The machines a token named, found by the token: deleting one deletes them (ON DELETE CASCADE), which
  // would otherwise read every machine of every person.
  `CREATE INDEX machine_tokens_token ON machine_tokens (token_id)`,
  // What a session spent on each day, as above, but for a day it spent nothing on, which is none of its
  // days (no session spent on it, none of its cost a floor), and for a day that is not one of the calendar
  // (`2026-02-31`), which makes the list none as any other entry that is not a day does. Read again of the
  // sessions kept so far: as they were read, a day of nothing was one of their days.
  `CREATE OR REPLACE FUNCTION session_cost_by_day(p jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$
     WITH days AS (
       SELECT d->>'day' AS day,
              CASE WHEN jsonb_typeof(d->'day') = 'string'
                        AND d->>'day' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
                        AND jsonb_typeof(d->'usd') = 'number'
                   THEN CASE WHEN (d->>'usd')::numeric >= 0 AND (d->>'usd')::numeric < 1e12
                                  -- No later day than its month has: the first of the month always is one.
                                  AND substr(d->>'day', 9, 2)::int <= extract(day FROM (substr(d->>'day', 1, 7) || '-01')::date
                                                                                         + interval '1 month' - interval '1 day')
                             THEN (d->>'usd')::numeric END
              END AS usd
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p #> '{session,cost,by_day}') = 'array'
                                      THEN p #> '{session,cost,by_day}' ELSE '[]'::jsonb END) AS e(d)
     )
     SELECT CASE WHEN (SELECT bool_and(usd IS NOT NULL) FROM days)
                 THEN coalesce((SELECT jsonb_object_agg(day, usd)
                                FROM (SELECT day, sum(usd) AS usd FROM days GROUP BY day) AS summed WHERE usd > 0), '{}'::jsonb)
                 ELSE '{}'::jsonb END
   $f$`,
  `UPDATE sessions SET cost_by_day = NULL WHERE cost_by_day IS NOT NULL AND cost_by_day <> '{}'::jsonb`,
  // Every rewrite checkpoint kept so far was measured before `CHECKPOINT_BASIS` (sessions.ts), on every
  // file a session touched, a scratch file in `/tmp` too: none is kept. An age that is past is not
  // measured again. Those in a payload are taken out after the server has started (`keepWithinRepository`).
  `UPDATE sessions SET checkpoints = '{}'::jsonb, paths_checked = NULL WHERE checkpoints <> '{}'::jsonb`,
  // What a server from before this writes while the two run side by side (an update, or one gone back to),
  // kept to what this one keeps. `paths_checked`: a statement that made the payload what it would be stored
  // as now says so by writing false, which is kept as true and never stored; one that writes the payload
  // and says nothing of it (a server from before) leaves it to be looked at again (`keepWithinRepository`).
  // A session in no repository is filed under none, not under where it ran; a partial estimate that priced
  // nothing is no cost (`pricedNothing` in @sessionly/schema, as above).
  `CREATE FUNCTION sessions_kept_as_now() RETURNS trigger LANGUAGE plpgsql AS $f$
   BEGIN
     IF NEW.paths_checked IS FALSE THEN
       NEW.paths_checked := true;
     ELSIF TG_OP = 'UPDATE' AND NEW.payload IS DISTINCT FROM OLD.payload THEN
       NEW.paths_checked := NULL;
     END IF;
     IF NEW.repo_root IS NULL AND NEW.repo IS NOT NULL AND NEW.repo = NEW.cwd THEN
       NEW.repo := NULL;
     END IF;
     IF NEW.cost_source = 'partial_estimate' AND NEW.cost_usd <= 0 AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.payload #> '{session,usage}') = 'array'
                                               THEN NEW.payload #> '{session,usage}' ELSE '[]'::jsonb END) u
       WHERE CASE WHEN jsonb_typeof(u->'estimated_cost_usd') = 'number' THEN (u->>'estimated_cost_usd')::double precision > 0 ELSE false END
     ) THEN
       NEW.cost_usd := NULL;
     END IF;
     RETURN NEW;
   END $f$`,
  `CREATE TRIGGER sessions_kept_as_now BEFORE INSERT OR UPDATE OF payload, paths_checked, repo, repo_root, cwd, cost_usd, cost_source ON sessions
   FOR EACH ROW EXECUTE FUNCTION sessions_kept_as_now()`,
  // What a session spent on each day, as above, but for a day of the year 0, which is no date: read as one,
  // it stopped the upload. It makes the list none, as any other entry that is not a day does. A session it
  // stopped was not stored, and one it stopped being read is read again (`readCostByDay`).
  `CREATE OR REPLACE FUNCTION session_cost_by_day(p jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$
     WITH days AS (
       SELECT d->>'day' AS day,
              CASE WHEN jsonb_typeof(d->'day') = 'string'
                        AND d->>'day' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
                        AND jsonb_typeof(d->'usd') = 'number'
                   THEN CASE WHEN substr(d->>'day', 1, 4) = '0000' THEN NULL
                             WHEN (d->>'usd')::numeric >= 0 AND (d->>'usd')::numeric < 1e12
                                  -- No later day than its month has: the first of the month always is one.
                                  AND substr(d->>'day', 9, 2)::int <= extract(day FROM (substr(d->>'day', 1, 7) || '-01')::date
                                                                                         + interval '1 month' - interval '1 day')
                             THEN (d->>'usd')::numeric END
              END AS usd
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p #> '{session,cost,by_day}') = 'array'
                                      THEN p #> '{session,cost,by_day}' ELSE '[]'::jsonb END) AS e(d)
     )
     SELECT CASE WHEN (SELECT bool_and(usd IS NOT NULL) FROM days)
                 THEN coalesce((SELECT jsonb_object_agg(day, usd)
                                FROM (SELECT day, sum(usd) AS usd FROM days GROUP BY day) AS summed WHERE usd > 0), '{}'::jsonb)
                 ELSE '{}'::jsonb END
   $f$`,
  // Review value. What followed each reviewer's comments on the diff, by login (`CommentOutcomes`), and the
  // findings of the pull request's local review runs, by run key (`FindingOutcomes`), as its last report said:
  // null when it did not say. And the prices an admin entered for hosted review bots (`ReviewPrice[]`).
  `ALTER TABLE pull_requests ADD COLUMN review_outcomes jsonb, ADD COLUMN run_outcomes jsonb`,
  `ALTER TABLE orgs ADD COLUMN review_prices jsonb NOT NULL DEFAULT '[]'`,
  // A null retry_calls is waiting for the background job. Zero means it
  // looked and found no usable calls. Keep the breakdown off the summary path.
  `ALTER TABLE sessions ADD COLUMN unchanged_retries integer, ADD COLUMN retries_after_change integer,
     ADD COLUMN retry_calls integer, ADD COLUMN retry_reasons jsonb, ADD COLUMN retry_breakdown jsonb`,
  // An older server may replace a payload during a rolling upgrade. Only
  // an upsert that also recomputed the counts marks its replacement fresh.
  `CREATE FUNCTION sessions_retry_counts() RETURNS trigger LANGUAGE plpgsql AS $f$
   BEGIN
     IF NEW.retry_breakdown ? 'fresh' THEN
       NEW.retry_breakdown := NEW.retry_breakdown - 'fresh';
     ELSIF OLD.retry_calls IS NOT NULL AND
           (NEW.payload #> '{session,tool_calls}') IS DISTINCT FROM (OLD.payload #> '{session,tool_calls}') THEN
       NEW.unchanged_retries := NULL;
       NEW.retries_after_change := NULL;
       NEW.retry_calls := NULL;
       NEW.retry_reasons := NULL;
       NEW.retry_breakdown := NULL;
     END IF;
     RETURN NEW;
   END $f$`,
  `CREATE TRIGGER sessions_retry_counts BEFORE UPDATE OF payload ON sessions
   FOR EACH ROW EXECUTE FUNCTION sessions_retry_counts()`,
  // Those waiting to be counted, in the order they are read in: the hourly
  // pass finds them without going through the rest. Built while every row
  // is waiting, so uploads wait for it once, on upgrade.
  `CREATE INDEX sessions_retries_pending ON sessions (org_id, machine_id, source, session_id) WHERE retry_calls IS NULL`,
];

/**
 * The outcome counts of sessions a server from before them stored: in the
 * payload alone, where a machine updated ahead of it sent them, beside those
 * kept already when it ran beside this one or was gone back to. Taken from
 * there by the rule an upload is stored by (`mergeOutcomes`): those kept
 * first, then the payload's for an age they lack, all of the end the session
 * has now (those of another end are none, as they would be once uploaded
 * here). The payload's copy is made what that keeps, as an upload's is: an
 * empty list when nothing is (one that is no list at all, too). Only those
 * rows are looked at (`sessions_outcomes_to_keep`), some at a time; a session
 * uploaded meanwhile, or that went on, is left to what that upload stored.
 * One that fails is passed over, to be tried the next time. Run after the
 * server has started and now and then after, for what a server from before
 * them stores meanwhile. Returns how many were kept, and how many failed.
 */
export async function keepOutcomesFromPayloads(db: Db, atOnce = 100): Promise<{ kept: number; failed: number }> {
  // As text, those kept and the payload's: a driver would hand a JSON string over as one, the same as text.
  type Row = { org_id: string; machine_id: string; source: string; session_id: string; kept: string; outcomes: string | null; ended_at: string | null };
  let kept = 0;
  let failed = 0;
  let last: Omit<Row, "kept" | "outcomes" | "ended_at"> | undefined;
  for (;;) {
    const rows = await db.query<Row>(
      `SELECT org_id, machine_id, source, session_id, outcomes::text AS kept, (payload->'outcomes')::text AS outcomes,
              payload #>> '{session,ended_at}' AS ended_at
       FROM sessions
       WHERE ${OUTCOMES_TO_KEEP}
         AND ($1::jsonb IS NULL OR (org_id, machine_id, source, session_id) >
               ($1::jsonb->>'org_id', $1::jsonb->>'machine_id', $1::jsonb->>'source', $1::jsonb->>'session_id'))
       ORDER BY org_id, machine_id, source, session_id LIMIT $2`,
      [last ? JSON.stringify(last) : null, atOnce],
    );
    if (rows.length === 0) return { kept, failed };
    for (const row of rows) {
      try {
        const outcomes: unknown = row.outcomes == null ? [] : JSON.parse(row.outcomes);
        const merged = mergeOutcomes(row.kept, { session: { ended_at: row.ended_at }, outcomes } as Upload);
        const shown = OUTCOME_AGES.filter((age) => merged[age]).map((age) => ({ checkpoint: age, ...merged[age] }));
        // Only while the row is what was read: those kept, the payload's, and the end.
        const done = await db.query(
          `UPDATE sessions SET outcomes = $5::jsonb, payload = jsonb_set(payload, '{outcomes}', $6::jsonb),
                                 -- Its outcomes alone: as checked as it was (sessions_kept_as_now).
                                 paths_checked = CASE WHEN paths_checked THEN false END
           WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4
             AND outcomes = $7::jsonb AND payload->'outcomes' IS NOT DISTINCT FROM $8::jsonb
             AND payload #>> '{session,ended_at}' IS NOT DISTINCT FROM $9
           RETURNING 1`,
          [row.org_id, row.machine_id, row.source, row.session_id, JSON.stringify(merged), JSON.stringify(shown), row.kept, row.outcomes, row.ended_at],
        );
        // None for a session uploaded meanwhile, or deleted: it is not among those kept.
        kept += done.length;
      } catch (err) {
        console.error(`The outcome counts of session ${row.session_id} could not be kept from its payload:`, err);
        failed += 1;
      }
    }
    const { kept: _k, outcomes: _o, ended_at: _e, ...key } = rows[rows.length - 1]!;
    last = key;
  }
}

const OUTCOME_AGES = ["1d", "7d", "30d"] as const;

/**
 * Count the line hashes of the sessions stored before the count was kept,
 * some at a time (`readFromPayloads`). Run after the server has started,
 * and again while any are left. Those with lines in a pull request come
 * first: until one is counted, a pull request says its share is not known.
 */
export async function countHashedLines(db: Db, atOnce = 50): Promise<{ counted: number; failed: number }> {
  const inPulls = `AND EXISTS (SELECT 1 FROM pull_sessions p WHERE p.org_id = u.org_id AND p.machine_id = u.machine_id
                               AND p.source = u.source AND p.session_id = u.session_id)`;
  const { read, failed } = await readFromPayloads(db, atOnce, {
    column: "hashed_lines",
    value: `(SELECT coalesce(sum(jsonb_array_length(l->'hashes')), 0)
             FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'lines') = 'array' THEN s.payload->'lines' ELSE '[]'::jsonb END) AS l
             WHERE jsonb_typeof(l->'hashes') = 'array')`,
    first: [inPulls, ""],
    unread: (id) => `The line hashes of session ${id} could not be counted:`,
  });
  return { counted: read, failed };
}

/**
 * Read the agent's version of the sessions stored before it was kept beside
 * the payload, some at a time (`readFromPayloads`). Run after the server
 * has started, and again while any are left. What it keeps is what the
 * database keeps as a payload is stored (the `sessions_agent_version` trigger).
 */
export function readAgentVersions(db: Db, atOnce = 50): Promise<{ read: number; failed: number }> {
  return readFromPayloads(db, atOnce, {
    column: "agent_version",
    value: agentVersionOf("s.payload"),
    first: [""],
    unread: (id) => `The agent's version of session ${id} could not be read:`,
  });
}

/**
 * Set a column of `sessions` that is null from each one's payload, some
 * sessions at a time so that nothing waits on it for long. Several copies
 * doing it at once read each session once. `value` is the column's, as SQL
 * of the session `s`. `first` is which sessions in turn, each as SQL to
 * add to a `WHERE` of the session `u`, '' for all that are left. A batch
 * that fails (payloads can be large) is tried again as a smaller one, down
 * to one session; a session that fails alone is passed over, and is among
 * the `failed`, to be tried the next time.
 *
 * It waits for no session another transaction holds: that one may be
 * deleting several sessions, in an order of its own (stopping a
 * repository), and the two could each wait for the other. A session held is
 * passed over and is among the `failed` too.
 */
function readFromPayloads(
  db: Db,
  atOnce: number,
  of: { column: string; value: string; also?: string; first: string[]; unread: (sessionId: string) => string },
): Promise<{ read: number; failed: number }> {
  return inBatches(db, atOnce, of, async (tx, free) => {
    const rows = await tx.query(
      `UPDATE sessions s SET ${of.column} = ${of.value}${of.also ?? ""}
       FROM jsonb_to_recordset($1::jsonb) AS k(org_id text, machine_id text, source text, session_id text)
       WHERE s.org_id = k.org_id AND s.machine_id = k.machine_id AND s.source = k.source
         AND s.session_id = k.session_id AND s.${of.column} IS NULL
       RETURNING 1`,
      [JSON.stringify(free)],
    );
    return rows.length;
  });
}

/** A session's key. */
type SessionKey = { org_id: string; machine_id: string; source: string; session_id: string };

/**
 * Go through the sessions whose `column` is null, some at a time, as
 * `readFromPayloads` says. `write` is given those of a batch no other
 * transaction holds, held now, and sets `column` of each it does; it
 * answers how many it did.
 */
async function inBatches(
  db: Db,
  atOnce: number,
  of: { column: string; first: string[]; unread: (sessionId: string) => string },
  write: (tx: Queryable, free: SessionKey[]) => Promise<number>,
): Promise<{ read: number; failed: number }> {
  type Key = SessionKey;
  let read = 0;
  let failed = 0;
  for (const which of of.first) {
    let some = atOnce;
    // The last session looked at: the next ones are those after it, so one that fails is not met again.
    let last: Key | undefined;
    for (;;) {
      const keys = await db.query<Key>(
        `SELECT u.org_id, u.machine_id, u.source, u.session_id FROM sessions u
         WHERE u.${of.column} IS NULL ${which}
           AND ($1::jsonb IS NULL OR (u.org_id, u.machine_id, u.source, u.session_id) >
                 ($1::jsonb->>'org_id', $1::jsonb->>'machine_id', $1::jsonb->>'source', $1::jsonb->>'session_id'))
         ORDER BY u.org_id, u.machine_id, u.source, u.session_id LIMIT $2`,
        [last ? JSON.stringify(last) : null, some],
      );
      if (keys.length === 0) break;
      try {
        const { done, held } = await db.transaction(async (tx) => {
          // The ones no other transaction holds, held now, in the order they were chosen in.
          const free = await tx.query<Key>(
            `SELECT s.org_id, s.machine_id, s.source, s.session_id FROM sessions s
             JOIN jsonb_to_recordset($1::jsonb) AS k(org_id text, machine_id text, source text, session_id text)
               ON s.org_id = k.org_id AND s.machine_id = k.machine_id AND s.source = k.source AND s.session_id = k.session_id
             ORDER BY s.org_id, s.machine_id, s.source, s.session_id
             FOR UPDATE OF s SKIP LOCKED`,
            [JSON.stringify(keys)],
          );
          const done = await write(tx, free);
          // One deleted meanwhile is counted with them: the next time, it is not there to try.
          return { done, held: keys.length - free.length };
        }, PATIENT);
        read += done;
        failed += held;
        last = keys[keys.length - 1];
        some = Math.min(atOnce, some * 2);
      } catch (err) {
        if (keys.length > 1) {
          some = Math.max(1, Math.floor(keys.length / 2));
          continue;
        }
        console.error(of.unread(keys[0]!.session_id), err);
        failed += 1;
        last = keys[0];
      }
    }
  }
  return { read, failed };
}

/**
 * A statement granting `privileges` (as `SELECT, INSERT ON a, b`, or
 * `USAGE ON SCHEMA public`) to the database's app role. A table requests
 * must reach gets this in the migration that makes it; a test fails for one
 * that has not.
 */
export function toApp(privileges: string): string {
  const parts = /^([A-Z, ]+) ON (SCHEMA )?([a-z0-9_, ]+)$/.exec(privileges);
  if (!parts) throw new Error(`toApp: "${privileges}" is not "PRIVILEGE, … ON table, …"`);
  const sql = `DO $$ BEGIN EXECUTE format('GRANT ${privileges} TO %I', ${APP_ROLE}); END $$`;
  const list = (text: string) => text.split(",").map((word) => word.trim());
  GRANTS.set(sql, { privileges: list(parts[1]!), on: list(parts[3]!), schema: Boolean(parts[2]) });
  return sql;
}

/** Run the role step, and say what the database's admin has to do if this user may not. */
async function roleStep(tx: Queryable): Promise<void> {
  const [who] = await tx.query<{ app: string; me: string; name: string; made: boolean }>(
    `SELECT r.app, current_user AS me, current_database() AS name,
            EXISTS (SELECT FROM pg_roles WHERE rolname = r.app) AS made
     FROM (SELECT ${APP_ROLE} AS app) r`,
  );
  try {
    await tx.query(ROLE_STEP);
  } catch (err) {
    if ((err as { code?: string }).code !== "42501" || !who) throw err;
    const missing = who.made
      ? `The database user ${quoted(who.me)} has not been granted the role requests run as, ${quoted(who.app)}.`
      : `The role requests run as, ${quoted(who.app)}, does not exist, and the database user ${quoted(who.me)} may not create roles.`;
    throw new Error(
      `${missing}\n` +
        `Have the database's admin run this, connected to the database ${quoted(who.name)}, then start again.\n` +
        `It does only what is missing, so running it twice is safe:\n\n${roleSetup(who.me)}\n`,
      { cause: err },
    );
  }
}

/**
 * The role belongs to the database's name, and what it was granted was
 * granted by migrations that ran once. A database that was renamed, copied
 * or restored under another name has neither for its new name, and every
 * request would fail. So each start checks that the role is there, that
 * this user may switch to it, and that it holds everything in `grants`; if
 * anything is missing, the role step and the grants run again. The role of
 * the name the database had before loses what it held here.
 */
async function sameRoleStill(tx: Queryable, grants: Grant[]): Promise<void> {
  const [role] = await tx.query<{ app: string; made: boolean }>(
    `SELECT r.app, EXISTS (SELECT FROM pg_roles WHERE rolname = r.app) AS made FROM (SELECT ${APP_ROLE} AS app) r`,
  );
  if (!role) return;
  const wanted = grants.flatMap((grant) =>
    grant.on.flatMap((on) => grant.privileges.map((privilege) => ({ on, privilege, schema: grant.schema }))),
  );
  if (role.made) {
    // A table that a later migration dropped is not one to hold anything on.
    const [found] = await tx.query<{ may: boolean; missing: unknown }>(
      `SELECT pg_has_role(current_user::name, $1::name, 'SET') AS may,
              (SELECT count(*) FROM unnest($2::text[], $3::text[], $4::boolean[]) AS g(obj, privilege, is_schema)
               WHERE CASE WHEN g.is_schema THEN NOT has_schema_privilege($1::name, g.obj, g.privilege)
                          ELSE to_regclass(g.obj) IS NOT NULL
                               AND NOT has_table_privilege($1::name, to_regclass(g.obj)::oid, g.privilege) END) AS missing`,
      [role.app, wanted.map((w) => w.on), wanted.map((w) => w.privilege), wanted.map((w) => w.schema)],
    );
    if (found?.may && Number(found.missing) === 0) return;
  }
  await roleStep(tx);
  for (const grant of grants) {
    const privileges = grant.privileges.join(", ");
    for (const on of grant.on) {
      await tx.query(
        grant.schema
          ? `DO $$ BEGIN EXECUTE format('GRANT ${privileges} ON SCHEMA ${on} TO %I', ${APP_ROLE}); END $$`
          : `DO $$ BEGIN IF to_regclass('${on}') IS NOT NULL THEN
               EXECUTE format('GRANT ${privileges} ON ${on} TO %I', ${APP_ROLE});
             END IF; END $$`,
      );
    }
  }
  await tx.query(
    `DO $$
     DECLARE app text := ${APP_ROLE}; stale record;
     BEGIN
       FOR stale IN
         SELECT DISTINCT c.oid::regclass AS tbl, r.rolname AS role
         FROM pg_class c
              CROSS JOIN LATERAL aclexplode(c.relacl) AS acl
              JOIN pg_roles r ON r.oid = acl.grantee
         WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
           AND r.rolname ~ '^sessionly_app_' AND r.rolname <> app
       LOOP
         EXECUTE format('REVOKE ALL ON %s FROM %I', stale.tbl, stale.role);
       END LOOP;
       FOR stale IN
         SELECT DISTINCT r.rolname AS role
         FROM pg_namespace n
              CROSS JOIN LATERAL aclexplode(n.nspacl) AS acl
              JOIN pg_roles r ON r.oid = acl.grantee
         WHERE n.nspname = current_schema() AND r.rolname ~ '^sessionly_app_' AND r.rolname <> app
       LOOP
         EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', current_schema(), stale.role);
       END LOOP;
     END $$`,
  );
}

/** Where the migrations that brought organisations begin. */
export const FIRST_ORG_MIGRATION = MIGRATIONS.findIndex((sql) => sql.startsWith("CREATE TABLE orgs"));

/** Where the migration that begins with `start` is: how a test stops just short of it. */
export function migrationAt(start: string): number {
  return MIGRATIONS.findIndex((sql) => sql.startsWith(start));
}

/**
 * The statements that confine a table to the organisation of the transaction.
 * Every table with an org column must get these in the migration that makes
 * it; a test fails for one that has not.
 */
export function rowLevelSecurity(table: string, column = "org_id"): string[] {
  const org = `current_setting('sessionly.org_id', true)`;
  return [
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
    `CREATE POLICY org_only ON ${table} USING (${column} = ${org}) WITH CHECK (${column} = ${org})`,
  ];
}

const PATIENT = { patient: true };

/** A list of migrations and the table that records which of them have run. */
export interface Migrations {
  table: string;
  list: string[];
}

/**
 * Run the statements in `list` that `table` doesn't record yet, in order.
 * The core uses the table "migrations"; anything that adds its own tables
 * keeps its own list under its own table name.
 */
export async function runMigrations(db: Db, table: string, list: string[]): Promise<void> {
  if (!/^[a-z_]+$/.test(table)) throw new Error("migration table names are lower-case words");
  // Everything that is pending runs in one transaction: all of it lands, or
  // none. Several copies of the server may start at once, so the transaction
  // first takes a lock: one migrates, the rest wait and then find nothing
  // left to do. The lock ends with the transaction, which is what makes it
  // hold through a connection pooler that hands out a connection per
  // transaction.
  // A statement here may take as long as it takes, and so may the wait for
  // the copy that is running them.
  const migrate = () =>
    db.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`sessionly-${table}`]);
      await tx.query(`CREATE TABLE IF NOT EXISTS ${table} (id integer PRIMARY KEY)`);
      const done = new Set((await tx.query<{ id: number }>(`SELECT id FROM ${table}`)).map((r) => r.id));
      // Before anything new is granted: the role everything before it was granted to.
      const granted = list.flatMap((sql, id) => (done.has(id) ? (GRANTS.get(sql) ?? []) : []));
      if (granted.length) await sameRoleStill(tx, granted);
      for (const [id, sql] of list.entries()) {
        if (done.has(id)) continue;
        if (sql === ROLE_STEP) await roleStep(tx);
        else await tx.query(sql);
        await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, [id]);
      }
    }, PATIENT);
  // The lock is this database's. Roles are the whole cluster's, and changing
  // them at the same moment from two databases of one cluster (as tests do)
  // can fail in one. Nothing of its transaction stays, so it starts over.
  for (let attempt = 1; ; attempt++) {
    try {
      return await migrate();
    } catch (err) {
      if (attempt >= 8 || !rolesRace(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 40 * attempt + Math.random() * 40));
    }
  }
}

/** Whether an error is two transactions changing the cluster's roles at once. */
function rolesRace(err: unknown): boolean {
  const e = err as { code?: string; table?: string; message?: string };
  return (
    (e.code === "23505" && /^pg_(authid|auth_members)$/.test(e.table ?? "")) ||
    /tuple concurrently updated/.test(e.message ?? "")
  );
}

/**
 * Walk the sessions waiting to be counted in key order, in batches, by
 * their index (`sessions_retries_pending`). Read one session's calls at a
 * time outside any transaction. Only lock the unchanged row (same xmin)
 * for the final update. A concurrent upload wins, and a row still pending
 * after a race will be tried on the next pass.
 */
export async function readRetries(db: Db, atOnce = 100): Promise<{ read: number; failed: number }> {
  let read = 0;
  let failed = 0;
  let last: SessionKey | undefined;
  const pending = "org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4 AND retry_calls IS NULL";
  for (;;) {
    const keys = await db.query<SessionKey>(
      `SELECT org_id, machine_id, source, session_id FROM sessions
       WHERE retry_calls IS NULL
         AND ($1::jsonb IS NULL OR (org_id, machine_id, source, session_id) >
               ($1::jsonb->>'org_id', $1::jsonb->>'machine_id', $1::jsonb->>'source', $1::jsonb->>'session_id'))
       ORDER BY org_id, machine_id, source, session_id LIMIT $2`,
      [last ? JSON.stringify(last) : null, atOnce],
    );
    if (!keys.length) return { read, failed };
    for (const key of keys) {
      try {
        const params = [key.org_id, key.machine_id, key.source, key.session_id];
        const [row] = await db.query<{ calls: string | null; version: string }>(
          `SELECT (payload #> '{session,tool_calls}')::text AS calls, xmin::text AS version FROM sessions WHERE ${pending}`,
          params,
        );
        if (!row) continue;
        const counts = retryColumns(key.source, row.calls ? JSON.parse(row.calls) : []);
        const updated = await db.query(
          `UPDATE sessions SET unchanged_retries = $5, retries_after_change = $6, retry_calls = $7,
             retry_reasons = $8::jsonb, retry_breakdown = $9::jsonb
           WHERE ctid = (SELECT ctid FROM sessions WHERE ${pending} AND xmin = $10::xid FOR UPDATE SKIP LOCKED)
           RETURNING 1`,
          [...params, counts.unchanged_retries, counts.retries_after_change, counts.retry_calls, counts.retry_reasons, counts.retry_breakdown, row.version],
        );
        if (updated.length) read++;
        else failed++;
      } catch (err) {
        console.error(`Could not count retries for session ${key.session_id}`, err);
        failed++;
      }
    }
    last = keys[keys.length - 1];
  }
}

/**
 * Read what the sessions stored before it was kept beside the payload spent
 * on each day, some at a time (`readFromPayloads`). Run after the server has
 * started, and again while any are left. Until then a session's cost is all
 * of the day it started. What it keeps is what the database keeps as a
 * payload is stored (the `sessions_cost_by_day` trigger).
 */
export function readCostByDay(db: Db, atOnce = 50): Promise<{ read: number; failed: number }> {
  return readFromPayloads(db, atOnce, {
    column: "cost_by_day",
    value: "session_cost_by_day(s.payload)",
    first: [""],
    unread: (id) => `What session ${id} spent on each day could not be read:`,
  });
}

/**
 * Make the sessions stored before what they would be stored as now: of the
 * files they name, their repository's only (`withinRepository` in
 * within-repo.ts, as an upload is stored), some at a time
 * (`inBatches`). Run after the server has started, and again while any are
 * left: a migration that opened every payload at once would hold the
 * server's start, and every session, for as long as that takes. Each
 * session is looked at once (`paths_checked`), and written again only where
 * something is taken out: the payload, and the columns counted from what
 * was. Those the database can tell nothing would be taken out of
 * (`mayTakeOut`) are passed there; only the payloads of the rest are read
 * here, one at a time, as a few large ones together would be more than a
 * server has room for. Until then, what is read of one leaves out what this
 * would take out.
 */
export function keepWithinRepository(db: Db, atOnce = 50): Promise<{ read: number; failed: number }> {
  return inBatches(
    db,
    atOnce,
    { column: "paths_checked", first: [""], unread: (id) => `The files outside the repository of session ${id} could not be taken out:` },
    async (tx, free) => {
      // Those it would take nothing out of, as the database tells without handing their payloads over:
      // most, and an upload can be tens of megabytes. Their kept checkpoints are left of `CHECKPOINT_BASIS`.
      const done = await tx.query<SessionKey>(
        `UPDATE sessions s SET paths_checked = true, checkpoints = ${checkpointsOnBasis()}
         FROM jsonb_to_recordset($1::jsonb) AS k(org_id text, machine_id text, source text, session_id text)
         WHERE s.org_id = k.org_id AND s.machine_id = k.machine_id AND s.source = k.source AND s.session_id = k.session_id
           AND s.paths_checked IS NULL AND NOT coalesce(${mayTakeOut("s.payload", ["$2", "$3", "$4"])}, true)
         RETURNING s.org_id, s.machine_id, s.source, s.session_id`,
        [JSON.stringify(free), OUTSIDE_REPO, GOES_UP, FROM_ROOT],
      );
      const passed = new Set(done.map((key) => JSON.stringify([key.org_id, key.machine_id, key.source, key.session_id])));
      // The rest, one payload at a time.
      let read = done.length;
      for (const key of free) {
        if (passed.has(JSON.stringify([key.org_id, key.machine_id, key.source, key.session_id]))) continue;
        const [row] = await tx.query<{ payload: unknown }>(
          `SELECT payload FROM sessions WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4 AND paths_checked IS NULL`,
          [key.org_id, key.machine_id, key.source, key.session_id],
        );
        if (!row) continue;
        read += 1;
        const stored = row.payload;
        const before = ((typeof stored === "string" ? JSON.parse(stored) : stored) ?? {}) as Upload;
        const set = keptColumns(before, storedNow(before));
        const names = Object.keys(set);
        await tx.query(
          `UPDATE sessions SET paths_checked = ${"payload" in set ? "false" : "true"}${names.map((name, i) => `, ${name} = $${i + 5}${name === "payload" || name === "checkpoints" ? "::jsonb" : ""}`).join("")}
             ${"checkpoints" in set ? "" : `, checkpoints = ${checkpointsOnBasis()}`}
           WHERE org_id = $1 AND machine_id = $2 AND source = $3 AND session_id = $4`,
          [key.org_id, key.machine_id, key.source, key.session_id, ...Object.values(set)],
        );
      }
      return read;
    },
  );
}

/**
 * Whether `withinRepository` and `storedNow` (sessions.ts) might take
 * anything out of the payload `p`, as SQL that reads it in the database:
 * true for one with a path outside the repository or with a `..` in it,
 * of a home directory kept in git, of a session in no repository that
 * names a file or counts one, run from the root of the file system, or with a checkpoint
 * of before `CHECKPOINT_BASIS`. False only where nothing would be. `re` are
 * the parameters holding `OUTSIDE_REPO`, `GOES_UP` (within-repo.ts) and
 * `FROM_ROOT`.
 */
function mayTakeOut(p: string, [outside, goesUp, fromRoot]: string[]): string {
  const list = (path: string) => `(CASE WHEN jsonb_typeof(${p} #> '${path}') = 'array' THEN ${p} #> '${path}' ELSE '[]'::jsonb END)`;
  const text = (x: string) => `(CASE WHEN jsonb_typeof(${x}) = 'string' THEN ${x} #>> '{}' END)`;
  // A path it keeps: none that is not text, as `outsideRepo` has it.
  const ours = (x: string) => `coalesce(${text(x)} !~ ${outside} AND ${text(x)} !~ ${goesUp}, true)`;
  const any = (path: string, where: string) => `EXISTS (SELECT 1 FROM jsonb_array_elements(${list(path)}) AS e(x) WHERE ${where})`;
  const cloud = `(${p} #>> '{session,runtime,kind}' = 'cloud' OR ${p} #>> '{session,machine_id}' = 'cloud')`;
  const home = `coalesce(${p} #> '{session,repo,root}' = '"~"'::jsonb AND NOT coalesce(${cloud}, false), false)`;
  const repository = `(coalesce(${text(`${p} #> '{session,repo,root}'`)}, '') <> '' OR coalesce(${text(`${p} #> '{session,repo,remote}'`)}, '') <> '')`;
  // A figure it counts again: one that is a number other than 0.
  const counted = (of: string, names: readonly string[]) =>
    `(${names.map((name) => `CASE WHEN jsonb_typeof(${p} #> '{${of},${name}}') = 'number' THEN (${p} #>> '{${of},${name}}')::numeric <> 0 ELSE false END`).join(" OR ")})`;
  return `(${home} OR NOT ${repository} AND (
      jsonb_array_length(${list("{session,files}")}) > 0 OR jsonb_array_length(${list("{session,instruction_files}")}) > 0
      OR jsonb_array_length(${list("{rewrite,files}")}) > 0 OR jsonb_array_length(${list("{lines}")}) > 0
      OR ${counted("session,counts", FILE_COUNTS)} OR ${counted("rewrite", REWRITE_FIGURES)} OR jsonb_array_length(${list("{checkpoints}")}) > 0
      OR ${any("{session,tool_calls}", "coalesce(x->'file_path', 'null'::jsonb) <> 'null'::jsonb")})
    OR ${any("{session,files}", `NOT ${ours("x->'path'")}`)}
    OR ${any("{session,tool_calls}", `NOT ${ours("x->'file_path'")}`)}
    OR ${any("{session,instruction_files}", `NOT ${ours("x")}`)}
    OR ${any("{rewrite,files}", `NOT ${ours("x->'path'")}`)}
    OR ${any("{lines}", `coalesce(${text("x->'path'")} ~ ${fromRoot} OR ${text("x->'path'")} ~ ${goesUp}, false)`)}
    OR NOT coalesce(${cloud}, false) AND coalesce(${text(`${p} #> '{session,cwd}'`)} ~ ${fromRoot} OR ${text(`${p} #> '{session,cwd}'`)} ~ ${goesUp}, false)
    OR ${any("{checkpoints}", `NOT ${onBasis("x", p)}`)})`;
}

/**
 * A session's row as `keepWithinRepository` would leave it, for one it has
 * not come to yet (`paths_checked` not true), as read whole (an export): the
 * payload, and the columns counted from what it takes out. Any other is as
 * it is.
 */
export function checkedRow(row: Record<string, unknown>): Record<string, unknown> {
  if (row.paths_checked === true) return row;
  const before = ((typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) ?? {}) as Upload;
  const after = storedNow(before);
  const set = keptColumns(before, after);
  // Those kept of `CHECKPOINT_BASIS`, whether the payload changes or not (`checkpointsOnBasis`), or those
  // its payload keeps where it does, each as the row holds them.
  const column = (typeof row.checkpoints === "string" ? JSON.parse(row.checkpoints) : row.checkpoints) ?? {};
  const left =
    "checkpoints" in set
      ? JSON.parse(set.checkpoints as string)
      : Object.fromEntries(Object.entries(column).filter(([, c]) => ofBasis(c, before.session?.collector_version)));
  return {
    ...row,
    ...set,
    ...("payload" in set ? { payload: typeof row.payload === "string" ? set.payload : after } : {}),
    ...(row.checkpoints == null ? {} : { checkpoints: typeof row.checkpoints === "string" ? JSON.stringify(left) : left }),
  };
}

/**
 * What changes of a session's columns as its payload `before` is made
 * `after` by `withinRepository`: nothing where nothing was taken out, and
 * else the payload and the columns `storeUpload` (sessions.ts) counts from
 * what was, each as it does.
 */
function keptColumns(before: Upload, after: Upload): Record<string, unknown> {
  const same = (of: (u: Upload) => unknown) => JSON.stringify(of(before) ?? null) === JSON.stringify(of(after) ?? null);
  if (same((u) => u)) return {};
  const set: Record<string, unknown> = { payload: JSON.stringify(after) };
  const s = after.session ?? {};
  if (!same((u) => u.session?.repo)) Object.assign(set, { repo: null, repo_root: null });
  if (!same((u) => u.session?.cwd)) set.cwd = s.cwd ?? null;
  if (!same((u) => u.session?.counts)) {
    Object.assign(set, {
      files_changed: s.counts?.files_changed ?? 0,
      lines_added: s.counts?.lines_added ?? 0,
      lines_removed: s.counts?.lines_removed ?? 0,
    });
  }
  if (!same((u) => u.rewrite)) {
    const r = after.rewrite ?? null;
    Object.assign(set, {
      rw_files_measured: r?.files_measured ?? null,
      rw_files_rewritten: r?.files_rewritten ?? null,
      rw_lines_added: r?.lines_added ?? null,
      rw_lines_surviving: r?.lines_surviving ?? null,
    });
  }
  // What it kept at an age was of every file measured, and is not known of the repository's alone; or
  // was measured on before `CHECKPOINT_BASIS` (sessions.ts). Those left are kept as `storeUpload` keeps them.
  if (!same((u) => u.checkpoints)) {
    const left = Array.isArray(after.checkpoints) ? after.checkpoints : [];
    set.checkpoints = JSON.stringify(Object.fromEntries(left.map(({ checkpoint, ...c }) => [checkpoint, c])));
  }
  return set;
}

/**
 * A session's kept checkpoints, as SQL of its row, without those of before
 * `CHECKPOINT_BASIS` (sessions.ts): a server from before it may have kept
 * some since this one last looked.
 */
const checkpointsOnBasis = () => `(SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb) FROM jsonb_each(checkpoints) AS kept(k, v)
  WHERE ${onBasis("v", "payload")})`;

/**
 * Whether the checkpoint `c` kept with the payload `p` is of
 * `CHECKPOINT_BASIS`, as SQL: `ofBasis` (sessions.ts). One without `basis`
 * is where the payload's collector measures on it (`measuresOnBasis`), its
 * version read as a collector writes it: numbers with dots between, and
 * after a `-` what it is before.
 */
function onBasis(c: string, p: string): string {
  const version = `regexp_match(${p} #>> '{session,collector_version}', '^[vV]?([0-9]{1,15})\\.([0-9]{1,15})(?:\\.([0-9]{1,15}))?(-[0-9A-Za-z.-]+)?(?:\\+\\S*)?(?:\\s.*)?$')`;
  const core = `ARRAY[m[1], m[2], coalesce(m[3], '0')]::numeric[]`;
  const from = `ARRAY[${COUNTED_ON.split(".").map(Number).join(", ")}]::numeric[]`;
  // No version is none: an array with a null in it is greater than any without.
  const measures = `coalesce((SELECT m IS NOT NULL AND (${core} > ${from} OR ${core} = ${from} AND m[4] IS NULL) FROM ${version} AS version(m)), false)`;
  return `CASE WHEN jsonb_typeof(${c}->'basis') = 'number' THEN (${c}->>'basis')::numeric >= ${CHECKPOINT_BASIS}
               WHEN ${c}->'basis' IS NULL THEN ${measures} ELSE false END`;
}

// An empty MCP object marks a processed session even when starting context is unknown.
export function readSessionContext(db: Db, atOnce = 50) {
  return readFromPayloads(db, atOnce, {
    column: "mcp",
    value: "session_mcp(s.payload)",
    also: ", starting_context = session_starting_context(s.payload)",
    first: [""],
    unread: (id) => `Could not read MCP and first request for session ${id}`,
  });
}
