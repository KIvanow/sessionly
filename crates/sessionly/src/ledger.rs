//! The local ledger: normalized sessions in SQLite at `~/.sessionly/ledger.db`.
//!
//! Each row keeps the full session record as JSON plus the columns needed to
//! list, filter and aggregate without parsing it. The ledger is derived data:
//! it can be deleted and rebuilt with `sessionly sync --force` from the raw
//! capture and the saved transcript facts.

use std::collections::BTreeSet;
use std::path::Path;

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use rusqlite::types::Value as Sql;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row as SqlRow};
use serde::Serialize;

use crate::rewrite::{FileLines, CHECKPOINTS, REWRITTEN_BELOW};
use crate::session::{OutcomeCheckpoint, RewriteCheckpoint, Session};

/// Bump to change the table layout; older ledgers are rebuilt on open.
const DB_VERSION: i64 = 6;

const TABLES: &str = "
CREATE TABLE sessions (
    session_id       TEXT PRIMARY KEY,
    source           TEXT NOT NULL,
    schema_version   INTEGER NOT NULL,
    built_with       TEXT NOT NULL,
    started_at       TEXT,
    ended_at         TEXT,
    duration_ms      INTEGER,
    active_ms        INTEGER NOT NULL,
    cwd              TEXT,
    repo_root        TEXT,
    repo_remote      TEXT,
    branch           TEXT,
    user_name        TEXT,
    user_email       TEXT,
    title            TEXT,
    first_prompt     TEXT,
    models           TEXT NOT NULL,
    primary_model    TEXT,
    cost_usd         REAL,
    cost_source      TEXT,
    input_tokens     INTEGER NOT NULL,
    output_tokens    INTEGER NOT NULL,
    prompts          INTEGER NOT NULL,
    tool_calls       INTEGER NOT NULL,
    tool_failures    INTEGER NOT NULL,
    files_changed    INTEGER NOT NULL,
    lines_added      INTEGER NOT NULL,
    lines_removed    INTEGER NOT NULL,
    reviews          INTEGER NOT NULL,
    search_text      TEXT NOT NULL,
    record           TEXT NOT NULL,
    raw_bytes        INTEGER NOT NULL,
    transcript_path  TEXT,
    transcript_bytes INTEGER NOT NULL,
    synced_at        TEXT NOT NULL
);
CREATE INDEX sessions_started ON sessions(started_at);
CREATE TABLE session_files (
    session_id    TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    path          TEXT NOT NULL,
    reads         INTEGER NOT NULL,
    writes        INTEGER NOT NULL,
    created       INTEGER NOT NULL,
    lines_added   INTEGER NOT NULL,
    lines_removed INTEGER NOT NULL,
    -- hashes of the lines the agent added (8 bytes each), for the rewrite rate
    added_hashes  BLOB,
    -- which model wrote them: JSON [[model or null, count], ...], in the
    -- order of the hashes
    added_models  TEXT,
    PRIMARY KEY (session_id, path)
);
CREATE INDEX session_files_path ON session_files(path);
-- Latest rewrite measurement per changed file. Not tied to the session row,
-- so it survives a session being rebuilt.
CREATE TABLE rewrite (
    session_id  TEXT NOT NULL,
    path        TEXT NOT NULL,
    added       INTEGER NOT NULL,
    surviving   INTEGER NOT NULL,
    file_exists INTEGER NOT NULL,
    branch      TEXT,
    head        TEXT,
    measured_at TEXT NOT NULL,
    PRIMARY KEY (session_id, path)
);
-- What each server was last sent for a session. Losing this table only
-- means everything is sent again, which a server treats as a replacement.
CREATE TABLE uploads (
    session_id  TEXT NOT NULL,
    server      TEXT NOT NULL,
    hash        TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    PRIMARY KEY (session_id, server)
);
";

/// What this machine last learned from each server. Made on open if it is
/// missing, so that adding it rebuilt no ledger (which would send every
/// session again). Losing it only means asking a server once more.
const SERVERS: &str = "
CREATE TABLE IF NOT EXISTS servers (
    server        TEXT PRIMARY KEY,
    -- how many times its person had allowed a repository again, when this
    -- machine last compared what it sent with what the server has
    allowed_again INTEGER NOT NULL
);
";

/// Sessions that were uploaded and are sessions no more (`Ledger::remove`):
/// each server that has one is still to be told, once it has the session
/// that one is part of now (`part_of`). Made apart from the tables above,
/// which a ledger of an earlier version has without it.
const WITHDRAWALS: &str = "
CREATE TABLE IF NOT EXISTS withdrawals (
    session_id TEXT NOT NULL,
    server     TEXT NOT NULL,
    source     TEXT NOT NULL,
    part_of    TEXT NOT NULL,
    PRIMARY KEY (session_id, server)
);
";

/// The rule a rewrite checkpoint's lines are measured by. 2 (0.14.0): only
/// the files of the session's repository, as each is now in its checkout.
/// 1: every file the session changed, outside files and worktree copies
/// that have gone too.
const REWRITE_BASIS: i64 = 2;

/// The rewrite measurement of a session as it was at fixed ages after it
/// ended (`rewrite::CHECKPOINTS`). A row is written once and never changed:
/// what was there on day 7 cannot be measured again on day 8. Made apart from
/// the tables above, so that a change to their layout, which drops them,
/// leaves these. Each says which end of the session its age was counted
/// from: one of another end is of a session that went on since, or whose
/// end was read again, and goes. `checkpoints_since` is when this ledger began keeping them:
/// an age a session reached before that was not measured then, and is not
/// made up later. `basis` is the rule the lines were measured by
/// (`REWRITE_BASIS`): a row of an older one is kept, so that its age is not
/// measured again, and is never read.
const CHECKPOINT_TABLES: &str = "
CREATE TABLE IF NOT EXISTS rewrite_checkpoints (
    session_id  TEXT NOT NULL,
    checkpoint  TEXT NOT NULL CHECK (checkpoint IN ('1d', '7d', '30d')),
    added       INTEGER NOT NULL,
    surviving   INTEGER NOT NULL,
    measured_at TEXT NOT NULL,
    -- how long after the session ended it was measured: the age, or more
    age_seconds INTEGER NOT NULL,
    -- when the session had ended, as the age was counted
    ended_at    TEXT NOT NULL,
    basis       INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (session_id, checkpoint)
);
CREATE TABLE IF NOT EXISTS checkpoints_since (
    only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
    since    TEXT NOT NULL
);
";

/// The other worktrees of its repository each session's paths are in (see
/// `worktrees`), built from what was kept beside its capture: by the
/// worktree's top, as its paths name it, and the repository's common git
/// directory: a path may have been a worktree of more than one. A
/// session's go with it.
const WORKTREE_TABLES: &str = "
CREATE TABLE IF NOT EXISTS session_worktrees (
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    top        TEXT NOT NULL,
    repo       TEXT NOT NULL,
    PRIMARY KEY (session_id, top, repo)
);
";

/// What later commits did to each session's lines (see `outcomes`). Kept
/// apart from the tables above, like the checkpoints: history is read again
/// only when an age needs it. `outcome_events` are the commits that touched a
/// session, for this machine only (their SHAs and subjects are never
/// uploaded); `outcome_checkpoints` the counts at fixed ages, written once;
/// `outcome_scans` how far each session's history has been read, counted
/// from the end it had then; `outcome_repos` the repository each worktree a
/// session ran in is of, noted while it is there, so that the history can be
/// read from another worktree of it once it is removed (or when git could
/// not say, so that it is not asked again on every sync).
const OUTCOME_TABLES: &str = "
CREATE TABLE IF NOT EXISTS outcome_events (
    session_id  TEXT NOT NULL,
    sha         TEXT NOT NULL,
    -- committer date
    at          TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('fix', 'revert', 'rework')),
    -- JSON array of signal ids
    signals     TEXT NOT NULL,
    -- the session's lines it removed, shared lines split among their sessions
    lines       REAL NOT NULL,
    -- the copies of them the session held
    copies      REAL NOT NULL,
    -- copies / all tracked lines the commit removed (fixes only)
    strength    REAL NOT NULL,
    -- when a later commit reverted this revert
    relanded_at TEXT,
    subject     TEXT NOT NULL,
    -- the agent session whose own commit it was, and its agent
    by_session  TEXT,
    by_source   TEXT,
    PRIMARY KEY (session_id, sha)
);
CREATE TABLE IF NOT EXISTS outcome_checkpoints (
    session_id         TEXT NOT NULL,
    checkpoint         TEXT NOT NULL CHECK (checkpoint IN ('1d', '7d', '30d')),
    lines_tracked      INTEGER NOT NULL,
    fix_commits        INTEGER NOT NULL,
    likely_fix_commits INTEGER NOT NULL,
    lines_fixed        REAL NOT NULL,
    rework_commits     INTEGER NOT NULL,
    lines_reworked     REAL NOT NULL,
    revert_commits     INTEGER NOT NULL,
    lines_reverted     REAL NOT NULL,
    relanded           INTEGER NOT NULL,
    computed_at        TEXT NOT NULL,
    age_seconds        INTEGER NOT NULL,
    ended_at           TEXT NOT NULL,
    late               INTEGER NOT NULL,
    scope              TEXT NOT NULL,
    -- JSON array of OutcomeBy
    by_agent           TEXT NOT NULL DEFAULT '[]',
    -- null from a build that did not note them
    lines_landed       INTEGER,
    PRIMARY KEY (session_id, checkpoint)
);
CREATE TABLE IF NOT EXISTS outcome_scans (
    session_id    TEXT PRIMARY KEY,
    ended_at      TEXT NOT NULL,
    -- history was read up to here; null while it never could be
    scanned_until TEXT,
    tried_at      TEXT NOT NULL,
    scope         TEXT NOT NULL,
    -- readings that failed since the last that did
    failures      INTEGER NOT NULL DEFAULT 0,
    -- the session's lines in repositories the last reading read; null from
    -- a build that did not note them
    lines_tracked INTEGER,
    -- of those, the most a commit in the history read had landed; null from
    -- a build that did not note them
    lines_landed  INTEGER
);
CREATE TABLE IF NOT EXISTS outcome_repos (
    -- a worktree's top, as sessions name it
    root       TEXT PRIMARY KEY,
    -- its repository's common git directory, as git last said it; empty
    -- when git never did
    common_dir TEXT NOT NULL,
    -- when git last could not say; null when it did since
    failed_at  TEXT,
    -- whether that was for taking too long
    timed_out  INTEGER NOT NULL DEFAULT 0
);
";

/// What a sync found of a worktree: the repository it is of (its common
/// git directory), or when git could not say, and whether that was for
/// taking too long.
#[derive(Debug, Clone, PartialEq)]
pub enum OutcomeRepo {
    Found(String),
    Failed { at: DateTime<Utc>, timed_out: bool },
}

/// What is noted of a worktree: the repository git last said it is of, which
/// a failure since does not take back (the repository away for a while, the
/// worktree removed after), and when git last could not say, and whether
/// that was for taking too long.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NotedRepo {
    pub common_dir: Option<String>,
    pub failed: Option<(DateTime<Utc>, bool)>,
}

