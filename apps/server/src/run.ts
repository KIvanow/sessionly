// Starts the server. Settings come from the environment:
//   PORT                   default 8080
//   HOST                   default 127.0.0.1 (use 0.0.0.0 in a container)
//   DATABASE_URL           postgres://… ; default: an embedded database in apps/server/data
//   SESSIONLY_DB_POOL      Postgres only: connections kept at most (default 10)
//   SESSIONLY_DB_QUERY_SECONDS  Postgres only: how long a statement may take (default 30, a day at most)
//   SESSIONLY_ADMIN_TOKEN  an admin token that always works (optional: for scripts and CI)
//   SESSIONLY_ADMIN_EMAIL  whose the dashboard is, which opens without signing in, and
//                          whose sessions uploads with that token belong to
//   SESSIONLY_TRUST_PROXY  "true" behind a proxy of your own, to count requests by its X-Forwarded-For
//   SESSIONLY_RATE_PER_MINUTE  requests a token may make a minute (default: not counted)
//   SESSIONLY_HASH_KEY     32 characters or more, kept secret and kept the same: what is stored of the
//                          addresses on a pull request's commits is hashed with it
//   SESSIONLY_ACTIVITY_DIR a folder with the model that names what shell commands were doing, for
//                          sessions in the cloud (activity.ts); none: commands are not asked for
//   SESSIONLY_ACTIVITY_WORKER  the worker that runs the model, if it is not in that folder
//   SESSIONLY_ONNXRUNTIME  the ONNX Runtime library, if it is not in that folder
//   SESSIONLY_TELEMETRY    "off" for the dashboard not to count which of its pages are opened
//                          (also off when DO_NOT_TRACK is set)
// A service many organisations share (SESSIONLY_HOSTED=true) is the ee server's:
// see ee/src/hosted.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp, type Accounts, type Extension, type Hosting, type Options } from "./app.ts";
import { PROVIDER_LABELS, PROVIDER_NAMES, providerSettings } from "./auth.ts";
import { count, countHashedLines, DB_COUNTS, keepOutcomesFromPayloads, keepWithinRepository, misset, openDb, readAgentVersions, readCostByDay, readRetries, readSessionContext, runMigrations, type Db, type Migrations, type OrgDb } from "./db.ts";
import { tidy } from "./limits.ts";
import { type PullAt, type SessionAt, splitReviews, UNCHARGED, UNSPLIT, unsplitPulls, UNWEIGHED, weighKeptSome } from "./pulls.ts";
import { activityFrom } from "./activity.ts";
import { telemetryFrom } from "./telemetry.ts";

export interface RunOptions {
  /**
   * Tables of its own that an edition adds, each list recorded under its own
   * table name. They run after the core's migrations and before the server
   * listens. An edition names them and is never handed the database itself.
   */
  migrations?: Migrations[];
  /** Extra routes for the authenticated API. */
  extensions?: () => Extension[];
  /** Shown in the start-up line, e.g. "Business and Enterprise features". */
  edition?: string;
  /**
   * A service many organisations share (ee/src/hosted). Signing in comes
   * before anyone is known, so it is handed the database as its owner sees it.
   */
  hosting?: (db: Db) => Hosting;
  /** What an organisation sets for every repository's Action: read in a request's transaction, its organisation's only. */
  reportingPolicy?: Options["reportingPolicy"];
  /** What an edition does now and then, for each organisation, in its transactions only (`runJobs`). */
  jobs?: Job[];
}

/** One organisation, as a job is given it: its id, and transactions that see its rows only. */
export interface OrgScope {
  id: string;
  inOrg<T>(fn: (db: OrgDb) => Promise<T>): Promise<T>;
}

/**
 * Work an edition does now and then (an ee job), for each organisation in
 * turn. It is given an organisation's scope, never the database: what it
 * does is that organisation's, one transaction at a time, and it may send
 * between them (nothing is held while it waits). `signal` aborts when the
 * server stops.
 */
export interface Job {
  name: string;
  /** From the end of one run to the start of the next. */
  everyMs: number;
  run(org: OrgScope, signal: AbortSignal): Promise<void>;
}

