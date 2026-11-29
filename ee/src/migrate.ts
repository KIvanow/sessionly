import { rowLevelSecurity, runMigrations, toApp, type Db, type Migrations } from "@sessionly/server";

// Tables of the Business / Enterprise features, tracked apart from the core's migrations.
// Add to the end; never edit an entry that has shipped.
const MIGRATIONS: string[] = [
  `CREATE TABLE ee_licenses (
     id           text PRIMARY KEY,
     org          text NOT NULL,
     raw          text NOT NULL,
     expires_at   timestamptz NOT NULL,
     installed_by text NOT NULL,
     installed_at timestamptz NOT NULL
   )`,
  // One row: what the organisation asks uploads to contain.
  `CREATE TABLE ee_content_policy (
     id         integer PRIMARY KEY CHECK (id = 1),
     content    text NOT NULL,
     updated_by text NOT NULL,
     updated_at timestamptz NOT NULL
   )`,
  // Both belong to an organisation, like everything else. What was there is
  // the one organisation's of a self-hosted install.
  `ALTER TABLE ee_licenses ADD COLUMN org_id text NOT NULL DEFAULT 'default' REFERENCES orgs ON DELETE CASCADE`,
  `ALTER TABLE ee_licenses ALTER COLUMN org_id DROP DEFAULT`,
  `ALTER TABLE ee_licenses DROP CONSTRAINT ee_licenses_pkey`,
  `ALTER TABLE ee_licenses ADD PRIMARY KEY (org_id, id)`,
  `ALTER TABLE ee_content_policy ADD COLUMN org_id text NOT NULL DEFAULT 'default' REFERENCES orgs ON DELETE CASCADE`,
  `ALTER TABLE ee_content_policy ALTER COLUMN org_id DROP DEFAULT`,
  `ALTER TABLE ee_content_policy DROP CONSTRAINT ee_content_policy_pkey`,
  // The one row had id 1; now there is one row per organisation.
  `ALTER TABLE ee_content_policy DROP COLUMN id`,
  `ALTER TABLE ee_content_policy ADD PRIMARY KEY (org_id)`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON ee_licenses, ee_content_policy`),
  ...rowLevelSecurity("ee_licenses"),
  ...rowLevelSecurity("ee_content_policy"),
  // What the organisation sets for every repository's Action (outcome_policy): null is each repository's own.
  `CREATE TABLE ee_outcome_policy (
     org_id     text PRIMARY KEY REFERENCES orgs ON DELETE CASCADE,
     fix_words  jsonb,
     bug_labels jsonb,
     ci_ignore  jsonb,
     ci_only    jsonb,
     updated_by text NOT NULL,
     updated_at timestamptz NOT NULL
   )`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON ee_outcome_policy`),
  ...rowLevelSecurity("ee_outcome_policy"),
  // Where to tell the organisation of what came of agent-written pull requests (outcome_alerts):
  // a URL, the secret its deliveries are signed with, which events, and since when of each.
  `CREATE TABLE ee_outcome_alert_hooks (
     org_id        text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     id            text NOT NULL,
     url           text NOT NULL,
     secret        text NOT NULL,
     events        jsonb NOT NULL,
     events_since  jsonb NOT NULL,
     fix_count     integer NOT NULL DEFAULT 3 CHECK (fix_count BETWEEN 1 AND 100),
     likely_only   boolean NOT NULL DEFAULT false,
     created_by    text NOT NULL,
     created_at    timestamptz NOT NULL,
     updated_by    text NOT NULL,
     updated_at    timestamptz NOT NULL,
     disabled_at   timestamptz,
     failing_since timestamptz,
     last_failed_at timestamptz,
     PRIMARY KEY (org_id, id)
   )`,
  // Each event once a hook, whatever reads its rows again; and how its delivery went.
  `CREATE TABLE ee_outcome_alerts (
     org_id        text NOT NULL REFERENCES orgs ON DELETE CASCADE,
     hook_id       text NOT NULL,
     kind          text NOT NULL CHECK (kind IN ('revert', 'base_red', 'fixes', 'test')),
     repo          text NOT NULL,
     number        integer NOT NULL,
     sha           text NOT NULL,
     status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'dropped')),
     attempts      integer NOT NULL DEFAULT 0,
     next_at       timestamptz NOT NULL,
     claimed_until timestamptz,
     claimed_by    text,
     last_status   integer,
     last_error    text,
     created_at    timestamptz NOT NULL,
     finished_at   timestamptz,
     PRIMARY KEY (org_id, hook_id, kind, repo, number, sha),
     FOREIGN KEY (org_id, hook_id) REFERENCES ee_outcome_alert_hooks ON DELETE CASCADE
   )`,
  `CREATE INDEX ee_outcome_alerts_due ON ee_outcome_alerts (org_id, next_at) WHERE status = 'pending'`,
  // Up to when the events of an organisation were looked for.
  `CREATE TABLE ee_outcome_alert_scans (
     org_id     text PRIMARY KEY REFERENCES orgs ON DELETE CASCADE,
     scanned_at timestamptz NOT NULL,
     held_since timestamptz
   )`,
  toApp(`SELECT, INSERT, UPDATE, DELETE ON ee_outcome_alert_hooks, ee_outcome_alerts, ee_outcome_alert_scans`),
  ...rowLevelSecurity("ee_outcome_alert_hooks"),
  ...rowLevelSecurity("ee_outcome_alerts"),
  ...rowLevelSecurity("ee_outcome_alert_scans"),
];

/** What the server is started with: it runs these after its own. */
export const EE_MIGRATIONS: Migrations = { table: "migrations_ee", list: MIGRATIONS };

/**
 * The same, on a database a test opened. `upTo` stops short of the newest
 * entries: how a test gets the tables as an older server left them.
 */
export async function migrateEe(db: Db, upTo?: number): Promise<void> {
  await runMigrations(db, EE_MIGRATIONS.table, MIGRATIONS.slice(0, upTo));
}

/** Where the entries that brought organisations begin. */
export const FIRST_EE_ORG_MIGRATION = MIGRATIONS.findIndex((sql) => sql.includes("ee_licenses ADD COLUMN org_id"));