/// A session whose lines later commits may have touched.
#[derive(Debug, Clone)]
pub struct OutcomeTarget {
    pub session_id: String,
    /// Its agent.
    pub source: String,
    pub started_at: DateTime<Utc>,
    pub ended_at: DateTime<Utc>,
    /// Repository root, or the session's working directory.
    pub base: Option<String>,
    /// The repository root it recorded, if any.
    pub repo: Option<String>,
    /// Its changed files with the lines added, as hashes.
    pub files: Vec<(String, Vec<u64>)>,
    pub scanned_until: Option<DateTime<Utc>>,
    pub tried_at: Option<DateTime<Utc>>,
    pub scope: Option<String>,
    /// Readings that failed since the last that did.
    pub failures: u32,
    /// Its lines in the repositories the last reading read, if it noted them.
    pub tracked: Option<u64>,
    /// Of those, the most a commit in the history read had landed, if it noted them.
    pub landed: Option<u64>,
    /// The ages already counted.
    pub kept: Vec<String>,
}

/// What reading a session's history found, to be stored: its events and
/// which refs were read, or none when it could not be read. Kept only while
/// the session still has the end it was read for.
#[derive(Debug)]
pub struct OutcomeScan {
    pub session_id: String,
    pub ended_at: DateTime<Utc>,
    /// The events, how many of its lines a commit landed, and which refs were read.
    pub read: Option<(Vec<OutcomeEvent>, u64, String)>,
    /// Its lines in the repositories read.
    pub tracked: u64,
}

/// A commit that touched a session's lines.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OutcomeEvent {
    pub session_id: String,
    pub sha: String,
    pub at: DateTime<Utc>,
    /// `fix`, `revert` or `rework`.
    pub kind: String,
    pub signals: Vec<String>,
    pub lines: f64,
    pub copies: f64,
    pub strength: f64,
    pub relanded_at: Option<DateTime<Utc>>,
    pub subject: String,
    /// The agent session it was the own commit of, if one on this machine,
    /// and that session's agent.
    pub by_session: Option<String>,
    pub by_source: Option<String>,
}

fn time(text: Option<String>) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(&text?)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

/// A session a server has that is a session no more.
#[derive(Debug, PartialEq)]
pub struct Withdrawal {
    pub session_id: String,
    /// The agent it was of.
    pub source: String,
    /// The session that holds its work now.
    pub part_of: String,
}

/// Per-session rewrite totals, joined into listings.
const REWRITE_TOTALS: &str = "
    (SELECT session_id,
            count(*) AS rw_files,
            sum(surviving * 1.0 / added < ?1) AS rw_rewritten,
            sum(added) AS rw_added,
            sum(surviving) AS rw_surviving,
            max(measured_at) AS rw_measured_at
     FROM rewrite WHERE added > 0 GROUP BY session_id) r";

/// Per-session outcome flags, joined into the summary: whether its 7- and
/// 30-day counts are kept, it was changed by a fix by day 7, reverted (and
/// not relanded) by day 30.
const OUTCOME_TOTALS: &str = "
    (SELECT session_id,
            max(checkpoint = '7d') AS o_7d,
            max(checkpoint = '7d' AND fix_commits > 0) AS o_fixed_7d,
            max(checkpoint = '30d') AS o_30d,
            max(checkpoint = '30d' AND revert_commits > 0 AND NOT relanded) AS o_reverted_30d
     FROM outcome_checkpoints GROUP BY session_id) o";

/// Give the shell calls of `session` that have no answer the one `other`
/// has for the same call, unless a hook changed the command in between.
fn keep_answers(session: &mut Session, other: &Session) {
    let kept: std::collections::HashMap<&str, (&crate::session::Activity, Option<&str>)> = other
        .tool_calls
        .iter()
        .filter_map(|call| {
            Some((
                call.tool_use_id.as_str(),
                (call.activity.as_ref()?, call.retry_key.as_deref()),
            ))
        })
        .collect();
    for call in session
        .tool_calls
        .iter_mut()
        .filter(|c| c.activity.is_none())
    {
        call.activity = kept
            .get(call.tool_use_id.as_str())
            .filter(|(_, key)| !matches!((key, call.retry_key.as_deref()), (Some(a), Some(b)) if *a != b))
            .map(|(a, _)| (*a).clone());
    }
}

/// A session as it is kept, and when it was: what a sync rebuilding it
/// starts from (`Ledger::kept`).
pub struct Kept {
    /// None for a record that cannot be read.
    pub session: Option<Session>,
    pub synced_at: String,
}

/// What a stored session was built from, used to skip unchanged sessions.
#[derive(Debug, Clone, PartialEq)]
pub struct Fingerprint {
    /// Collector and price-table version that built the record.
    pub built_with: String,
    pub raw_bytes: u64,
    pub transcript_path: Option<String>,
    pub transcript_bytes: u64,
}

/// A changed file whose surviving lines can be measured.
pub struct RewriteTarget {
    pub session_id: String,
    /// Repository root, or the session's working directory.
    pub base: Option<String>,
    /// The session's repository root, and where it ran.
    pub repo_root: Option<String>,
    pub cwd: Option<String>,
    pub path: String,
    pub hashes: Vec<u64>,
}

/// One file's measurement, as stored.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RewriteRow {
    pub session_id: String,
    pub path: String,
    /// Tracked lines the agent added.
    pub added: u64,
    /// How many of them are in the file now.
    pub surviving: u64,
    pub file_exists: bool,
    /// Branch and commit checked out when measured.
    pub branch: Option<String>,
    pub head: Option<String>,
}

/// Rewrite totals over a set of files.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Rewrite {
    pub files_measured: u64,
    /// Files where less than half of the agent's lines survive.
    pub files_rewritten: u64,
    pub lines_added: u64,
    pub lines_surviving: u64,
}

impl Rewrite {
    /// Share of measured files that were rewritten.
    pub fn rate(&self) -> Option<f64> {
        (self.files_measured > 0)
            .then_some(self.files_rewritten as f64 / self.files_measured as f64)
    }

    /// Share of the agent's lines that are still there.
    pub fn line_survival(&self) -> Option<f64> {
        (self.lines_added > 0).then_some(self.lines_surviving as f64 / self.lines_added as f64)
    }
}

/// Which sessions to list or aggregate. Text filters match substrings,
/// ignoring case.
#[derive(Debug, Default, Clone)]
pub struct Filter {
    /// The agent: claude-code, cursor, grok, codex or opencode.
    pub tool: Option<String>,
    pub repo: Option<String>,
    pub user: Option<String>,
    pub model: Option<String>,
    /// A changed or read file path.
    pub file: Option<String>,
    /// Prompt previews, title, command summaries and file paths.
    pub text: Option<String>,
    pub since: Option<DateTime<Utc>>,
    pub until: Option<DateTime<Utc>>,
    pub min_cost: Option<f64>,
}

/// One line of `sessionly list`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Listed {
    pub session_id: String,
    /// The agent the session ran in.
    pub source: String,
    pub started_at: Option<String>,
    pub duration_ms: Option<i64>,
    pub active_ms: i64,
    pub cost_usd: Option<f64>,
    pub cost_source: Option<String>,
    pub models: String,
    pub prompts: u64,
    pub tool_calls: u64,
    pub tool_failures: u64,
    pub files_changed: u64,
    pub lines_added: u64,
    pub lines_removed: u64,
    /// Review runs (`/code-review` and the like).
    pub reviews: u64,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub user: Option<String>,
    pub title: Option<String>,
    pub first_prompt: Option<String>,
    pub rewrite: Rewrite,
    pub rewrite_measured_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, clap::ValueEnum)]
pub enum GroupBy {
    /// The agent: Claude Code, Cursor, Grok, Codex, OpenCode
    Tool,
    User,
    Repo,
    Model,
    Day,
}

/// One line of `sessionly summary`.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Group {
    pub key: String,
    pub sessions: u64,
    pub cost_usd: f64,
    /// Sessions with no cost figure; `cost_usd` leaves them out.
    pub sessions_without_cost: u64,
    pub active_ms: i64,
    pub prompts: u64,
    pub tool_calls: u64,
    pub tool_failures: u64,
    pub files_changed: u64,
    pub lines_added: u64,
    pub lines_removed: u64,
    pub reviews: u64,
    pub rewrite: Rewrite,
    pub outcomes: Outcomes,
}

/// What later commits did, over a group of sessions (see `outcomes`).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Outcomes {
    /// Sessions whose 7-day count is kept.
    pub reached_7d: u64,
    /// Of those, the ones changed by a fix by then.
    pub fixed_7d: u64,
    /// Sessions whose 30-day count is kept.
    pub reached_30d: u64,
    /// Of those, the ones reverted by then and not relanded.
    pub reverted_30d: u64,
}

fn rewrite_from(row: &SqlRow, first: usize) -> rusqlite::Result<Rewrite> {
    let n = |i: usize| -> rusqlite::Result<u64> {
        Ok(row.get::<_, Option<u64>>(first + i)?.unwrap_or(0))
    };
    Ok(Rewrite {
        files_measured: n(0)?,
        files_rewritten: n(1)?,
        lines_added: n(2)?,
        lines_surviving: n(3)?,
    })
}

fn like(text: &str) -> Sql {
    let escaped = text
        .to_lowercase()
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    Sql::Text(format!("%{escaped}%"))
}

impl Filter {
    /// SQL conditions on `sessions s` and their parameters, numbered from `?2`
    /// (`?1` is the rewrite threshold).
    fn sql(&self) -> (String, Vec<Sql>) {
        let mut conditions: Vec<String> = Vec::new();
        let mut values: Vec<Sql> = vec![Sql::Real(REWRITTEN_BELOW)];
        let mut bind = |value: Sql| {
            values.push(value);
            format!("?{}", values.len())
        };
        if let Some(tool) = &self.tool {
            let p = bind(like(tool));
            conditions.push(format!("lower(s.source) LIKE {p} ESCAPE '\\'"));
        }
        if let Some(repo) = &self.repo {
            let p = bind(like(repo));
            conditions.push(format!(
                "lower(coalesce(s.repo_remote, '') || ' ' || coalesce(s.repo_root, s.cwd, '')) LIKE {p} ESCAPE '\\'"
            ));
        }
        if let Some(user) = &self.user {
            let p = bind(like(user));
            conditions.push(format!(
                "lower(coalesce(s.user_name, '') || ' ' || coalesce(s.user_email, '')) LIKE {p} ESCAPE '\\'"
            ));
        }
        if let Some(model) = &self.model {
            let p = bind(like(model));
            conditions.push(format!("lower(s.models) LIKE {p} ESCAPE '\\'"));
        }
        if let Some(file) = &self.file {
            let p = bind(like(file));
            conditions.push(format!(
                "EXISTS (SELECT 1 FROM session_files f WHERE f.session_id = s.session_id \
                 AND lower(f.path) LIKE {p} ESCAPE '\\')"
            ));
        }
        if let Some(text) = &self.text {
            let p = bind(like(text));
            conditions.push(format!("s.search_text LIKE {p} ESCAPE '\\'"));
        }
        if let Some(since) = self.since {
            let p = bind(Sql::Text(since.to_rfc3339()));
            conditions.push(format!("s.started_at >= {p}"));
        }
        if let Some(until) = self.until {
            let p = bind(Sql::Text(until.to_rfc3339()));
            conditions.push(format!("s.started_at < {p}"));
        }
        if let Some(min_cost) = self.min_cost {
            let p = bind(Sql::Real(min_cost));
            conditions.push(format!("s.cost_usd >= {p}"));
        }
        let clause = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };
        (clause, values)
    }
}

