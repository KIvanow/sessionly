// Request handlers reach data only through `OrgDb`, the database as one
// organisation sees it. The owner's view, `Db`, sees every organisation's
// rows, so only the few files that must run before an organisation is known
// may import it. This fails if any other file does, however it spells the
// import (comments between its words, no spaces at all, a name in quotes,
// a `?query`, a %-escape) and whichever kind of source file it is, if `app.ts`
// uses the owner's database anywhere but where it finds a request's
// organisation, and if starting the server hands the owner's database to
// anything an edition supplies but the hosting of a hosted service, which signs
// people in before any organisation is known, and if ee/src/main.ts hands it
// to anything but that hosting.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ALLOWED = {
  "apps/server/src": [
    "db.ts",
    "auth.ts",
    "cli.ts",
    "run.ts",
    "app.ts",
    "lib.ts",
    "testing.ts",
    // Opening a server of your own's dashboard, before anyone is known.
    "open.ts",
  ],
  "ee/src": [
    "migrate.ts",
    // A hosted service's operator, from the command line.
    "cli.ts",
    // Signing in and signing up, before anyone is known, and the counters of
    // adding people, which belong to no organisation.
    "hosted/index.ts",
    "hosted/signup.ts",
    // Purging an organisation, and restoring one, run as the operator or the
    // hourly job. A request's token is already refused, and rate counters
    // have no organisation to set.
    "hosted/orgs.ts",
  ],
};
// `import … from` and `export … from`: named, `* as`, `*`, or default. No
// space is needed around braces, `*` or the module's quotes, and a name may
// be written as a string (`{ "openDb" as open }`), which may hold a `}`.
const NAMED = String.raw`\{(?:[^}"']|"[^"]*"|'[^']*')*\}`;
const STAR = String.raw`\*(?:\s*as\s*(?:\w+|"[^"]*"|'[^']*'))?`;
const FROM = new RegExp(
  String.raw`\b(?:import|export)\s*(?:type\b\s*)?(${STAR}|\w+|${NAMED})(?:\s*,\s*(?:${NAMED}|${STAR}))?\s*from\s*["']([^"']+)["']`,
  "g",
);
// `import("…")`: awaited for the module, or written as a type.
const CALLED = /(?<![.\w])import\s*\(\s*(?:["'`]([^"'`]*)["'`]\s*\))?/g;
// The database module, and the two that pass its names on: the package's
// own front door (also what `@sessionly/server` is) and the tests' helpers.
const DATABASE = /(?:^|\/)(?:db|lib|testing)(?:\.(?:[cm]?[jt]s|[jt]sx))?$|^@sessionly\/server$/;
// Another way to load a module, which nothing here needs.
const REQUIRE = /\bcreateRequire\b|(?<![.\w])require\s*\(\s*["'`]/;
// The names that are, or hand out, the owner's view.
// Written plainly a name ends at a space, a comma or a brace. Written as a
// string it ends at its quote, and `as` may follow with nothing between.
const OWNER = /(?:^|[\s,{])(?:(?:type\s+)?(?:Db|openDb|testDb)(?:$|[\s,}])|(?:type\s*)?(["'])(?:Db|openDb|testDb)\1)/;
// Where app.ts may use the owner's database: these and nothing else. The
// organisation of a transaction is the one of the request's token.
const IN_APP = [
  /^export function createApp\(ownerDb: Db\b/,
  /\bauthenticate\(ownerDb,/,
  /\bownerDb\.asOrg\(c\.get\("principal"\)\.orgId,/,
  // Counters of what was asked for lately: they belong to no organisation.
  /\b(?:allowed|take|giveBack)\(ownerDb,/,
  // An export's ten minutes, counted from the last one. The lock and the
  // record are one transaction, and the counter belongs to no organisation.
  /\bownerDb\.transaction\(\(tx\) => onceEvery\(tx,/,
  // Whether the database answers at all.
  /\bownerDb\.query\(`SELECT 1`\)/,
  // What a server of your own offers before anyone is known, and opening its dashboard (open.ts).
  /\bopenRoutes\(ownerDb,/,
];
const COMMENT = /^\s*(\/\/|\*|\/\*)/;

/**
 * The text without its comments, which can sit between any two words of an
 * import. Strings are kept as they are. This reads no grammar, so a file is
 * checked both ways, as written and like this: it can add to what is found
 * and never hide it.
 */
function uncommented(text) {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (text.startsWith("//", i)) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      out += " ";
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch && (ch === "`" || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/**
 * A module as the loader will find it: `./db.ts?again`, `./db.ts#x` and
 * `./d%62.ts` are all `./db.ts`. Null for one written with `\` escapes,
 * which are not read here.
 */
function moduleOf(from) {
  if (from.includes("\\")) return null;
  const file = from.replace(/(?!^)[?#].*$/s, "");
  try {
    return decodeURIComponent(file);
  } catch {
    return file;
  }
}

/** What is wrong with a file that is not one of the allowed ones. */
function imports(text) {
  return [...new Set([text, uncommented(text)].flatMap(importsAsWritten))];
}

function importsAsWritten(text) {
  const found = [];
  const unread = (whole) => `${whole.replace(/\s+/g, " ")}: a module's name is written plainly, without \\ escapes`;
  for (const [whole, names, from] of text.matchAll(FROM)) {
    const module = moduleOf(from);
    if (module === null) found.push(unread(whole));
    if (module === null || !DATABASE.test(module)) continue;
    // A name written as a string can be spelled with escapes, which are not read here.
    if (names.includes("\\")) found.push(`${whole.replace(/\s+/g, " ")}: what is imported is named plainly, without \\ escapes`);
    // A whole module is everything in it, the owner's view included.
    if (!names.startsWith("{") || OWNER.test(whole)) found.push(whole.replace(/\s+/g, " "));
  }
  for (const [whole, from] of text.matchAll(CALLED)) {
    const module = from === undefined ? undefined : moduleOf(from);
    // One whose module cannot be read here could be the database's.
    if (module === undefined) found.push(`${whole.trim()}…): only import("a literal") can be checked`);
    else if (module === null) found.push(unread(whole));
    else if (DATABASE.test(module)) found.push(whole);
  }
  if (REQUIRE.test(text)) found.push("require(): modules are imported, where this check can read what from");
  return found;
}

/** What is wrong with how app.ts uses the owner's database. */
function inApp(text, allowed = IN_APP, named = { as: /export function createApp\(ownerDb: Db\b/, what: "createApp" }) {
  const found = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (!/\bownerDb\b/.test(line) || COMMENT.test(line)) return;
    // Once on a line: a second use could ride along with an allowed one.
    if (!allowed.some((ok) => ok.test(line)) || line.match(/\bownerDb\b/g).length > 1) {
      found.push(`:${i + 1}: ${line.trim()}`);
    }
  });
  // The parameter keeps that name, so a use of it cannot hide as `db`.
  if (!named.as.test(text)) found.push(`: ${named.what} must name its database "ownerDb"`);
  // An entry nothing uses any more would allow the next thing that looks like it.
  for (const ok of allowed) {
    if (!lines.some((line) => ok.test(line))) found.push(`: ${ok} in scripts/check-unscoped.mjs allows nothing; remove it`);
  }
  return found;
}

// Where the hosting (ee/src/hosted/index.ts) may use the owner's database:
// what comes before an organisation is known, and what belongs to none. Its
// request handlers take a request's database, as app.ts's do.
const IN_HOSTING = [
  /^export function hosting\(ownerDb: Db\b/,
  // Signing in and signing up (signup.ts).
  /\bopenRoutes\(ownerDb,/,
  // The counter of people added an hour, which belongs to no organisation.
  /\b(?:take|giveBack)\(ownerDb,/,
  // The hourly job that removes organisations deleted a week ago.
  /\bpurgeDeletedOrgs\(ownerDb\)/,
];

/** What is wrong with how the hosting uses the owner's database. */
function inHosting(text, allowed = IN_HOSTING) {
  return inApp(text, allowed, { as: /export function hosting\(ownerDb: Db\b/, what: "hosting" });
}

/** What is wrong with how run.ts starts the server. */
function inRun(text) {
  const found = [];
  // An edition adds tables by naming its migrations, and routes that get a
  // request's `OrgDb`. A callback given the database could keep it.
  // But for a hosted service's hosting, which signs people in.
  if (/\boptions\.(?!hosting\?\.\(db\))\w+\??\.?\(\s*[^)]*\bdb\b/.test(text)) found.push(`: an option is called with the owner's database`);
  const options = /export interface RunOptions \{[\s\S]*?\n\}/.exec(text)?.[0] ?? "";
  if (!options || /\bDb\b/.test(options.replace(/\n\s*hosting\?\s*:\s*\(\s*db\s*:\s*Db\s*\)\s*=>\s*Hosting(?:\s*\|\s*undefined)?\s*;/, ""))) {
    found.push(`: RunOptions must not mention Db`);
  }
  found.push(...inJobs(text));
  return found;
}

/** The one way a job (an edition's) is run: given an organisation's id and its transactions, bound here, never the database. */
const JOB_RUN = "job.run({ id, inOrg: (fn) => db.asOrg(id, fn) }, stopping.signal)";
/** What runJobs does with the database: lists the organisations, and opens one's transactions. */
const JOBS_DB = ["runJobs(db: Db, jobs: Job[])", "db.query<{ id: string }>(`SELECT id FROM orgs WHERE deleted_at IS NULL ORDER BY id`)", "db.asOrg(id, fn)"];

/** What is wrong with how run.ts runs jobs: anything but the spellings above. */
function inJobs(source) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/.*$/gm, "");
  const found = [];
  const runs = [...text.matchAll(/\.run\s*\(/g)].map((m) => text.slice(m.index - 3, m.index - 3 + JOB_RUN.length));
  if (runs.some((at) => at !== JOB_RUN)) found.push(`: a job is run other than as ${JOB_RUN}`);
  const at = text.indexOf("export function runJobs(");
  if (at >= 0) {
    const end = text.indexOf("\n}\n", at);
    let body = text.slice(at, end < 0 ? undefined : end);
    for (const allowed of JOBS_DB) body = body.split(allowed).join("");
    if (/\bdb\b/.test(body)) found.push(`: runJobs uses the owner's database beyond listing organisations and opening one's transactions`);
  } else if (runs.length > 0) found.push(`: a job is run outside runJobs`);
  return found;
}

/**
 * What is wrong with how ee/src/main.ts hands the owner's database on: from
 * run.ts to the hosting (ee/src/hosted/index.ts) and to nothing else, so the
 * name it gets there is used just once more, in that call.
 */
function inMain(source) {
  // What a comment says of the database is no use of it.
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/.*$/gm, "");
  const handed = /\bhosting\s*:\s*hosted\s*\?\s*\(\s*(\w+)\s*\)\s*=>\s*hosting\(\s*\1\s*,/.exec(text);
  if (!handed) return [`: the owner's database must go straight to hosting(), as "hosting: hosted ? (db) => hosting(db, …)"`];
  const uses = text.match(new RegExp(String.raw`\b${handed[1]}\b`, "g")).length;
  return uses === 2 ? [] : [`: the owner's database (${handed[1]}) is used beyond handing it to hosting()`];
}

// The check checks itself first: every spelling that must be caught is.
const APP = [
  `export function createApp(ownerDb: Db, options: Options = {}): Hono<Env> {`,
  `  const principal = await authenticate(ownerDb, header);`,
  `  await ownerDb.asOrg(c.get("principal").orgId, async (orgDb) => {});`,
].join("\n");
const RUN = `export interface RunOptions {\n  migrations?: Migrations[];\n}\nfor (const m of options.migrations ?? []) {}`;
const JOBS = [
  "export function runJobs(db: Db, jobs: Job[]): { stop(): Promise<void> } {",
  "  const orgs = await db.query<{ id: string }>(`SELECT id FROM orgs WHERE deleted_at IS NULL ORDER BY id`);",
  "  for (const { id } of orgs) await " + JOB_RUN + ";",
  "}",
  "",
].join("\n");
const MUST_FAIL = [
  ["imports", `import { openDb } from "./db.ts";`],
  ["imports", `import type { Db } from "../db.js";`],
  ["imports", `import { type Db as Database } from "@sessionly/server";`],
  ["imports", `import * as server from "@sessionly/server";`],
  ["imports", `import server from "./db";`],
  ["imports", `import server, { toApp } from "./db.ts";`],
  ["imports", `import { testDb } from "@sessionly/server";`],
  ["imports", `export { type Db as X } from "@sessionly/server";`],
  ["imports", `export * from "./db.ts";`],
  ["imports", `export * as database from "./db.ts";`],
  ["imports", `const { openDb } = await import("./db.ts");`],
  ["imports", `let kept: import("@sessionly/server").Db;`],
  ["imports", `const m = await import(where);`],
  ["imports", `import { openDb } from "./lib.ts";`],
  ["imports", `import { testDb } from "./testing.ts";`],
  ["imports", `import type { Db } from "../lib.js";`],
  ["imports", `import { createRequire } from "node:module";\nconst { openDb } = createRequire(import.meta.url)("./db.ts");`],
  ["imports", `const db = require("./db.ts");`],
  ["imports", `import { openDb } /* the owner's */ from "./db.ts";`],
  ["imports", `import { openDb } from /* the owner's */ "./db.ts";`],
  ["imports", `import { openDb/**/ } from "./db.ts";`],
  ["imports", `import { openDb } // the owner's\n  from "./db.ts";`],
  ["imports", `const { openDb } = await import(/* the owner's */ "./db.ts");`],
  ["imports", `import { openDb } from "./db.ts?again";`],
  ["imports", `import type { Db } from "./db.ts#x";`],
  ["imports", `const { openDb } = await import("./d%62.ts");`],
  ["imports", `import { testDb } from "./%74esting.ts?a#b";`],
  ["imports", `import { openDb } from "./d\\u0062.ts";`],
  ["imports", `const { openDb } = await import("./d\\x62.ts");`],
  ["imports", `import { openDb } from"./db.ts";`],
  ["imports", `import{openDb}from"./db.ts";`],
  ["imports", `import type{Db}from'./db.ts';`],
  ["imports", `import*as server from"./db.ts";`],
  ["imports", `import server from"./db.ts";`],
  ["imports", `export{openDb}from"./db.ts";`],
  ["imports", `export*from"./db.ts";`],
  ["imports", `export * as "all" from "./db.ts";`],
  ["imports", `import { "openDb" as open } from "./db.ts";`],
  ["imports", `import { 'testDb' as fresh } from "./testing.ts";`],
  ["imports", `import { "}" as brace, openDb } from "./db.ts";`],
  ["imports", `import{"openDb"as o}from"./db.ts"`],
  ["imports", `import { 'Db'as D } from './db.ts'`],
  ["imports", `import {x, type"Db"as D} from "./db.ts"`],
  ["imports", `export {"openDb"as"o"} from "./db.js"`],
  ["imports", `import { "open\\u0044b" as open } from "./db.ts";`],
  ["imports", `import { openDb } from "./db.cts";`],
  ["imports", `import { openDb } from "../db.tsx";`],
  ["imports", `import { openDb } from "./db.cjs";`],
  ["inApp", `${APP}\n  api.get("/all", async (c) => c.json(await ownerDb.query("SELECT * FROM sessions")));`],
  ["inApp", `${APP}\n  await ownerDb.asOrg(c.req.query("org"), async (orgDb) => {});`],
  ["inApp", `${APP}\n  const db = ownerDb;`],
  ["inApp", `${APP}\n  const p = await authenticate(ownerDb, header), all = await ownerDb.query("SELECT * FROM tokens");`],
  ["inApp", APP.replace("ownerDb: Db", "db: Db")],
  ["inApp", APP.split("\n").slice(0, 2).join("\n")],
  ["inRun", `${RUN}\nawait options.prepare?.(db);`],
  ["inRun", RUN.replace("migrations?: Migrations[];", "prepare?: (db: Db) => Promise<void>;")],
  ["inRun", `${RUN}\n${JOBS.replace(JOB_RUN, "job.run(db, stopping.signal)")}`],
  ["inRun", `${RUN}\n${JOBS.replace(JOB_RUN, "job.run({ id, db }, stopping.signal)")}`],
  ["inRun", `${RUN}\n${JOBS.replace(JOB_RUN, "job.run({ id, inOrg: (fn) => db.asOrg(id, fn), owner: db }, stopping.signal)")}`],
  ["inRun", `${RUN}\n${JOBS.replace(JOB_RUN, "job.run(scope, stopping.signal)").replace("const orgs", "const scope = { id, inOrg: (fn) => db.asOrg(id, fn), owner: db };\n  const orgs")}`],
  ["inRun", `${RUN}\n${JOBS.replace(JOB_RUN, `job.run({ id, inOrg: (fn) => db.asOrg("other", fn) }, stopping.signal)`)}`],
  ["inRun", `${RUN}\n${JOBS.replace(JOB_RUN, "job.run(scope(id), db)")}`],
  ["inRun", `${RUN}\n${JOBS.replace(JOB_RUN, "job.run({ id, inOrg: (fn) => db.asOrg(id, fn), get owner() { return db; } }, stopping.signal)")}`],
  ["inRun", `${RUN}\n${JOBS.replace("const orgs", "keep(db);\n  const orgs")}`],
  ["inRun", `${RUN}\n${JOBS}\nawait other.run(db);`],
];
const MAIN = `await runServer({\n  hosting: hosted\n    ? (db) =>\n        hosting(db, { accounts })\n    : undefined,\n});`;
const HOSTING = `export function hosting(ownerDb: Db, settings: HostingSettings): Hosting {\n  app.route("/api/v1/auth", openRoutes(ownerDb, accounts));\n}`;
MUST_FAIL.push(
  ["inHosting", `${HOSTING}\n  api.delete("/org", async (c) => c.json(await ownerDb.query("SELECT * FROM orgs")));`],
  ["inHosting", HOSTING.replace("hosting(ownerDb: Db", "hosting(db: Db").replace("openRoutes(ownerDb", "openRoutes(db")],
  ["inRun", RUN.replace("migrations?: Migrations[];", "hosting?: (db: Db) => Hosting & { keep(db: Db): void };")],
  ["inMain", MAIN.replace("hosting(db,", "{ keep(db); return hosting(db,")],
  ["inMain", MAIN.replace("(db) =>\n        hosting(db, { accounts })", "(db) => hosting(db, { accounts, also: db })")],
  ["inMain", MAIN.replace("hosting(db,", "other(db,")],
);
const MUST_PASS = [
  ["imports", `import { rowLevelSecurity, toApp, type OrgDb } from "@sessionly/server";`],
  ["imports", `import type { OrgDb, Queryable } from "./db.ts";\nexport { toApp } from "./db.ts";`],
  ["imports", `const fs = await import("node:fs");`],
  ["imports", `import{toApp}from"./db.ts";\nimport { "toApp" as grant, type OrgDb } from "./db.ts";`],
  ["imports", `const important = 1; // comes from "./db.ts"`],
  ["imports", `import{"toApp"as grant,typeDb,"openDbs"as many}from"./db.ts";`],
  ["imports", `import { toApp } from "./lib.ts";\nawait ent.require(db, "content_policy", "read");\nclass E {\n  async require(db, feature) {}\n}`],
  ["imports", `// More at https://example.com/db.ts\nimport { toApp } /* not the owner's */ from "./db.ts?again";`],
  ["imports", `const docs = "https://example.com//db.ts";\nimport { helper } from "./other.ts?from=db.ts";`],
  ["inApp", APP],
  ["inRun", RUN],
  ["inRun", RUN.replace("migrations?: Migrations[];", "migrations?: Migrations[];\n  hosting?: (db: Db) => Hosting;") + "\nconst hosting = options.hosting?.(db);"],
  ["inRun", RUN.replace("migrations?: Migrations[];", "migrations?: Migrations[];\n  hosting?: (db: Db) => Hosting | undefined;")],
  ["inRun", `${RUN}\n${JOBS}`],
  // The database named elsewhere in run.ts, or in a comment, is no job's.
  ["inRun", `${RUN}\n${JOBS}\nawait tidy(a, db, b); // a job's { db }\nconst jobs = runJobs(db, options.jobs ?? []);`],
  ["inMain", MAIN],
  ["inMain", `// db is the owner's database, handed on once.\n${MAIN.replace("(db) =>", "(db) => /* only to the hosting: db */")}`],
  ["inHosting", HOSTING],
];
// The sample has the first three uses and none of the rest.
const checks = { imports, inApp: (text) => inApp(text, IN_APP.slice(0, 3)), inRun, inMain, inHosting: (text) => inHosting(text, IN_HOSTING.slice(0, 2)) };
const wrong = [
  ...MUST_FAIL.filter(([check, text]) => checks[check](text).length === 0).map(([, text]) => `not caught:\n${text}`),
  ...MUST_PASS.filter(([check, text]) => checks[check](text).length > 0).map(([, text]) => `wrongly caught:\n${text}`),
];
if (wrong.length) {
  console.error("scripts/check-unscoped.mjs does not check what it says it does:");
  for (const each of wrong) console.error(`  ${each.replace(/\n/g, "\n    ")}`);
  process.exit(1);
}

const found = [];
for (const [dir, allowed] of Object.entries(ALLOWED)) {
  for (const entry of readdirSync(dir, { recursive: true })) {
    const file = String(entry);
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) || /(?:^|\/)node_modules\//.test(file)) continue;
    const text = readFileSync(join(dir, file), "utf8");
    const at = `${dir}/${file}`;
    if (!allowed.includes(file)) found.push(...imports(text).map((what) => `${at}: ${what}`));
    if (at === "apps/server/src/app.ts") found.push(...inApp(text).map((what) => `${at}${what}`));
    if (at === "apps/server/src/run.ts") found.push(...inRun(text).map((what) => `${at}${what}`));
    if (at === "ee/src/main.ts") found.push(...inMain(text).map((what) => `${at}${what}`));
    if (at === "ee/src/hosted/index.ts") found.push(...inHosting(text).map((what) => `${at}${what}`));
  }
}
if (found.length) {
  console.error("The database as its owner sees it (every organisation's rows) is used where it must not be:");
  for (const line of new Set(found)) console.error(`  ${line}`);
  console.error('Use OrgDb, from the request (c.get("db")), or add the place to scripts/check-unscoped.mjs with a reason.');
  process.exit(1);
}
console.log("Only the allowed places see the database unscoped.");
