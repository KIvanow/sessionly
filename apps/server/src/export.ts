// One organisation's data, as JSON lines, a page at a time. The caller opens
// a fresh transaction for each page: the embedded database has one
// connection, and holding it for a whole organisation would stop every
// other request.
//
// What leaves is the catalogue below. A table that belongs to an organisation
// is either in it or named in `OMITTED_FROM_EXPORT`. A test fails when a new
// one is neither.
import { checkedRow, type OrgDb } from "./db.ts";

/** How many rows one transaction reads. Full session payloads are the large ones. */
const PAGE = 50;

/**
 * The server's own version, for the first line of an export and on figures
 * that may be published: the release it was built from (`SESSIONLY_VERSION`,
 * which the release's image is given from its tag), or "unreleased" for a
 * build from anything else. Not the package's, which is not kept in step.
 */
export function serverVersion(): string {
  const given = (process.env.SESSIONLY_VERSION ?? "").trim().replace(/^v/, "");
  return given || "unreleased";
}

function dated(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = value instanceof Date ? value.toISOString() : value;
  }
  return out;
}

function line(type: string, row: Record<string, unknown>): Record<string, unknown> {
  return { type, ...dated(row) };
}

// People, without the account ids a provider uses. Those stay on the server.
const USERS = `id, email, role, created_at, invited_at, removed_at, confirmed_at, invited_by, invited_via`;
// Tokens, without the hash. The secret was never stored; the hash must not leave either.
const TOKENS = `id, email, name, role, created_at, last_used_at, revoked_at, expires_at`;

/**
 * One table an export walks, in `order`, a page at a time. `columns` is what
 * is written: `*` is the whole row, and a list is how a secret is left out.
 * `afterSql` is true for rows after the cursor. `$1` is the organisation.
 * The cursor values follow it, and are null on the first page.
 */
interface TableExport {
  type: string;
  table: string;
  columns: string;
  order: string;
  afterSql: string;
  /** The cursor `afterSql` reads, null for each value on the first page. */
  blank: null[];
  cursorOf: (row: Record<string, unknown>) => unknown[];
  /** A row as it is written, where that is not as it is read. */
  shape?: (row: Record<string, unknown>) => Record<string, unknown>;
}

const text = (value: unknown) => String(value);

/**
 * Every table an export copies, in the order its lines are written. The
 * organisation itself is the line before these, and is not one of them.
 */
const EXPORTED: TableExport[] = [
  {
    type: "user",
    table: "users",
    columns: USERS,
    order: "id",
    afterSql: "$2::text IS NULL OR id > $2",
    blank: [null],
    cursorOf: (row) => [text(row.id)],
  },
  {
    type: "session",
    table: "sessions",
    columns: "*",
    order: "machine_id, source, session_id",
    afterSql: "$2::text IS NULL OR (machine_id, source, session_id) > ($2, $3, $4)",
    blank: [null, null, null],
    cursorOf: (row) => [text(row.machine_id), text(row.source), text(row.session_id)],
    // One stored before only its repository's files were, and not made so yet, as it would be stored now.
    shape: checkedRow,
  },
  {
    type: "pull_request",
    table: "pull_requests",
    columns: "*",
    order: "repo, number",
    afterSql: "$2::text IS NULL OR (repo, number) > ($2, $3::integer)",
    blank: [null, null],
    cursorOf: (row) => [text(row.repo), Number(row.number)],
  },
  {
    // Which of a session's lines a pull request kept, and how many they count as.
    type: "pull_session",
    table: "pull_sessions",
    columns: "*",
    order: "repo, number, machine_id, source, session_id",
    afterSql:
      "$2::text IS NULL OR (repo, number, machine_id, source, session_id) > ($2, $3::integer, $4, $5, $6)",
    blank: [null, null, null, null, null],
    cursorOf: (row) => [
      text(row.repo),
      Number(row.number),
      text(row.machine_id),
      text(row.source),
      text(row.session_id),
    ],
  },
  {
    // The figures a pull request had each time they moved.
    type: "pull_request_report",
    table: "pull_request_reports",
    columns: "*",
    order: "id",
    afterSql: "$2::bigint IS NULL OR id > $2::bigint",
    blank: [null],
    cursorOf: (row) => [text(row.id)],
  },
  {
    // A merged pull request's agent lines as counted on its branch 7 and 30 days after.
    type: "pull_after_merge",
    table: "pull_after_merge",
    columns: "*",
    order: "repo, number, checkpoint",
    afterSql: "$2::text IS NULL OR (repo, number, checkpoint) > ($2, $3::integer, $4)",
    blank: [null, null, null],
    cursorOf: (row) => [text(row.repo), Number(row.number), text(row.checkpoint)],
  },
  {
    // Later commits on a merged pull request's base branch that changed its lines.
    type: "pull_outcome_commit",
    table: "pull_outcome_commits",
    columns: "*",
    order: "repo, number, sha",
    afterSql: "$2::text IS NULL OR (repo, number, sha) > ($2, $3::integer, $4)",
    blank: [null, null, null],
    cursorOf: (row) => [text(row.repo), Number(row.number), text(row.sha)],
  },
  {
    // Each head a pull request was reported at, what CI said of it, and which of its lines were new there.
    type: "pull_head",
    table: "pull_heads",
    columns: "*",
    order: "repo, number, sha",
    afterSql: "$2::text IS NULL OR (repo, number, sha) > ($2, $3::integer, $4)",
    blank: [null, null, null],
    cursorOf: (row) => [text(row.repo), Number(row.number), text(row.sha)],
  },
  {
    // How far each base branch has been read for them.
    type: "repo_outcome_scan",
    table: "repo_outcome_scans",
    columns: "*",
    order: "repo, branch",
    afterSql: "$2::text IS NULL OR (repo, branch) > ($2, $3)",
    blank: [null, null],
    cursorOf: (row) => [text(row.repo), text(row.branch)],
  },
  {
    type: "repo_exclusion",
    table: "repo_exclusions",
    columns: "org_id, owner_email, repo, created_at",
    order: "owner_email, repo",
    afterSql: "$2::text IS NULL OR (owner_email, repo) > ($2, $3)",
    blank: [null, null],
    cursorOf: (row) => [text(row.owner_email), text(row.repo)],
  },
  {
    // Which token each of a person's machines uploaded with, and when it last did.
    type: "machine_token",
    table: "machine_tokens",
    columns: "*",
    order: "owner_email, machine_id, token_id",
    afterSql: "$2::text IS NULL OR (owner_email, machine_id, token_id) > ($2, $3, $4)",
    blank: [null, null, null],
    cursorOf: (row) => [text(row.owner_email), text(row.machine_id), text(row.token_id)],
  },
  {
    type: "token",
    table: "tokens",
    columns: TOKENS,
    order: "id",
    afterSql: "$2::text IS NULL OR id > $2",
    blank: [null],
    cursorOf: (row) => [text(row.id)],
  },
];