/// Lower-cased text a session can be found by.
fn search_text(s: &Session) -> String {
    let mut parts: Vec<&str> = Vec::new();
    parts.extend(s.title.as_deref());
    parts.extend(s.prompts.iter().map(|p| p.text.preview.as_str()));
    parts.extend(
        s.tool_calls
            .iter()
            .filter_map(|c| c.input_summary.as_deref()),
    );
    parts.extend(s.files.iter().map(|f| f.path.as_str()));
    parts.extend(s.subagents.iter().filter_map(|a| a.description.as_deref()));
    parts.join("\n").to_lowercase()
}

pub struct Ledger {
    conn: Connection,
}

impl Ledger {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            crate::paths::create_private_dir(dir)?;
        }
        let mut conn =
            Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        conn.busy_timeout(std::time::Duration::from_secs(10))?;
        conn.pragma_update(None, "foreign_keys", true)?;
        // Create or rebuild the tables in one transaction, so two processes
        // opening a new ledger at the same time don't trip over each other.
        // The ledger is derived data: a layout change drops it and the next
        // sync rebuilds it from the raw capture and the saved transcript facts.
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version != DB_VERSION {
            tx.execute_batch(
                "DROP TABLE IF EXISTS uploads; DROP TABLE IF EXISTS rewrite;
                 DROP TABLE IF EXISTS session_files; DROP TABLE IF EXISTS sessions;",
            )?;
            tx.execute_batch(TABLES)?;
            tx.pragma_update(None, "user_version", DB_VERSION)?;
        }
        tx.execute_batch(SERVERS)?;
        tx.execute_batch(WITHDRAWALS)?;
        // A build from before `part_of` made the table without it. What it
        // noted is kept, as part of a session nobody can name any more.
        let knows_part_of = tx
            .prepare("SELECT 1 FROM pragma_table_info('withdrawals') WHERE name = 'part_of'")?
            .exists([])?;
        if !knows_part_of {
            tx.execute_batch(
                "ALTER TABLE withdrawals ADD COLUMN part_of TEXT NOT NULL DEFAULT ''",
            )?;
        }
        tx.execute_batch(CHECKPOINT_TABLES)?;
        tx.execute_batch(OUTCOME_TABLES)?;
        tx.execute_batch(WORKTREE_TABLES)?;
        // A build from before the agent of a later commit was noted.
        for (table, column, kind) in [
            // checkpoints kept before it were measured by the first rule
            ("rewrite_checkpoints", "basis", "INTEGER NOT NULL DEFAULT 1"),
            ("outcome_events", "by_session", "TEXT"),
            ("outcome_events", "by_source", "TEXT"),
            (
                "outcome_checkpoints",
                "by_agent",
                "TEXT NOT NULL DEFAULT '[]'",
            ),
            ("outcome_scans", "failures", "INTEGER NOT NULL DEFAULT 0"),
            ("outcome_scans", "lines_tracked", "INTEGER"),
            ("outcome_scans", "lines_landed", "INTEGER"),
            ("outcome_checkpoints", "lines_landed", "INTEGER"),
            ("outcome_repos", "failed_at", "TEXT"),
            ("outcome_repos", "timed_out", "INTEGER NOT NULL DEFAULT 0"),
        ] {
            let knows = tx
                .prepare(&format!(
                    "SELECT 1 FROM pragma_table_info('{table}') WHERE name = '{column}'"
                ))?
                .exists([])?;
            if !knows {
                tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {kind}"))?;
            }
        }
        tx.execute(
            "INSERT OR IGNORE INTO checkpoints_since VALUES (1, ?1)",
            [Utc::now().to_rfc3339()],
        )?;
        tx.commit()?;
        Ok(Ledger { conn })
    }

    /// What a stored session is called.
    pub fn title(&self, session_id: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT title FROM sessions WHERE session_id = ?1",
                [session_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten())
    }

    pub fn fingerprint(&self, session_id: &str) -> Result<Option<Fingerprint>> {
        Ok(self
            .conn
            .query_row(
                "SELECT built_with, raw_bytes, transcript_path, transcript_bytes
                 FROM sessions WHERE session_id = ?1",
                [session_id],
                |r| {
                    Ok(Fingerprint {
                        built_with: r.get(0)?,
                        raw_bytes: r.get(1)?,
                        transcript_path: r.get(2)?,
                        transcript_bytes: r.get(3)?,
                    })
                },
            )
            .optional()?)
    }

    /// Insert or replace a session, its file rows, and the hashes of the lines
    /// the agent added to each file.
    #[cfg(test)]
    pub fn upsert(
        &mut self,
        s: &Session,
        built_from: &Fingerprint,
        added_lines: &[FileLines],
    ) -> Result<()> {
        self.upsert_with(s, built_from, added_lines, &BTreeSet::new())
    }

    /// `upsert`, with the other worktrees of its repository its paths are
    /// in (see `worktrees`).
    #[cfg(test)]
    pub fn upsert_with(
        &mut self,
        s: &Session,
        built_from: &Fingerprint,
        added_lines: &[FileLines],
        worktrees: &BTreeSet<crate::worktrees::Top>,
    ) -> Result<()> {
        self.write(s, built_from, added_lines, worktrees, None)
            .map(|_| ())
    }

    /// `upsert_with`, unless the session was stored again since it was read
    /// as `read` (None: it was not there) from as much of its capture as
    /// this or more: another sync built it meanwhile, while this one waited
    /// for the model, and what it stored is left. One built from less is
    /// replaced, keeping what it was told of its commands. False when left.
    pub fn upsert_unless_changed(
        &mut self,
        s: &Session,
        built_from: &Fingerprint,
        added_lines: &[FileLines],
        worktrees: &BTreeSet<crate::worktrees::Top>,
        read: Option<&Kept>,
    ) -> Result<bool> {
        self.write(
            s,
            built_from,
            added_lines,
            worktrees,
            Some(read.map(|kept| kept.synced_at.as_str())),
        )
    }

    fn write(
        &mut self,
        s: &Session,
        built_from: &Fingerprint,
        added_lines: &[FileLines],
        worktrees: &BTreeSet<crate::worktrees::Top>,
        unless_changed_since: Option<Option<&str>>,
    ) -> Result<bool> {
        // Taken for writing at once: what is checked below is still so when it is written.
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let merged;
        let mut s = s;
        if let Some(since) = unless_changed_since {
            let now: Option<(String, u64, u64, String)> = tx
                .query_row(
                    "SELECT synced_at, raw_bytes, transcript_bytes, record FROM sessions
                     WHERE session_id = ?1",
                    [&s.session_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            match now {
                Some((at, ..)) if Some(at.as_str()) == since => {}
                // Not there when read, and not there now.
                None if since.is_none() => {}
                // Taken away meanwhile: it stays away.
                None => return Ok(false),
                // Stored again meanwhile. The build from more of what was
                // captured is the newer: this one only if it is, and with what
                // the other was told of its commands.
                Some((_, raw, transcript, record)) => {
                    let newer =
                        built_from.raw_bytes > raw || built_from.transcript_bytes > transcript;
                    if !newer {
                        // What is stored is left, but for what this one was
                        // told of commands it has no answer for: a short sync
                        // (`list`) may have stored it first, unanswered.
                        if let Ok(mut stored) = serde_json::from_str::<Session>(&record) {
                            let answered = |s: &Session| {
                                s.tool_calls.iter().filter(|c| c.activity.is_some()).count()
                            };
                            let before = answered(&stored);
                            keep_answers(&mut stored, s);
                            if answered(&stored) > before {
                                tx.execute(
                                    "UPDATE sessions SET record = ?2 WHERE session_id = ?1",
                                    params![stored.session_id, serde_json::to_string(&stored)?],
                                )?;
                                tx.commit()?;
                            }
                        }
                        return Ok(false);
                    }
                    let mut own = s.clone();
                    if let Ok(other) = serde_json::from_str::<Session>(&record) {
                        keep_answers(&mut own, &other);
                    }
                    merged = own;
                    s = &merged;
                }
            }
        }
        tx.execute(
            "DELETE FROM sessions WHERE session_id = ?1",
            [&s.session_id],
        )?;
        let repo = s.repo.as_ref();
        let user = s.user.as_ref();
        tx.execute(
            "INSERT INTO sessions (
                session_id, source, schema_version, built_with, started_at, ended_at,
                duration_ms, active_ms, cwd, repo_root, repo_remote, branch, user_name,
                user_email, title, first_prompt, models, primary_model, cost_usd, cost_source,
                input_tokens, output_tokens, prompts, tool_calls, tool_failures, files_changed,
                lines_added, lines_removed, reviews, search_text, record, raw_bytes,
                transcript_path, transcript_bytes, synced_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17,
                ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34,
                ?35)",
            params![
                s.session_id,
                s.source,
                s.schema_version,
                built_from.built_with,
                s.started_at.map(|t| t.to_rfc3339()),
                s.ended_at.map(|t| t.to_rfc3339()),
                s.duration_ms,
                s.active_ms,
                s.cwd,
                repo.map(|r| &r.root),
                repo.and_then(|r| r.remote.as_ref()),
                repo.and_then(|r| r.branch.as_ref()),
                user.and_then(|u| u.name.as_ref()),
                user.and_then(|u| u.email.as_ref()),
                s.title,
                // The first one there is text of: a cloud agent's opening
                // prompt may never have reached a hook.
                s.prompts
                    .iter()
                    .map(|p| &p.text.preview)
                    .find(|text| !text.trim().is_empty()),
                s.models.join(","),
                s.models.first(),
                s.cost.as_ref().map(|c| c.total_usd),
                s.cost.as_ref().map(|c| c.source.as_str()),
                s.usage.iter().map(|u| u.input_tokens).sum::<u64>(),
                s.usage.iter().map(|u| u.output_tokens).sum::<u64>(),
                s.counts.prompts,
                s.counts.tool_calls,
                s.counts.tool_failures,
                s.counts.files_changed,
                s.counts.lines_added,
                s.counts.lines_removed,
                // The runs that are known: a list and a sum have no place for
                // "not known", which the record itself keeps.
                s.counts.reviews.unwrap_or(0),
                search_text(s),
                serde_json::to_string(s)?,
                built_from.raw_bytes,
                built_from.transcript_path,
                built_from.transcript_bytes,
                Utc::now().to_rfc3339(),
            ],
        )?;
        {
            let mut insert = tx
                .prepare("INSERT INTO session_files VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)")?;
            for f in &s.files {
                let lines = added_lines.iter().find(|lines| lines.path == f.path);
                let hashes: Option<Vec<u8>> =
                    lines.map(|l| l.hashes().flat_map(|h| h.to_le_bytes()).collect());
                let models: Option<String> = lines.map(|l| {
                    let runs: Vec<(&Option<String>, usize)> =
                        l.by_model.iter().map(|(m, h)| (m, h.len())).collect();
                    serde_json::to_string(&runs).expect("serializes")
                });
                insert.execute(params![
                    s.session_id,
                    f.path,
                    f.reads,
                    f.writes,
                    f.created,
                    f.lines_added,
                    f.lines_removed,
                    hashes,
                    models
                ])?;
            }
        }
        {
            let mut insert =
                tx.prepare("INSERT OR IGNORE INTO session_worktrees VALUES (?1, ?2, ?3)")?;
            for (top, repo) in worktrees {
                insert.execute(params![s.session_id, top, repo])?;
            }
        }
        // Measurements of files this session no longer lists are stale.
        tx.execute(
            "DELETE FROM rewrite WHERE session_id = ?1 AND path NOT IN
             (SELECT path FROM session_files WHERE session_id = ?1 AND added_hashes IS NOT NULL)",
            [&s.session_id],
        )?;
        // A checkpoint's age was counted from the end the session had then.
        // With another end (it was resumed, or more of it was read) that
        // age is not its age: its ages count from the end it has now.
        tx.execute(
            "DELETE FROM rewrite_checkpoints
             WHERE session_id = ?1 AND ended_at IS NOT ?2",
            params![s.session_id, s.ended_at.map(|t| t.to_rfc3339())],
        )?;
        // So do its outcomes, and what was read of its history: the commits
        // after its end are others now.
        tx.execute(
            "DELETE FROM outcome_checkpoints
             WHERE session_id = ?1 AND ended_at IS NOT ?2",
            params![s.session_id, s.ended_at.map(|t| t.to_rfc3339())],
        )?;
        tx.execute(
            "DELETE FROM outcome_events WHERE session_id IN
             (SELECT session_id FROM outcome_scans WHERE session_id = ?1 AND ended_at IS NOT ?2)",
            params![s.session_id, s.ended_at.map(|t| t.to_rfc3339())],
        )?;
        tx.execute(
            "DELETE FROM outcome_scans WHERE session_id = ?1 AND ended_at IS NOT ?2",
            params![s.session_id, s.ended_at.map(|t| t.to_rfc3339())],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// The session with exactly this id, as a sync looks for the one it is
    /// rebuilding: an id that others begin with is no reason to fail. A
    /// record that cannot be read is none (the rebuild replaces it); a
    /// ledger that cannot be read is an error.
    pub fn kept(&self, session_id: &str) -> Result<Option<Kept>> {
        let row: Option<(String, String)> = self
            .conn
            .query_row(
                "SELECT record, synced_at FROM sessions WHERE session_id = ?1",
                [session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(row.map(|(record, synced_at)| Kept {
            session: serde_json::from_str(&record).ok(),
            synced_at,
        }))
    }

    /// Look a session up by id or unique id prefix.
    pub fn get(&self, id_or_prefix: &str) -> Result<Option<Session>> {
        let mut query = self.conn.prepare(
            "SELECT session_id, record FROM sessions
             WHERE substr(session_id, 1, length(?1)) = ?1 ORDER BY session_id LIMIT 6",
        )?;
        let rows: Vec<(String, String)> = query
            .query_map([id_or_prefix], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let record = match rows.as_slice() {
            [] => return Ok(None),
            [(_, record)] => record,
            many => match many.iter().find(|(id, _)| id == id_or_prefix) {
                Some((_, record)) => record,
                None => bail!(
                    "\"{id_or_prefix}\" matches several sessions: {}",
                    many.iter()
                        .map(|(id, _)| id.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            },
        };
        Ok(Some(serde_json::from_str(record)?))
    }

    /// All session ids, oldest first.
    pub fn session_ids(&self) -> Result<Vec<String>> {
        let mut query = self
            .conn
            .prepare("SELECT session_id FROM sessions ORDER BY started_at, session_id")?;
        let ids = query
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(ids)
    }

    /// Hash of what `server` was last sent for a session.
    pub fn uploaded_hash(&self, session_id: &str, server: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT hash FROM uploads WHERE session_id = ?1 AND server = ?2",
                [session_id, server],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn mark_uploaded(&mut self, session_id: &str, server: &str, hash: &str) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO uploads VALUES (?1, ?2, ?3, ?4)",
            params![session_id, server, hash, Utc::now().to_rfc3339()],
        )?;
        // It is a session again: the server is to keep it.
        self.withdrawn(session_id, server)?;
        Ok(())
    }

    /// The sessions `server` has that are sessions no more.
    pub fn withdrawals(&self, server: &str) -> Result<Vec<Withdrawal>> {
        let mut query = self.conn.prepare(
            "SELECT session_id, source, part_of FROM withdrawals
             WHERE server = ?1 ORDER BY session_id",
        )?;
        let rows = query
            .query_map([server], |r| {
                Ok(Withdrawal {
                    session_id: r.get(0)?,
                    source: r.get(1)?,
                    part_of: r.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// `server` no longer has the session, or is not to be told after all.
    pub fn withdrawn(&mut self, session_id: &str, server: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM withdrawals WHERE session_id = ?1 AND server = ?2",
            [session_id, server],
        )?;
        Ok(())
    }

    /// Forget that `server` was sent a session. Called when the server does
    /// not have it: it refused it, or deleted it when its repository was
    /// stopped. An upload after the repository is allowed again sends it.
    pub fn forget_upload(&mut self, session_id: &str, server: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM uploads WHERE session_id = ?1 AND server = ?2",
            [session_id, server],
        )?;
        Ok(())
    }

    /// How many times `server` said a repository had been allowed again,
    /// when this machine last compared what it sent with what is there.
    pub fn allowed_again_seen(&self, server: &str) -> Result<u64> {
        Ok(self
            .conn
            .query_row(
                "SELECT allowed_again FROM servers WHERE server = ?1",
                [server],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0))
    }

    pub fn saw_allowed_again(&mut self, server: &str, times: u64) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO servers VALUES (?1, ?2)",
            params![server, times],
        )?;
        Ok(())
    }

    /// Remove every session whose id is not in `keep`, with its files and
    /// measurements. Returns how many were removed.
    pub fn retain(&mut self, keep: &[String]) -> Result<u64> {
        let tx = self.conn.transaction()?;
        tx.execute_batch("CREATE TEMP TABLE keep (session_id TEXT PRIMARY KEY)")?;
        {
            let mut insert = tx.prepare("INSERT OR IGNORE INTO keep VALUES (?1)")?;
            for id in keep {
                insert.execute([id])?;
            }
        }
        let gone = "session_id NOT IN (SELECT session_id FROM keep)";
        tx.execute(&format!("DELETE FROM rewrite WHERE {gone}"), [])?;
        tx.execute(&format!("DELETE FROM rewrite_checkpoints WHERE {gone}"), [])?;
        for table in ["outcome_events", "outcome_checkpoints", "outcome_scans"] {
            tx.execute(&format!("DELETE FROM {table} WHERE {gone}"), [])?;
        }
        tx.execute(&format!("DELETE FROM uploads WHERE {gone}"), [])?;
        let removed = tx.execute(&format!("DELETE FROM sessions WHERE {gone}"), [])?;
        tx.execute_batch("DROP TABLE keep")?;
        tx.commit()?;
        Ok(removed as u64)
    }

    /// Remove one session that is a session no more, with its files and
    /// measurements: its work is in the session `part_of` now. Returns
    /// whether it was there. A server it was uploaded to still has it: that
    /// is noted, for an upload to take it back once that server has
    /// `part_of` (`withdrawals`).
    pub fn remove(&mut self, session_id: &str, part_of: &str) -> Result<bool> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO withdrawals
             SELECT u.session_id, u.server, s.source, ?2 FROM uploads u
             JOIN sessions s ON s.session_id = u.session_id WHERE u.session_id = ?1",
            [session_id, part_of],
        )?;
        tx.execute("DELETE FROM rewrite WHERE session_id = ?1", [session_id])?;
        tx.execute(
            "DELETE FROM rewrite_checkpoints WHERE session_id = ?1",
            [session_id],
        )?;
        for table in ["outcome_events", "outcome_checkpoints", "outcome_scans"] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE session_id = ?1"),
                [session_id],
            )?;
        }
        tx.execute("DELETE FROM uploads WHERE session_id = ?1", [session_id])?;
        let removed = tx.execute("DELETE FROM sessions WHERE session_id = ?1", [session_id])?;
        tx.commit()?;
        Ok(removed > 0)
    }

    pub fn count(&self) -> Result<u64> {
        Ok(self
            .conn
            .query_row("SELECT count(*) FROM sessions", [], |r| r.get(0))?)
    }

    /// The lines a session added, per changed file and model.
    pub fn lines_of(&self, session_id: &str) -> Result<Vec<FileLines>> {
        let mut query = self.conn.prepare(
            "SELECT path, added_hashes, added_models FROM session_files
             WHERE session_id = ?1 AND added_hashes IS NOT NULL ORDER BY path",
        )?;
        let files = query
            .query_map([session_id], |r| {
                let blob: Vec<u8> = r.get(1)?;
                let runs: Option<String> = r.get(2)?;
                Ok((r.get::<_, String>(0)?, blob, runs))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(files
            .into_iter()
            .map(|(path, blob, runs)| {
                let mut hashes = blob
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .map(|c| u64::from_le_bytes(*c));
                let runs: Vec<(Option<String>, usize)> = runs
                    .and_then(|r| serde_json::from_str(&r).ok())
                    .unwrap_or_default();
                let by_model = runs
                    .into_iter()
                    .map(|(model, n)| (model, hashes.by_ref().take(n).collect()))
                    .collect();
                FileLines { path, by_model }
            })
            .collect())
    }

    /// Every changed file with tracked added lines.
    pub fn rewrite_targets(&self) -> Result<Vec<RewriteTarget>> {
        let mut query = self.conn.prepare(
            "SELECT f.session_id, coalesce(s.repo_root, s.cwd), f.path, f.added_hashes,
                    s.repo_root, s.cwd
             FROM session_files f JOIN sessions s ON s.session_id = f.session_id
             WHERE f.added_hashes IS NOT NULL ORDER BY f.session_id, f.path",
        )?;
        let targets = query
            .query_map([], |r| {
                let blob: Vec<u8> = r.get(3)?;
                Ok(RewriteTarget {
                    session_id: r.get(0)?,
                    base: r.get(1)?,
                    repo_root: r.get(4)?,
                    cwd: r.get(5)?,
                    path: r.get(2)?,
                    hashes: blob
                        .as_chunks::<8>()
                        .0
                        .iter()
                        .map(|c| u64::from_le_bytes(*c))
                        .collect(),
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(targets)
    }

    pub fn store_rewrite(&mut self, rows: &[RewriteRow], measured_at: DateTime<Utc>) -> Result<()> {
        let tx = self.conn.transaction()?;
        {
            let mut insert = tx.prepare(
                "INSERT OR REPLACE INTO rewrite VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            for row in rows {
                insert.execute(params![
                    row.session_id,
                    row.path,
                    row.added,
                    row.surviving,
                    row.file_exists,
                    row.branch,
                    row.head,
                    measured_at.to_rfc3339()
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Latest measurement of each changed file of a session, and when it was taken.
    pub fn rewrite_of(&self, session_id: &str) -> Result<(Vec<RewriteRow>, Option<String>)> {
        let mut query = self.conn.prepare(
            "SELECT session_id, path, added, surviving, file_exists, branch, head, measured_at
             FROM rewrite WHERE session_id = ?1 AND added > 0 ORDER BY path",
        )?;
        let mut measured_at = None;
        let rows = query
            .query_map([session_id], |r| {
                measured_at = r.get(7)?;
                Ok(RewriteRow {
                    session_id: r.get(0)?,
                    path: r.get(1)?,
                    added: r.get(2)?,
                    surviving: r.get(3)?,
                    file_exists: r.get(4)?,
                    branch: r.get(5)?,
                    head: r.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok((rows, measured_at))
    }

    /// Keep what was just measured as the checkpoint of every age the
    /// session has reached and has none for. `measured` is each session
    /// measured now, with its tracked lines and how many are there. Age
    /// counts from when the session ended: one with no end known has no
    /// age, and no checkpoint. A checkpoint already kept is left
    /// as it is, and one whose age came before this ledger kept any is not
    /// made: nothing was measured then. One missed since (the machine was
    /// off that day) is taken now, and says how old the session really was.
    /// Returns how many were kept.
    pub fn keep_checkpoints(
        &mut self,
        measured: &[(String, u64, u64)],
        now: DateTime<Utc>,
    ) -> Result<u64> {
        let tx = self.conn.transaction()?;
        let since: String =
            tx.query_row("SELECT since FROM checkpoints_since", [], |r| r.get(0))?;
        let since = DateTime::parse_from_rfc3339(&since)?.with_timezone(&Utc);
        let mut kept = 0;
        {
            let mut ended_at = tx.prepare("SELECT ended_at FROM sessions WHERE session_id = ?1")?;
            let mut insert = tx.prepare(
                "INSERT OR IGNORE INTO rewrite_checkpoints (session_id, checkpoint, added,
                    surviving, measured_at, age_seconds, ended_at, basis)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            for (session_id, added, surviving) in measured {
                if *added == 0 {
                    continue;
                }
                let ended: Option<String> = ended_at
                    .query_row([session_id], |r| r.get(0))
                    .optional()?
                    .flatten();
                let Some(ended) = ended.and_then(|t| DateTime::parse_from_rfc3339(&t).ok()) else {
                    continue;
                };
                let ended = ended.with_timezone(&Utc);
                let age = (now - ended).num_seconds();
                for (checkpoint, seconds) in CHECKPOINTS {
                    let due = ended + chrono::Duration::seconds(seconds);
                    if age < seconds || due < since {
                        continue;
                    }
                    kept += insert.execute(params![
                        session_id,
                        checkpoint,
                        added,
                        surviving,
                        now.to_rfc3339(),
                        age,
                        ended.to_rfc3339(),
                        REWRITE_BASIS
                    ])? as u64;
                }
            }
        }
        tx.commit()?;
        Ok(kept)
    }

    /// The checkpoints kept of a session, the earliest age first. Those
    /// measured by an older rule than `REWRITE_BASIS` are gone.
    pub fn checkpoints_of(&self, session_id: &str) -> Result<Vec<RewriteCheckpoint>> {
        let mut query = self.conn.prepare(
            "SELECT checkpoint, added, surviving, measured_at, age_seconds, ended_at
             FROM rewrite_checkpoints WHERE session_id = ?1 AND basis = ?2",
        )?;
        let mut rows: Vec<RewriteCheckpoint> = query
            .query_map(params![session_id, REWRITE_BASIS], |r| {
                let measured_at: String = r.get(3)?;
                let ended_at: String = r.get(5)?;
                let time = |text: &str| {
                    DateTime::parse_from_rfc3339(text)
                        .ok()
                        .map(|t| t.with_timezone(&Utc))
                };
                Ok(RewriteCheckpoint {
                    checkpoint: r.get(0)?,
                    added: r.get(1)?,
                    surviving: r.get(2)?,
                    measured_at: time(&measured_at),
                    age_seconds: r.get(4)?,
                    ended_at: time(&ended_at),
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let order = |c: &RewriteCheckpoint| {
            CHECKPOINTS
                .iter()
                .position(|(name, _)| *name == c.checkpoint)
        };
        rows.sort_by_key(order);
        Ok(rows)
    }

    /// Every session with an end and tracked lines, with how far its history
    /// was read and which ages are counted; with its files' lines when
    /// `files`, else none (see `outcome_files`).
    pub fn outcome_targets(&self, files: bool) -> Result<Vec<OutcomeTarget>> {
        type Scan = (
            Option<String>,
            String,
            String,
            u32,
            String,
            Option<u64>,
            Option<u64>,
        );
        let mut scans: std::collections::HashMap<String, Scan> = self
            .conn
            .prepare(
                "SELECT session_id, scanned_until, tried_at, scope, failures, ended_at, lines_tracked,
                        lines_landed
                 FROM outcome_scans",
            )?
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    (
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ),
                ))
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut kept: std::collections::HashMap<String, Vec<String>> = Default::default();
        for row in self
            .conn
            .prepare("SELECT session_id, checkpoint FROM outcome_checkpoints")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        {
            let (id, checkpoint) = row?;
            kept.entry(id).or_default().push(checkpoint);
        }
        let mut query = self.conn.prepare(
            "SELECT s.session_id, s.started_at, s.ended_at, coalesce(s.repo_root, s.cwd), s.source,
                    s.repo_root
             FROM sessions s
             WHERE s.started_at IS NOT NULL AND s.ended_at IS NOT NULL
               AND EXISTS (SELECT 1 FROM session_files f WHERE f.session_id = s.session_id
                             AND length(f.added_hashes) >= 8)
             ORDER BY s.session_id",
        )?;
        let rows = query
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut targets = Vec::new();
        for (id, started, ended, base, source, repo) in rows {
            let (Some(started_at), Some(ended_at)) = (time(Some(started)), time(Some(ended)))
            else {
                continue;
            };
            // What was read for the end it has now: one read for another
            // (a session resumed since these were read) is none.
            let scan = scans
                .remove(&id)
                .filter(|s| time(Some(s.4.clone())) == Some(ended_at));
            targets.push(OutcomeTarget {
                kept: kept.remove(&id).unwrap_or_default(),
                scanned_until: scan.as_ref().and_then(|s| time(s.0.clone())),
                tried_at: scan.as_ref().and_then(|s| time(Some(s.1.clone()))),
                failures: scan.as_ref().map_or(0, |s| s.3),
                tracked: scan.as_ref().and_then(|s| s.5),
                landed: scan.as_ref().and_then(|s| s.6),
                scope: scan.map(|s| s.2),
                session_id: id,
                source,
                started_at,
                ended_at,
                base,
                repo,
                files: Vec::new(),
            });
        }
        if files {
            self.outcome_files(&mut targets)?;
        }
        Ok(targets)
    }

    /// Fill in each target's files with the lines added, as hashes.
    pub fn outcome_files(&self, targets: &mut [OutcomeTarget]) -> Result<()> {
        let index: std::collections::HashMap<String, usize> = targets
            .iter()
            .enumerate()
            .map(|(i, t)| (t.session_id.clone(), i))
            .collect();
        for target in targets.iter_mut() {
            target.files.clear();
        }
        let mut query = self.conn.prepare(
            "SELECT session_id, path, added_hashes FROM session_files
             WHERE length(added_hashes) >= 8 ORDER BY session_id, path",
        )?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let Some(i) = index.get(&id) else { continue };
            let blob: Vec<u8> = r.get(2)?;
            let hashes = blob
                .as_chunks::<8>()
                .0
                .iter()
                .map(|c| u64::from_le_bytes(*c))
                .collect();
            targets[*i].files.push((r.get(1)?, hashes));
        }
        Ok(())
    }

    /// Store what reading sessions' history found. A session read gets its
    /// events in place of what was stored, and is read up to `now`; one that
    /// could not be read is tried again later. A session whose end is no
    /// longer the one it was read for is left as it is.
    pub fn store_outcome_scans(&mut self, scans: &[OutcomeScan], now: DateTime<Utc>) -> Result<()> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        {
            let mut ended = tx.prepare("SELECT ended_at FROM sessions WHERE session_id = ?1")?;
            let mut forget = tx.prepare("DELETE FROM outcome_events WHERE session_id = ?1")?;
            let mut read = tx.prepare(
                "INSERT INTO outcome_scans
                   (session_id, ended_at, scanned_until, tried_at, scope, failures, lines_tracked,
                    lines_landed)
                 VALUES (?1, ?2, ?3, ?3, ?4, 0, ?5, ?6)
                 ON CONFLICT (session_id) DO UPDATE SET ended_at = ?2, scanned_until = ?3,
                   tried_at = ?3, scope = ?4, failures = 0, lines_tracked = ?5, lines_landed = ?6",
            )?;
            let mut failed = tx.prepare(
                "INSERT INTO outcome_scans
                   (session_id, ended_at, scanned_until, tried_at, scope, failures)
                 VALUES (?1, ?2, NULL, ?3, ?4, 1)
                 ON CONFLICT (session_id) DO UPDATE SET ended_at = ?2, tried_at = ?3,
                   failures = failures + 1",
            )?;
            let mut insert = tx.prepare(
                "INSERT OR REPLACE INTO outcome_events (session_id, sha, at, kind, signals, lines,
                   copies, strength, relanded_at, subject, by_session, by_source)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            )?;
            for scan in scans {
                let now_ended: Option<String> = ended
                    .query_row([&scan.session_id], |r| r.get(0))
                    .optional()?
                    .flatten();
                if time(now_ended) != Some(scan.ended_at) {
                    continue;
                }
                let ended_at = scan.ended_at.to_rfc3339();
                let Some((events, landed, scope)) = &scan.read else {
                    failed.execute(params![
                        scan.session_id,
                        ended_at,
                        now.to_rfc3339(),
                        crate::outcomes::HEAD_ONLY
                    ])?;
                    continue;
                };
                forget.execute([&scan.session_id])?;
                read.execute(params![
                    scan.session_id,
                    ended_at,
                    now.to_rfc3339(),
                    scope,
                    scan.tracked,
                    landed
                ])?;
                for e in events.iter().filter(|e| e.session_id == scan.session_id) {
                    insert.execute(params![
                        e.session_id,
                        e.sha,
                        e.at.to_rfc3339(),
                        e.kind,
                        serde_json::to_string(&e.signals)?,
                        e.lines,
                        e.copies,
                        e.strength,
                        e.relanded_at.map(|t| t.to_rfc3339()),
                        e.subject,
                        e.by_session,
                        e.by_source
                    ])?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// The commits that touched a session, oldest first.
    pub fn outcome_events_of(&self, session_id: &str) -> Result<Vec<OutcomeEvent>> {
        let mut query = self.conn.prepare(
            "SELECT session_id, sha, at, kind, signals, lines, copies, strength, relanded_at, subject,
                    by_session, by_source
             FROM outcome_events WHERE session_id = ?1 ORDER BY at, sha",
        )?;
        let rows = query
            .query_map([session_id], |r| {
                Ok(OutcomeEvent {
                    session_id: r.get(0)?,
                    sha: r.get(1)?,
                    at: time(r.get(2)?).unwrap_or_default(),
                    kind: r.get(3)?,
                    signals: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
                    lines: r.get(5)?,
                    copies: r.get(6)?,
                    strength: r.get(7)?,
                    relanded_at: time(r.get(8)?),
                    subject: r.get(9)?,
                    by_session: r.get(10)?,
                    by_source: r.get(11)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// Keep each count of an age, unless one is kept already. Returns how many were kept.
    /// A count is kept only while the session still has the end it was counted from.
    pub fn keep_outcome_windows(&mut self, windows: &[(String, OutcomeCheckpoint)]) -> Result<u64> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut kept = 0;
        {
            let mut ended = tx.prepare("SELECT ended_at FROM sessions WHERE session_id = ?1")?;
            let mut insert = tx.prepare(
                "INSERT OR IGNORE INTO outcome_checkpoints (session_id, checkpoint, lines_tracked,
                   fix_commits, likely_fix_commits, lines_fixed, rework_commits, lines_reworked,
                   revert_commits, lines_reverted, relanded, computed_at, age_seconds, ended_at,
                   late, scope, by_agent, lines_landed)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17,
                   ?18)",
            )?;
            for (id, o) in windows {
                let now_ended: Option<String> =
                    ended.query_row([id], |r| r.get(0)).optional()?.flatten();
                if o.ended_at.is_none() || time(now_ended) != o.ended_at {
                    continue;
                }
                kept += insert.execute(params![
                    id,
                    o.checkpoint,
                    o.lines_tracked,
                    o.fix_commits,
                    o.likely_fix_commits,
                    o.lines_fixed,
                    o.rework_commits,
                    o.lines_reworked,
                    o.revert_commits,
                    o.lines_reverted,
                    o.relanded,
                    o.computed_at.unwrap_or_default().to_rfc3339(),
                    o.age_seconds,
                    o.ended_at.unwrap_or_default().to_rfc3339(),
                    o.late,
                    o.scope,
                    serde_json::to_string(&o.by_agent)?,
                    o.lines_landed
                ])? as u64;
            }
        }
        tx.commit()?;
        Ok(kept)
    }

    /// The outcome counts kept of a session, the earliest age first.
    pub fn outcome_checkpoints_of(&self, session_id: &str) -> Result<Vec<OutcomeCheckpoint>> {
        let mut query = self.conn.prepare(
            "SELECT checkpoint, lines_tracked, fix_commits, likely_fix_commits, lines_fixed,
                    rework_commits, lines_reworked, revert_commits, lines_reverted, relanded,
                    computed_at, age_seconds, ended_at, late, scope, by_agent, lines_landed
             FROM outcome_checkpoints WHERE session_id = ?1",
        )?;
        let mut rows: Vec<OutcomeCheckpoint> = query
            .query_map([session_id], |r| {
                Ok(OutcomeCheckpoint {
                    checkpoint: r.get(0)?,
                    lines_tracked: r.get(1)?,
                    lines_landed: r.get(16)?,
                    fix_commits: r.get(2)?,
                    likely_fix_commits: r.get(3)?,
                    lines_fixed: r.get(4)?,
                    rework_commits: r.get(5)?,
                    lines_reworked: r.get(6)?,
                    revert_commits: r.get(7)?,
                    lines_reverted: r.get(8)?,
                    relanded: r.get(9)?,
                    computed_at: time(r.get(10)?),
                    age_seconds: r.get(11)?,
                    ended_at: time(r.get(12)?),
                    late: r.get(13)?,
                    scope: r.get(14)?,
                    by_agent: serde_json::from_str(&r.get::<_, String>(15)?).unwrap_or_default(),
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        rows.sort_by_key(|c| {
            CHECKPOINTS
                .iter()
                .position(|(name, _)| *name == c.checkpoint)
        });
        Ok(rows)
    }

    /// The other worktrees of its repository the session's paths are in.
    pub fn worktrees_of(&self, session_id: &str) -> Result<Vec<crate::worktrees::Top>> {
        Ok(self
            .conn
            .prepare("SELECT top, repo FROM session_worktrees WHERE session_id = ?1 ORDER BY top")?
            .query_map([session_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// The repository each worktree sessions ran in is of, as noted while
    /// it was there: by its top, the repository's common git directory, and
    /// when git last could not say.
    pub fn outcome_repos(&self) -> Result<std::collections::HashMap<String, NotedRepo>> {
        let rows = self
            .conn
            .prepare("SELECT root, common_dir, failed_at, timed_out FROM outcome_repos")?
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .map(|(root, common_dir, failed_at, timed_out)| {
                let noted = NotedRepo {
                    common_dir: (!common_dir.is_empty()).then_some(common_dir),
                    failed: time(failed_at).map(|at| (at, timed_out)),
                };
                (root, noted)
            })
            .collect())
    }

    /// The files of every session with tracked lines in them, each with its
    /// session and what a relative path is relative to (the repository
    /// root, or the session's working directory).
    pub fn outcome_paths(&self) -> Result<Vec<(String, Option<String>, String)>> {
        Ok(self
            .conn
            .prepare(
                "SELECT s.session_id, coalesce(s.repo_root, s.cwd), f.path FROM session_files f
                 JOIN sessions s ON s.session_id = f.session_id
                 WHERE length(f.added_hashes) >= 8",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// Note what was found of each of these worktrees, by its top: a
    /// failure beside the repository git said it is of before, if it did.
    pub fn keep_outcome_repos(&mut self, found: &[(String, OutcomeRepo)]) -> Result<()> {
        if found.is_empty() {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        {
            let mut keep = tx.prepare(
                "INSERT INTO outcome_repos (root, common_dir, failed_at, timed_out)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (root) DO UPDATE SET
                   common_dir = CASE WHEN excluded.failed_at IS NULL
                                     THEN excluded.common_dir ELSE common_dir END,
                   failed_at = excluded.failed_at,
                   timed_out = excluded.timed_out",
            )?;
            for (root, noted) in found {
                let (common_dir, failed_at, timed_out) = match noted {
                    OutcomeRepo::Found(dir) => (dir.as_str(), None, false),
                    OutcomeRepo::Failed { at, timed_out } => {
                        ("", Some(at.to_rfc3339()), *timed_out)
                    }
                };
                keep.execute(rusqlite::params![root, common_dir, failed_at, timed_out])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Sessions matching `filter`, newest first.
    pub fn list(&self, filter: &Filter, limit: Option<u64>) -> Result<Vec<Listed>> {
        let (clause, mut values) = filter.sql();
        values.push(Sql::Integer(limit.map_or(-1, |l| l as i64)));
        let sql = format!(
            "SELECT s.session_id, s.source, s.started_at, s.duration_ms, s.active_ms, s.cost_usd,
                    s.cost_source, s.models, s.prompts, s.tool_calls, s.tool_failures,
                    s.files_changed, s.lines_added, s.lines_removed,
                    coalesce(s.repo_remote, s.repo_root, s.cwd), s.branch,
                    coalesce(s.user_email, s.user_name), s.title, s.first_prompt,
                    r.rw_measured_at, r.rw_files, r.rw_rewritten, r.rw_added, r.rw_surviving,
                    s.reviews
             FROM sessions s LEFT JOIN {REWRITE_TOTALS} ON r.session_id = s.session_id
             {clause} ORDER BY s.started_at DESC, s.session_id LIMIT ?{}",
            values.len()
        );
        let mut query = self.conn.prepare(&sql)?;
        let rows = query
            .query_map(params_from_iter(values), |r| {
                Ok(Listed {
                    session_id: r.get(0)?,
                    source: r.get(1)?,
                    started_at: r.get(2)?,
                    duration_ms: r.get(3)?,
                    active_ms: r.get(4)?,
                    cost_usd: r.get(5)?,
                    cost_source: r.get(6)?,
                    models: r.get(7)?,
                    prompts: r.get(8)?,
                    tool_calls: r.get(9)?,
                    tool_failures: r.get(10)?,
                    files_changed: r.get(11)?,
                    lines_added: r.get(12)?,
                    lines_removed: r.get(13)?,
                    reviews: r.get(24)?,
                    repo: r.get(14)?,
                    branch: r.get(15)?,
                    user: r.get(16)?,
                    title: r.get(17)?,
                    first_prompt: r.get(18)?,
                    rewrite_measured_at: r.get(19)?,
                    rewrite: rewrite_from(r, 20)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// Totals per group over the sessions matching `filter`, largest cost
    /// first (days: newest first), followed by a "total" row.
    pub fn summary(&self, filter: &Filter, by: GroupBy) -> Result<Vec<Group>> {
        let (clause, values) = filter.sql();
        let (key, order) = match by {
            GroupBy::Tool => ("s.source", "3 DESC, 1"),
            GroupBy::User => (
                "coalesce(s.user_email, s.user_name, '(unknown)')",
                "3 DESC, 1",
            ),
            GroupBy::Repo => (
                "coalesce(s.repo_remote, s.repo_root, s.cwd, '(unknown)')",
                "3 DESC, 1",
            ),
            GroupBy::Model => ("coalesce(s.primary_model, '(unknown)')", "3 DESC, 1"),
            GroupBy::Day => (
                "coalesce(substr(s.started_at, 1, 10), '(unknown)')",
                "1 DESC",
            ),
        };
        let select = |key: &str, tail: &str| {
            format!(
                "SELECT {key}, count(*), coalesce(sum(s.cost_usd), 0),
                        sum(s.cost_usd IS NULL), sum(s.active_ms), sum(s.prompts),
                        sum(s.tool_calls), sum(s.tool_failures), sum(s.files_changed),
                        sum(s.lines_added), sum(s.lines_removed),
                        sum(r.rw_files), sum(r.rw_rewritten), sum(r.rw_added), sum(r.rw_surviving),
                        sum(s.reviews),
                        sum(o.o_7d), sum(o.o_fixed_7d), sum(o.o_30d), sum(o.o_reverted_30d)
                 FROM sessions s LEFT JOIN {REWRITE_TOTALS} ON r.session_id = s.session_id
                 LEFT JOIN {OUTCOME_TOTALS} ON o.session_id = s.session_id
                 {clause} {tail}"
            )
        };
        let read = |r: &SqlRow| -> rusqlite::Result<Group> {
            Ok(Group {
                key: r.get(0)?,
                sessions: r.get(1)?,
                cost_usd: r.get(2)?,
                sessions_without_cost: r.get::<_, Option<u64>>(3)?.unwrap_or(0),
                active_ms: r.get::<_, Option<i64>>(4)?.unwrap_or(0),
                prompts: r.get::<_, Option<u64>>(5)?.unwrap_or(0),
                tool_calls: r.get::<_, Option<u64>>(6)?.unwrap_or(0),
                tool_failures: r.get::<_, Option<u64>>(7)?.unwrap_or(0),
                files_changed: r.get::<_, Option<u64>>(8)?.unwrap_or(0),
                lines_added: r.get::<_, Option<u64>>(9)?.unwrap_or(0),
                lines_removed: r.get::<_, Option<u64>>(10)?.unwrap_or(0),
                reviews: r.get::<_, Option<u64>>(15)?.unwrap_or(0),
                rewrite: rewrite_from(r, 11)?,
                outcomes: Outcomes {
                    reached_7d: r.get::<_, Option<u64>>(16)?.unwrap_or(0),
                    fixed_7d: r.get::<_, Option<u64>>(17)?.unwrap_or(0),
                    reached_30d: r.get::<_, Option<u64>>(18)?.unwrap_or(0),
                    reverted_30d: r.get::<_, Option<u64>>(19)?.unwrap_or(0),
                },
            })
        };
        let mut groups: Vec<Group> = self
            .conn
            .prepare(&select(key, &format!("GROUP BY 1 ORDER BY {order}")))?
            .query_map(params_from_iter(values.clone()), read)?
            .collect::<rusqlite::Result<_>>()?;
        if !groups.is_empty() {
            let total =
                self.conn
                    .query_row(&select("'total'", ""), params_from_iter(values), read)?;
            groups.push(total);
        }
        Ok(groups)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{Cost, CostSource, FileTouched, Prompt, Repo, Text, User, SCHEMA_VERSION};

    fn session(id: &str) -> Session {
        Session {
            schema_version: SCHEMA_VERSION,
            source: "claude-code".into(),
            session_id: id.into(),
            files: vec![FileTouched {
                path: "/r/a.rs".into(),
                writes: 1,
                lines_added: 3,
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    fn fingerprint(raw_bytes: u64) -> Fingerprint {
        Fingerprint {
            built_with: "test".into(),
            raw_bytes,
            transcript_path: None,
            transcript_bytes: 0,
        }
    }

    fn open() -> (tempfile::TempDir, Ledger) {
        let dir = tempfile::tempdir().unwrap();
        let ledger = Ledger::open(&dir.path().join("l.db")).unwrap();
        (dir, ledger)
    }

    #[test]
    fn a_session_is_found_by_its_whole_id_whatever_others_begin_with() {
        let (_dir, mut ledger) = open();
        for id in ["a1", "a2"] {
            ledger.upsert(&session(id), &fingerprint(1), &[]).unwrap();
        }
        // A prefix of several is no session, and no failure, to a sync: only to someone who typed it.
        assert!(ledger.kept("a").unwrap().is_none());
        assert!(ledger.get("a").is_err());
        let kept = ledger.kept("a1").unwrap().unwrap();
        assert_eq!(kept.session.unwrap().session_id, "a1");
    }

    #[test]
    fn a_session_stored_first_by_a_shorter_sync_keeps_what_this_one_was_told() {
        let (_dir, mut ledger) = open();
        let none = BTreeSet::new();
        let call = |activity: Option<crate::session::Activity>| crate::session::ToolCall {
            tool_use_id: "t1".into(),
            tool: "Bash".into(),
            activity,
            ..Default::default()
        };
        let answer = crate::session::Activity {
            labels: Some(vec!["git".into()]),
            confidence: 0.5,
            model: "m1".into(),
        };
        let read = ledger.kept("s1").unwrap();
        // A `list` stored it meanwhile, from as much of the capture, its command unanswered.
        let mut first = session("s1");
        first.title = Some("first".into());
        first.tool_calls = vec![call(None)];
        ledger.upsert(&first, &fingerprint(1), &[]).unwrap();
        let mut answered = session("s1");
        answered.title = Some("answered".into());
        answered.tool_calls = vec![call(Some(answer.clone()))];
        assert!(!ledger
            .upsert_unless_changed(&answered, &fingerprint(1), &[], &none, read.as_ref())
            .unwrap());
        let kept = ledger.kept("s1").unwrap().unwrap().session.unwrap();
        // What was stored stays, with the answer it did not have.
        assert_eq!(kept.title.as_deref(), Some("first"));
        assert_eq!(kept.tool_calls[0].activity, Some(answer));
    }

    #[test]
    fn a_session_stored_again_while_it_was_rebuilt_is_left_as_it_is() {
        let (_dir, mut ledger) = open();
        let fp = fingerprint(1);
        let none = BTreeSet::new();
        // Not there when read, nor when written: written.
        let read = ledger.kept("new").unwrap();
        assert!(ledger
            .upsert_unless_changed(&session("new"), &fp, &[], &none, read.as_ref())
            .unwrap());
        assert!(ledger.kept("new").unwrap().is_some());
        // Not there when read, and there when written: another sync stored it.
        let read = ledger.kept("s1").unwrap();
        ledger.upsert(&session("s1"), &fingerprint(2), &[]).unwrap();
        assert!(!ledger
            .upsert_unless_changed(&session("s1"), &fp, &[], &none, read.as_ref())
            .unwrap());
        // As it was read: written.
        let read = ledger.kept("s1").unwrap();
        let mut newer = session("s1");
        newer.title = Some("rebuilt".into());
        assert!(ledger
            .upsert_unless_changed(&newer, &fp, &[], &none, read.as_ref())
            .unwrap());
        assert_eq!(
            ledger
                .kept("s1")
                .unwrap()
                .unwrap()
                .session
                .unwrap()
                .title
                .as_deref(),
            Some("rebuilt")
        );
        // Written since, from as much: left.
        let stale = ledger.kept("s1").unwrap();
        ledger.upsert(&session("s1"), &fp, &[]).unwrap();
        assert!(!ledger
            .upsert_unless_changed(&newer, &fp, &[], &none, stale.as_ref())
            .unwrap());
        // Written since from less of the capture: this, the newer, replaces
        // it, with what that one was told of a command.
        let read = ledger.kept("s1").unwrap();
        let mut older = session("s1");
        older.tool_calls = vec![crate::session::ToolCall {
            tool_use_id: "t1".into(),
            tool: "Bash".into(),
            activity: Some(crate::session::Activity {
                labels: Some(vec!["git".into()]),
                confidence: 0.5,
                model: "m1".into(),
            }),
            ..Default::default()
        }];
        ledger.upsert(&older, &fingerprint(1), &[]).unwrap();
        let mut grown = session("s1");
        grown.title = Some("grown".into());
        grown.tool_calls = vec![
            crate::session::ToolCall {
                tool_use_id: "t1".into(),
                tool: "Bash".into(),
                ..Default::default()
            },
            crate::session::ToolCall {
                tool_use_id: "t2".into(),
                tool: "Bash".into(),
                ..Default::default()
            },
        ];
        assert!(ledger
            .upsert_unless_changed(&grown, &fingerprint(5), &[], &none, read.as_ref())
            .unwrap());
        let now = ledger.kept("s1").unwrap().unwrap().session.unwrap();
        assert_eq!(now.title.as_deref(), Some("grown"));
        assert_eq!(
            now.tool_calls[0].activity.as_ref().unwrap().labels,
            Some(vec!["git".to_string()])
        );
    }

    #[test]
    fn an_answer_is_not_kept_for_a_command_a_hook_changed() {
        let call = |key: Option<&str>, labels: Option<&str>| crate::session::ToolCall {
            tool_use_id: "t1".into(),
            tool: "Bash".into(),
            retry_key: key.and_then(crate::normalize::command_key),
            activity: labels.map(|label| crate::session::Activity {
                labels: Some(vec![label.into()]),
                confidence: 0.5,
                model: "m1".into(),
            }),
            ..Default::default()
        };
        let mut other = session("s1");
        other.tool_calls = vec![call(Some("cargo build"), Some("build"))];
        for (key, kept) in [
            (Some("cargo test"), None),
            (Some("cargo build"), Some("build")),
            (None, Some("build")),
        ] {
            let mut own = session("s1");
            own.tool_calls = vec![call(key, None)];
            keep_answers(&mut own, &other);
            let labels = own.tool_calls[0]
                .activity
                .as_ref()
                .and_then(|a| a.labels.clone());
            assert_eq!(labels, kept.map(|l| vec![l.to_string()]), "{key:?}");
        }
    }

    #[test]
    fn review_runs_are_counted_in_the_list_the_summary_and_the_session() {
        use crate::session::{ReviewRan, ReviewRun};
        let (_dir, mut ledger) = open();
        let mut s = session("rev-1");
        s.reviews = vec![
            ReviewRun {
                id: "t1".into(),
                command: "code-review".into(),
                effort: Some("xhigh".into()),
                pull_number: Some(621),
                subagents: 2,
                estimated_cost_usd: Some(1.5),
                ..Default::default()
            },
            ReviewRun {
                id: "t2".into(),
                command: "ultrareview".into(),
                ran: ReviewRan::Cloud,
                ..Default::default()
            },
        ];
        s.counts.reviews = Some(2);
        ledger.upsert(&s, &fingerprint(10), &[]).unwrap();
        ledger
            .upsert(&session("plain"), &fingerprint(10), &[])
            .unwrap();
        let listed = ledger.list(&Filter::default(), None).unwrap();
        let reviews: Vec<_> = listed
            .iter()
            .map(|r| (r.session_id.as_str(), r.reviews))
            .collect();
        assert!(reviews.contains(&("rev-1", 2)) && reviews.contains(&("plain", 0)));
        let groups = ledger.summary(&Filter::default(), GroupBy::Tool).unwrap();
        assert_eq!(groups.last().unwrap().reviews, 2);
        let table = crate::report::summary(&groups, GroupBy::Tool);
        assert!(
            table.lines().next().unwrap().ends_with("REVIEWS"),
            "{table}"
        );

        let shown = crate::report::session(&s, &[], None, &[], &[]);
        assert!(shown.contains("/code-review xhigh #621"), "{shown}");
        assert!(
            shown.contains("$1.50")
                && shown.contains("not known")
                && shown.contains("in the cloud")
        );

        // none in the filter: no column
        let none = ledger
            .summary(
                &Filter {
                    text: Some("nothing matches this".into()),
                    ..Default::default()
                },
                GroupBy::Tool,
            )
            .unwrap();
        let plain = vec![Group {
            key: "claude-code".into(),
            sessions: 1,
            ..Default::default()
        }];
        assert!(none.is_empty());
        assert!(!crate::report::summary(&plain, GroupBy::Tool).contains("REVIEWS"));
    }

    #[test]
    fn stores_and_replaces_sessions() {
        let (_dir, mut ledger) = open();
        let mut s = session("abc-1");
        ledger.upsert(&s, &fingerprint(10), &[]).unwrap();
        s.title = Some("renamed".into());
        ledger.upsert(&s, &fingerprint(20), &[]).unwrap();
        assert_eq!(ledger.count().unwrap(), 1);
        assert_eq!(ledger.get("abc-1").unwrap(), Some(s));
        assert_eq!(ledger.fingerprint("abc-1").unwrap(), Some(fingerprint(20)));
        assert_eq!(ledger.fingerprint("nope").unwrap(), None);
        let files: u64 = ledger
            .conn
            .query_row("SELECT count(*) FROM session_files", [], |r| r.get(0))
            .unwrap();
        assert_eq!(files, 1);
    }

    #[test]
    fn remembers_what_each_server_was_sent_and_last_said() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("l.db");
        let (a, b) = ("https://a.example", "https://b.example");
        let mut ledger = Ledger::open(&path).unwrap();
        ledger.mark_uploaded("s1", a, "h1").unwrap();
        ledger.mark_uploaded("s1", b, "h1").unwrap();
        ledger.forget_upload("s1", a).unwrap();
        assert_eq!(ledger.uploaded_hash("s1", a).unwrap(), None);
        assert_eq!(
            ledger.uploaded_hash("s1", b).unwrap().as_deref(),
            Some("h1")
        );

        assert_eq!(ledger.allowed_again_seen(a).unwrap(), 0);
        ledger.saw_allowed_again(a, 2).unwrap();
        ledger.saw_allowed_again(a, 3).unwrap();
        assert_eq!(ledger.allowed_again_seen(a).unwrap(), 3);
        assert_eq!(ledger.allowed_again_seen(b).unwrap(), 0);
        // Opening again keeps both: adding the table rebuilt nothing.
        drop(ledger);
        let ledger = Ledger::open(&path).unwrap();
        assert_eq!(ledger.allowed_again_seen(a).unwrap(), 3);
        assert_eq!(
            ledger.uploaded_hash("s1", b).unwrap().as_deref(),
            Some("h1")
        );
    }

    #[test]
    fn what_an_earlier_build_noted_to_take_back_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("l.db");
        drop(Ledger::open(&path).unwrap());
        // The table as it was made before it said what a session became part of.
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "DROP TABLE withdrawals;
             CREATE TABLE withdrawals (session_id TEXT NOT NULL, server TEXT NOT NULL,
                 source TEXT NOT NULL, PRIMARY KEY (session_id, server));
             INSERT INTO withdrawals VALUES ('sub-1', 'https://s.example.com', 'codex');",
        )
        .unwrap();
        drop(conn);
        let mut ledger = Ledger::open(&path).unwrap();
        assert_eq!(
            ledger.withdrawals("https://s.example.com").unwrap(),
            [Withdrawal {
                session_id: "sub-1".into(),
                source: "codex".into(),
                part_of: String::new(),
            }]
        );
        // And one can be noted in it as before.
        ledger
            .upsert(&session("sub-2"), &fingerprint(1), &[])
            .unwrap();
        assert!(ledger.remove("sub-2", "main-1").unwrap());
    }

    #[test]
    fn finds_by_unique_prefix_only() {
        let (_dir, mut ledger) = open();
        for id in ["abc-1", "abc-2", "abd"] {
            ledger.upsert(&session(id), &fingerprint(1), &[]).unwrap();
        }
        assert_eq!(ledger.get("abd").unwrap().unwrap().session_id, "abd");
        assert_eq!(ledger.get("abc-2").unwrap().unwrap().session_id, "abc-2");
        assert!(ledger.get("abc").is_err());
        assert!(ledger.get("zzz").unwrap().is_none());
    }

    #[test]
    fn reopening_keeps_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("l.db");
        Ledger::open(&path)
            .unwrap()
            .upsert(&session("s"), &fingerprint(1), &[])
            .unwrap();
        assert_eq!(Ledger::open(&path).unwrap().count().unwrap(), 1);
    }

    /// Three sessions: two by ann in repo web (one with rewrite data), one by
    /// bob in repo api without a cost.
    fn populated() -> (tempfile::TempDir, Ledger) {
        let (dir, mut ledger) = open();
        let make = |id: &str,
                    day: u32,
                    user: &str,
                    repo: &str,
                    model: &str,
                    cost: Option<f64>,
                    prompt: &str| {
            let mut s = session(id);
            s.started_at = Some(format!("2026-11-{day:02}T10:00:00Z").parse().unwrap());
            s.user = Some(User {
                name: None,
                email: Some(format!("{user}@example.com")),
            });
            s.repo = Some(Repo {
                root: format!("/src/{repo}"),
                remote: Some(format!("github.com/acme/{repo}")),
                branch: Some("main".into()),
            });
            s.models = vec![model.into()];
            s.cost = cost.map(|total_usd| Cost {
                total_usd,
                source: CostSource::Recorded,
                ..Default::default()
            });
            s.prompts = vec![Prompt {
                text: Text {
                    preview: prompt.into(),
                    ..Default::default()
                },
                ..Default::default()
            }];
            s.counts.prompts = 1;
            s.counts.files_changed = 1;
            s.counts.lines_added = 3;
            s.active_ms = 60_000;
            s
        };
        let lines = vec![FileLines {
            path: "/r/a.rs".into(),
            by_model: vec![
                (None, vec![1]),
                (Some("claude-opus-5-5".into()), vec![2, 3, 4]),
            ],
        }];
        ledger
            .upsert(
                &make(
                    "s1",
                    10,
                    "ann",
                    "web",
                    "claude-opus-5-5",
                    Some(2.0),
                    "Fix the Login_Form 100% please",
                ),
                &fingerprint(1),
                &lines,
            )
            .unwrap();
        ledger
            .upsert(
                &make(
                    "s2",
                    12,
                    "ann",
                    "web",
                    "claude-haiku-5-5",
                    Some(0.5),
                    "add tests",
                ),
                &fingerprint(1),
                &[],
            )
            .unwrap();
        ledger
            .upsert(
                &make(
                    "s3",
                    11,
                    "bob",
                    "api",
                    "claude-opus-5-5",
                    None,
                    "refactor billing",
                ),
                &fingerprint(1),
                &[],
            )
            .unwrap();
        (dir, ledger)
    }

    fn ids(rows: &[Listed]) -> Vec<&str> {
        rows.iter().map(|r| r.session_id.as_str()).collect()
    }

    #[test]
    fn lists_newest_first_with_filters() {
        let (_dir, ledger) = populated();
        let list = |f: Filter| ledger.list(&f, None).unwrap();
        assert_eq!(ids(&list(Filter::default())), ["s2", "s3", "s1"]);
        assert_eq!(
            ids(&ledger.list(&Filter::default(), Some(1)).unwrap()),
            ["s2"]
        );
        assert_eq!(
            ids(&list(Filter {
                user: Some("ANN".into()),
                ..Default::default()
            })),
            ["s2", "s1"]
        );
        assert_eq!(
            ids(&list(Filter {
                repo: Some("acme/api".into()),
                ..Default::default()
            })),
            ["s3"]
        );
        assert_eq!(
            ids(&list(Filter {
                model: Some("haiku".into()),
                ..Default::default()
            })),
            ["s2"]
        );
        assert_eq!(
            ids(&list(Filter {
                file: Some("a.rs".into()),
                ..Default::default()
            })),
            ["s2", "s3", "s1"]
        );
        assert_eq!(
            ids(&list(Filter {
                file: Some("nope".into()),
                ..Default::default()
            })),
            [] as [&str; 0]
        );
        assert_eq!(
            ids(&list(Filter {
                min_cost: Some(1.0),
                ..Default::default()
            })),
            ["s1"]
        );
        let day = |d: u32| Some(format!("2026-11-{d:02}T00:00:00Z").parse().unwrap());
        assert_eq!(
            ids(&list(Filter {
                since: day(11),
                until: day(12),
                ..Default::default()
            })),
            ["s3"]
        );
        // text search ignores case and treats % and _ literally
        assert_eq!(
            ids(&list(Filter {
                text: Some("login_form".into()),
                ..Default::default()
            })),
            ["s1"]
        );
        assert_eq!(
            ids(&list(Filter {
                text: Some("100%".into()),
                ..Default::default()
            })),
            ["s1"]
        );
        assert_eq!(
            ids(&list(Filter {
                text: Some("login%form".into()),
                ..Default::default()
            })),
            [] as [&str; 0]
        );
        let row = &list(Filter {
            text: Some("billing".into()),
            ..Default::default()
        })[0];
        assert_eq!(row.user.as_deref(), Some("bob@example.com"));
        assert_eq!(row.source, "claude-code");
        assert_eq!(
            ids(&list(Filter {
                tool: Some("Claude".into()),
                ..Default::default()
            }))
            .len(),
            3
        );
        assert_eq!(
            ids(&list(Filter {
                tool: Some("grok".into()),
                ..Default::default()
            }))
            .len(),
            0
        );
        assert_eq!(row.repo.as_deref(), Some("github.com/acme/api"));
        assert_eq!(row.cost_usd, None);
    }

    #[test]
    fn rewrite_measurements_roll_up() {
        let (_dir, mut ledger) = populated();
        let targets = ledger.rewrite_targets().unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].hashes, [1, 2, 3, 4]);
        assert_eq!(targets[0].base.as_deref(), Some("/src/web"));
        let row = |path: &str, added, surviving| RewriteRow {
            session_id: "s1".into(),
            path: path.into(),
            added,
            surviving,
            file_exists: true,
            branch: Some("main".into()),
            head: None,
        };
        let now = Utc::now();
        ledger
            .store_rewrite(&[row("/r/a.rs", 4, 1), row("/r/b.rs", 10, 9)], now)
            .unwrap();
        ledger.store_rewrite(&[row("/r/a.rs", 4, 3)], now).unwrap(); // re-measured

        let listed = ledger
            .list(
                &Filter {
                    text: Some("login".into()),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        let expected = Rewrite {
            files_measured: 2,
            files_rewritten: 0,
            lines_added: 14,
            lines_surviving: 12,
        };
        assert_eq!(listed[0].rewrite, expected);
        assert!(listed[0].rewrite_measured_at.is_some());
        let (files, measured_at) = ledger.rewrite_of("s1").unwrap();
        assert_eq!(files.len(), 2);
        assert!(measured_at.is_some());

        ledger.store_rewrite(&[row("/r/a.rs", 4, 1)], now).unwrap();
        let listed = ledger.list(&Filter::default(), None).unwrap();
        let s1 = listed.iter().find(|r| r.session_id == "s1").unwrap();
        assert_eq!(s1.rewrite.files_rewritten, 1);
        assert_eq!(s1.rewrite.rate(), Some(0.5));
        let s2 = listed.iter().find(|r| r.session_id == "s2").unwrap();
        assert_eq!(s2.rewrite, Rewrite::default());
        assert_eq!(s2.rewrite.rate(), None);

        // rebuilding the session drops the measurement of a file it no longer lists
        let s = ledger.get("s1").unwrap().unwrap();
        ledger
            .upsert(
                &s,
                &fingerprint(2),
                &[FileLines {
                    path: "/r/a.rs".into(),
                    by_model: vec![(None, vec![1])],
                }],
            )
            .unwrap();
        assert_eq!(ledger.rewrite_of("s1").unwrap().0.len(), 1);
    }

    #[test]
    fn summarizes_by_group_with_a_total() {
        let (_dir, mut ledger) = populated();
        let row = RewriteRow {
            session_id: "s1".into(),
            path: "/r/a.rs".into(),
            added: 4,
            surviving: 1,
            file_exists: true,
            branch: None,
            head: None,
        };
        ledger.store_rewrite(&[row], Utc::now()).unwrap();

        let by_user = ledger.summary(&Filter::default(), GroupBy::User).unwrap();
        let keys: Vec<_> = by_user.iter().map(|g| g.key.as_str()).collect();
        assert_eq!(keys, ["ann@example.com", "bob@example.com", "total"]);
        let ann = &by_user[0];
        assert_eq!(
            (ann.sessions, ann.cost_usd, ann.sessions_without_cost),
            (2, 2.5, 0)
        );
        assert_eq!(
            (ann.prompts, ann.active_ms, ann.lines_added),
            (2, 120_000, 6)
        );
        assert_eq!(ann.rewrite.files_rewritten, 1);
        assert_eq!(
            (by_user[1].cost_usd, by_user[1].sessions_without_cost),
            (0.0, 1)
        );
        let total = &by_user[2];
        assert_eq!(
            (total.sessions, total.cost_usd, total.sessions_without_cost),
            (3, 2.5, 1)
        );

        let keys = |by| -> Vec<String> {
            ledger
                .summary(&Filter::default(), by)
                .unwrap()
                .into_iter()
                .map(|g| g.key)
                .collect()
        };
        assert_eq!(
            keys(GroupBy::Repo),
            ["github.com/acme/web", "github.com/acme/api", "total"]
        );
        assert_eq!(
            keys(GroupBy::Model),
            ["claude-opus-5-5", "claude-haiku-5-5", "total"]
        );
        assert_eq!(
            keys(GroupBy::Day),
            ["2026-11-12", "2026-11-11", "2026-11-10", "total"]
        );

        let none = Filter {
            user: Some("nobody".into()),
            ..Default::default()
        };
        assert!(ledger.summary(&none, GroupBy::User).unwrap().is_empty());
        let bob = Filter {
            user: Some("bob".into()),
            ..Default::default()
        };
        assert_eq!(ledger.summary(&bob, GroupBy::Day).unwrap().len(), 2);
    }
}