/**
 * Run each job every `everyMs`, for each organisation not deleted, one run
 * at a time (one that takes longer is not overlapped), off the request path.
 * A job that fails for one organisation is said, and the others go on.
 * `stop()` aborts the run going on and waits for it to end.
 */
export function runJobs(db: Db, jobs: Job[]): { stop(): Promise<void> } {
  const stopping = new AbortController();
  const running = new Set<Promise<void>>();
  const timers = new Set<NodeJS.Timeout>();
  const later = (job: Job) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      const done = (async () => {
        const orgs = await db.query<{ id: string }>(`SELECT id FROM orgs WHERE deleted_at IS NULL ORDER BY id`);
        for (const { id } of orgs) {
          if (stopping.signal.aborted) return;
          try {
            await job.run({ id, inOrg: (fn) => db.asOrg(id, fn) }, stopping.signal);
          } catch (err) {
            if (!stopping.signal.aborted) console.error(`${job.name} for ${id} failed:`, err);
          }
        }
      })()
        .catch((err) => console.error(`${job.name} failed:`, err))
        .finally(() => {
          running.delete(done);
          if (!stopping.signal.aborted) later(job);
        });
      running.add(done);
    }, job.everyMs);
    timer.unref();
    timers.add(timer);
  };
  for (const job of jobs) later(job);
  return {
    async stop() {
      stopping.abort();
      for (const timer of timers) clearTimeout(timer);
      await Promise.allSettled([...running]);
    },
  };
}

/** The least a key to hash with may be. */
export const HASH_KEY_LENGTH = 32;

/** The key the committers kept of a pull request are hashed with, if one long enough is set. */
export function hashKeyOf(env: NodeJS.ProcessEnv): string | undefined {
  const key = env.SESSIONLY_HASH_KEY?.trim();
  return key && key.length >= HASH_KEY_LENGTH ? key : undefined;
}

/**
 * Why something failed, in words. A connection that was refused comes as
 * several errors under one with no message of its own (one per address
 * tried), so those are what is said.
 */
export function reason(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const each = err instanceof AggregateError ? err.errors.map(reason).filter(Boolean) : [];
  const code = (err as { code?: unknown }).code;
  return err.message || [...new Set(each)].join("; ") || (typeof code === "string" ? code : err.name);
}

/** The settings that are a count of something: `count` in db.ts says what one is. */
export const COUNTS = ["SESSIONLY_RATE_PER_MINUTE", ...DB_COUNTS] as const;

/** A hosted service's own settings, which nothing else takes. */
const HOSTED_ONLY = ["SESSIONLY_SIGNUP", "SESSIONLY_SIGNUP_CODE", "SESSIONLY_SIGNUPS_PER_HOUR", "SESSIONLY_SIGNUPS_PER_NETWORK"];

/** A demo's settings (ee/src/hosted/demo.ts), which only the hosted service heeds. */
const DEMO = ["SESSIONLY_DEMO_FROM", "SESSIONLY_DEMO_REPO", "SESSIONLY_DEMO_ORG", "SESSIONLY_DEMO_HIDE"];

/**
 * Why a server would wrongly start as one of your own, whose dashboard
 * opens to anyone without signing in: SESSIONLY_HOSTED written some other
 * way than "true", or left out where a hosted service's settings are.
 */
export function notHostedProblems(env: NodeJS.ProcessEnv): string[] {
  // As it is read everywhere else: " true" is not "true".
  const said = env.SESSIONLY_HOSTED ?? "";
  if (said !== "" && said !== "true" && said !== "false") {
    return [`SESSIONLY_HOSTED is "${said}": it is "true" for a hosted service, or "false" or unset for a server of your own.`];
  }
  if (said === "true") return [];
  const set = HOSTED_ONLY.filter((name) => env[name]?.trim());
  return set.length
    ? [
        `${set.join(" and ")} ${set.length === 1 ? "is" : "are"} set, which only a hosted service takes, but SESSIONLY_HOSTED is not "true": this server would open its dashboard to anyone without signing in. Set SESSIONLY_HOSTED=true, or take ${set.length === 1 ? "it" : "them"} out.`,
      ]
    : [];
}

/** How people get in, as the environment sets it. */
export function accountsFrom(env: NodeJS.ProcessEnv): Accounts {
  return {
    admin: env.SESSIONLY_ADMIN_EMAIL?.trim() || undefined,
    trustProxy: env.SESSIONLY_TRUST_PROXY === "true",
    ratePerMinute: count(env.SESSIONLY_RATE_PER_MINUTE),
  };
}

