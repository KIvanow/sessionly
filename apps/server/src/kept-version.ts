// The way an agent's version is kept beside a session, for the database
// that keeps it (db.ts) and for what asks for sessions by it (sessions.ts).

/**
 * `sql`, an expression that is text, the way a version is kept: no blanks
 * around it, and no more than 64 characters. For what is asked for too, so
 * that it is found as it is kept. What this gives is in a migration that
 * has shipped: it stays as it is, and a new rule is a new migration.
 */
export function asKeptVersion(sql: string): string {
  // The vertical tab by its number: Postgres 16 reads `\v` as the letter.
  const blanks = String.raw`E' \t\n\r\f\x0b'`;
  return `btrim(left(btrim(${sql}, ${blanks}), 64), ${blanks})`;
}