/** The tables `EXPORTED` copies. */
export const EXPORTED_TABLES: readonly string[] = EXPORTED.map((spec) => spec.table);

/**
 * Tables that belong to an organisation and are not a copy of its data.
 * `repos_allowed_again` is a counter a machine compares with the one it saw.
 */
export const OMITTED_FROM_EXPORT: readonly string[] = ["repos_allowed_again"];

async function* tableLines(
  each: <T>(fn: (db: OrgDb) => Promise<T>) => Promise<T>,
  spec: TableExport,
): AsyncGenerator<Record<string, unknown>> {
  let after: unknown[] | null = null;
  for (;;) {
    const cursor = after ?? spec.blank;
    const rows = await each((db) =>
      db.query<Record<string, unknown>>(
        `SELECT ${spec.columns} FROM ${spec.table} WHERE org_id = $1 AND (${spec.afterSql}) ORDER BY ${spec.order} LIMIT ${PAGE}`,
        [db.orgId, ...cursor],
      ),
    );
    for (const row of rows) yield line(spec.type, spec.shape ? spec.shape(row) : row);
    const last = rows.at(-1);
    if (rows.length < PAGE || !last) return;
    const next = spec.cursorOf(last);
    if (next.length !== spec.blank.length) throw new Error(`${spec.table}: the cursor does not match the page`);
    // A cursor that does not move would read the same page forever.
    if (JSON.stringify(next) === JSON.stringify(after)) return;
    after = next;
  }
}

/** The organisation itself: first, and the only line that is not a page of a table. */
async function orgLine(db: OrgDb, version: string, exportedAt: string): Promise<Record<string, unknown>> {
  const [org] = await db.query<Record<string, unknown>>(`SELECT id, name, created_at, review_prices FROM orgs WHERE id = $1`, [db.orgId]);
  if (!org) throw new Error("the organisation is not there");
  return line("org", { ...org, exported_at: exportedAt, version });
}

/**
 * Every line of the export, one page at a time. The next page is read only
 * when the caller asks for the line after this one, so a slow reader does
 * not queue the rest of the organisation. `each` runs one page in its own
 * transaction and must not keep it afterwards.
 */
export async function* exportLines(
  each: <T>(fn: (db: OrgDb) => Promise<T>) => Promise<T>,
  exportedAt: string,
): AsyncGenerator<Record<string, unknown>> {
  const version = serverVersion();
  yield await each(async (db) => orgLine(db, version, exportedAt));
  for (const spec of EXPORTED) yield* tableLines(each, spec);
}