/**
 * Settings that do not do what whoever set them expects. Said at the start,
 * since the server otherwise runs as if they were not there. A hosted
 * service says what of its own settings is wrong (ee/src/hosted/config.ts).
 */
export function unheeded(env: NodeJS.ProcessEnv, hosted = false): string[] {
  const notes = misset(env, COUNTS);
  for (const name of PROVIDER_NAMES) {
    const set = providerSettings(name).filter((setting) => env[setting]?.trim());
    if (!hosted && set.length) {
      notes.push(
        `${set.join(" and ")} ${set.length === 1 ? "is" : "are"} set, but signing in with ${PROVIDER_LABELS[name]} is for the hosted service: this server's dashboard opens without signing in, and ${set.length === 1 ? "it is" : "they are"} not used.`,
      );
    }
  }
  const demo = DEMO.filter((name) => env[name]?.trim());
  if (!hosted && demo.length) {
    notes.push(
      `${demo.join(" and ")} ${demo.length === 1 ? "is" : "are"} set, but a demo is the hosted service's: nothing is shown in another organisation here, and reports to any organisation are kept whole.`,
    );
  }
  if (env.SESSIONLY_HASH_KEY?.trim() && !hashKeyOf(env)) {
    notes.push(`SESSIONLY_HASH_KEY is shorter than ${HASH_KEY_LENGTH} characters, and is not used.`);
  }
  const mail = ["RESEND_API_KEY", "SESSIONLY_EMAIL_FROM", "SMTP_URL"].filter((name) => env[name]);
  if (mail.length) {
    notes.push(
      `${mail.join(" and ")} ${mail.length === 1 ? "is" : "are"} set, but no email is sent any more: people sign in with Google or GitHub.`,
    );
  }
  return notes;
}

export async function runServer(options: RunOptions = {}): Promise<void> {
  const hosted = options.hosting !== undefined;
  if (process.env.SESSIONLY_HOSTED === "true" && !hosted) {
    console.error("SESSIONLY_HOSTED is \"true\", but this is the core server: a hosted service is the ee server (ee/src/main.ts).");
    process.exit(1);
  }
  const misread = notHostedProblems(process.env);
  if (misread.length) {
    for (const problem of misread) console.error(problem);
    process.exit(1);
  }
  for (const note of unheeded(process.env, hosted)) console.warn(note);
  // The embedded database lives next to the server's code, wherever it is started from.
  const embedded = fileURLToPath(new URL("../data/pglite", import.meta.url));
  const databaseUrl = process.env.DATABASE_URL ?? `file:${embedded}`;
  // A database that cannot be used is said in a few lines, with what to do
  // about it where that is known, and not as a stack of where it failed.
  const cannot = (what: string) => (err: unknown) => {
    console.error(`${what}\n${reason(err)}`);
    process.exit(1);
  };
  const db = await openDb(databaseUrl).catch(cannot("The database could not be opened."));
  for (const { table, list } of options.migrations ?? []) {
    await runMigrations(db, table, list).catch(cannot(`The database could not be brought up to date (${table}).`));
  }
  const adminToken = process.env.SESSIONLY_ADMIN_TOKEN;
  // The dashboard, if it has been built (pnpm build).
  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const webRoot = existsSync(webDist) ? webDist : undefined;
  const telemetry = telemetryFrom(process.env);
  const activity = activityFrom(process.env);
  // Old counters and sign-ins nobody finished are cleared away now and then.
  const tidying = setInterval(() => void tidy(db).catch((err) => console.error("tidying failed:", err)), 15 * 60_000);
  tidying.unref();
  // What is still going on after an upload was answered: waited for before the server stops.
  const pending = new Set<Promise<void>>();
  const hosting = options.hosting?.(db);
  hosting?.start?.();
  // A hosted service's accounts are built on these (ee/src/hosted/config.ts), and are the only ones it has.
  const accounts = hosting?.accounts ?? accountsFrom(process.env);
  const app = createApp(db, {
    background: (work) => {
      pending.add(work);
      void work.finally(() => pending.delete(work));
    },
    hashKey: hashKeyOf(process.env),
    activity,
    webRoot,
    ...(hosting ? { hosting } : { accounts }),
    telemetry,
    extensions: options.extensions?.(),
    reportingPolicy: options.reportingPolicy,
    bootstrap: adminToken
      ? // As written, as it always was: sessions it uploaded before are filed under it.
        { token: adminToken, email: process.env.SESSIONLY_ADMIN_EMAIL ?? "admin@localhost" }
      : undefined,
  });

  // Sessions from before only their repository's files were stored, from before their line hashes were
  // counted, and from before the agent's version or what they spent on each day was kept beside the
  // payload: read now, beside the requests. One after the other, the
  // first time and each time after: each holds the sessions it reads, and passes over those the others hold.
  // What could not be read (a statement that failed, the database gone for a moment) is tried again later,
  // all together.
  const reading = () => {
    const left = (what: string, read: () => Promise<{ failed: number }>) =>
      read()
        .then(({ failed }) => failed > 0)
        .catch((err) => {
          console.error(`${what} failed:`, err);
          return true;
        });
    void (async () => {
      const unchecked = await left("taking out files outside sessions' repositories", () => keepWithinRepository(db));
      const uncounted = await left("counting sessions' line hashes", () => countHashedLines(db));
      const unversioned = await left("reading sessions' agent versions", () => readAgentVersions(db));
      const unread = await left("reading MCP and first requests", () => readSessionContext(db));
      const undated = await left("reading what sessions spent on each day", () => readCostByDay(db));
      const retriesPending = await left("counting tool call retries", () => readRetries(db));
      if (unchecked || uncounted || unversioned || unread || undated || retriesPending) setTimeout(reading, 10 * 60_000).unref();
    })();
  };
  reading();

  // Sessions whose outcome counts a server from before them kept in the payload alone: kept now, beside the
  // requests, and every hour after, for what one still running stores meanwhile (a rolling upgrade, or one
  // gone back to), beside those kept already. One at a time.
  let keeping = false;
  const keepingOutcomes = () => {
    if (keeping) return;
    keeping = true;
    void keepOutcomesFromPayloads(db)
      .catch((err) => console.error("keeping outcome counts from payloads failed:", err))
      .finally(() => {
        keeping = false;
      });
  };
  keepingOutcomes();
  setInterval(keepingOutcomes, 60 * 60_000).unref();

  // Sessions a server from before this stored again while it ran beside this one (a rolling upgrade, or
  // one gone back to): looked at again every hour (`sessions_kept_as_now` in db.ts marks them). One at a time.
  let checking = false;
  setInterval(() => {
    if (checking) return;
    checking = true;
    void keepWithinRepository(db)
      .then(() => readRetries(db))
      .catch((err) => console.error("checking sessions for outside files and retries failed:", err))
      .finally(() => {
        checking = false;
      });
  }, 60 * 60_000).unref();

  // Pull requests' sessions kept before what their opening lines still there
  // count as was, or before what each contributed and is charged was, or
  // charged another way than now: weighed and charged now, beside the
  // requests, so that no figure stays measured the old way. What failed is
  // tried again later. And those charged again since by a server from before
  // this, beside it while it is replaced or gone back to, looked for every
  // hour (`UNCHARGED`): that is tried again the hour after. One going
  // through them at a time.
  let weighingNow = false;
  // Whether any organisation's failed. (`UNCHARGED` asks nothing of the pull request.)
  const weighSome = async (which: string, what: string): Promise<boolean> => {
    const orgs = await db.query<{ org_id: string }>(
      which === UNCHARGED
        ? `SELECT DISTINCT s.org_id FROM pull_sessions s WHERE ${which}`
        : `SELECT DISTINCT s.org_id FROM pull_sessions s JOIN pull_requests r USING (org_id, repo, number) WHERE ${which}`,
    );
    // One organisation's that fails holds up no other's: the rest are gone through, and it is tried again later.
    let failed = false;
    for (const { org_id } of orgs) {
      try {
        let after: SessionAt | null = null;
        do after = await db.asOrg(org_id, (tx) => weighKeptSome(tx, after, undefined, which));
        while (after);
      } catch (err) {
        failed = true;
        console.error(`${what} of ${org_id} failed:`, err);
      }
    }
    return failed;
  };
  const weighing = (): void => {
    // (The hour's going through: this waits for its turn.)
    if (weighingNow) return void setTimeout(weighing, 10 * 60_000).unref();
    weighingNow = true;
    void weighSome(UNWEIGHED, "weighing the pull requests' surviving lines")
      .catch((err) => {
        console.error("weighing pull requests' surviving lines failed:", err);
        return true;
      })
      .then((failed) => {
        weighingNow = false;
        if (failed) setTimeout(weighing, 10 * 60_000).unref();
      });
  };
  weighing();
  setInterval(() => {
    if (weighingNow) return;
    weighingNow = true;
    void weighSome(UNCHARGED, "charging the pull requests' sessions again")
      .catch((err) => console.error("charging pull requests' sessions again failed:", err))
      .finally(() => {
        weighingNow = false;
      });
  }, 60 * 60_000).unref();

  // Pull requests whose reviewers and rounds by who asked are to be worked
  // out (stored before they were, or by an earlier rule): gone through now,
  // beside the requests, from what is already here, each in a transaction of
  // its own. What failed is passed over. And looked for again every hour: a
  // server from before this, still running beside this one while it is
  // replaced, stores reports without working them out, for as long as it
  // runs; and what failed is tried again then.
  let splittingNow = false;
  const splitting = () => {
    if (splittingNow) return;
    splittingNow = true;
    void (async () => {
      const orgs = await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM pull_requests WHERE ${UNSPLIT}`);
      for (const { org_id } of orgs) {
        try {
          let after: PullAt | null = null;
          for (;;) {
            const some: PullAt[] = await db.asOrg(org_id, (tx) => unsplitPulls(tx, after));
            if (some.length === 0) break;
            for (const pull of some) {
              try {
                await db.asOrg(org_id, (tx) => splitReviews(tx, pull.repo, pull.number));
              } catch (err) {
                console.error(`working out the reviewers of ${pull.repo}#${pull.number} of ${org_id} failed:`, err);
              }
            }
            after = some[some.length - 1]!;
          }
        } catch (err) {
          console.error(`working out the pull requests' reviewers of ${org_id} failed:`, err);
        }
      }
    })()
      .catch((err) => console.error("working out pull requests' reviewers failed:", err))
      .finally(() => {
        splittingNow = false;
      });
  };
  splitting();
  setInterval(splitting, 60 * 60_000).unref();

  // What an edition does now and then (ee jobs), for each organisation in its own transactions.
  const jobs = runJobs(db, options.jobs ?? []);

  const port = Number(process.env.PORT ?? 8080);
  const hostname = process.env.HOST ?? "127.0.0.1";
  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    const where = /^postgres/.test(databaseUrl)
      ? "Postgres"
      : `embedded database in ${databaseUrl.replace(/^file:/, "")}`;
    const edition = options.edition ? `, ${options.edition}` : "";
    console.log(`sessionly server on http://${hostname}:${info.port} (${where}${edition})`);
    if (!webRoot) console.log("The dashboard is not built; run `pnpm build` to serve it here.");
    if (webRoot && telemetry && !hosted) {
      console.log(
        "The dashboard counts which of its pages are opened, with PostHog, and nothing of what they show. SESSIONLY_TELEMETRY=off turns that off.",
      );
    }
    if (activity) {
      console.log(`What shell commands were doing is named here (${activity.model}), for sessions in the cloud that send them. Commands are not kept.`);
    }
    for (const line of hosting?.said ?? []) console.log(line);
    if (!hosting) {
      console.log(
        `The dashboard opens without signing in, as ${accounts.admin ?? "admin@localhost"}: anyone who can reach this server is its admin. Machines connect with a token from its Connect page.`,
      );
    }
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      // An upload waiting for the model is answered now, its commands unnamed, and stored: the server is not kept up for it.
      activity?.stop();
      server.close(async () => {
        // What goes on after an upload was answered (its pull requests charged and matched
        // again) is waited for: nothing would do it later for one left undone.
        await Promise.allSettled([...pending]);
        // A job's run, which may be sending, is stopped and waited for before the database goes.
        await jobs.stop();
        activity?.stop();
        await db.close();
        process.exit(0);
      });
    });
  }
}
