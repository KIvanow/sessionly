//! What leaves the machine: turning a local session record into the payload a
//! server receives.
//!
//! Two things happen to every record before upload, whatever the settings:
//! paths are made relative (to the repository, or to the worktree of it they
//! are in, else to the home directory), and the record is marked with the content level it was reduced to. With
//! the default level, `metadata`, every piece of text taken from prompts,
//! commands and output is removed as well.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::Result;
use chrono::{DateTime, Utc};

use crate::ledger::{Ledger, NotedRepo, OutcomeRepo};
use crate::rewrite::REWRITTEN_BELOW;
use crate::session::{
    AddedLines, Content, FileTouched, RewriteFile, RewriteMeasurement, Session, Upload,
    SCHEMA_VERSION,
};

/// `path` without the machine-specific part: relative to the repository if it
/// is inside it, else `~/…` if it is under the home directory, else unchanged.
pub fn relative_path(path: &str, repo_root: Option<&str>, home: Option<&str>) -> String {
    let inside = |base: &str| -> Option<&str> {
        let base = base.trim_end_matches(['/', '\\']);
        if base.is_empty() {
            return None;
        }
        let rest = path.strip_prefix(base)?;
        match rest.chars().next() {
            None => Some(""),
            Some('/' | '\\') => Some(&rest[1..]),
            Some(_) => None, // `/src/web-old` is not inside `/src/web`
        }
    };
    if let Some(rest) = repo_root.and_then(inside) {
        return if rest.is_empty() {
            ".".into()
        } else {
            rest.to_string()
        };
    }
    if let Some(rest) = home.and_then(inside) {
        return if rest.is_empty() {
            "~".into()
        } else {
            format!("~/{rest}")
        };
    }
    path.to_string()
}

/// Which repository each worktree sessions wrote in is of, for a whole
/// sync: as noted on an earlier one (`outcome_repos`, which outcomes keeps
/// too), or as its `.git` says now, and then noted. Noted, a worktree's
/// files keep their paths in the repository once it is removed: what is
/// sent of a session does not change with what is on the disk since.
#[derive(Default)]
pub struct Worktrees {
    /// Tops noted with their repositories' common git directories.
    noted: Vec<(PathBuf, PathBuf)>,
    /// Of those, whether each still says so: one whose `.git` names another
    /// repository now is a new worktree in the same place.
    still: HashMap<PathBuf, bool>,
    /// Each path looked at: the top it is in and its repository, if any.
    tops: HashMap<PathBuf, Option<(PathBuf, PathBuf)>>,
    /// What this sync found, to note.
    pub found: Vec<(String, OutcomeRepo)>,
}

impl Worktrees {
    pub fn new(noted: HashMap<String, NotedRepo>) -> Self {
        let mut noted: Vec<(PathBuf, PathBuf)> = noted
            .into_iter()
            .filter_map(|(top, n)| Some((PathBuf::from(top), PathBuf::from(n.common_dir?))))
            .collect();
        // The nearest first: a worktree inside another's directory is its own.
        noted.sort_by_key(|(top, _)| std::cmp::Reverse(top.components().count()));
        Worktrees {
            noted,
            ..Default::default()
        }
    }

    /// The top of the worktree `path` is in, and its repository's common
    /// git directory: as noted, else as the nearest `.git` above it says.
    fn of(&mut self, path: &Path) -> Option<(PathBuf, PathBuf)> {
        let noted = self
            .noted
            .iter()
            .find(|(top, _)| path.starts_with(top))
            .cloned();
        if let Some((top, common)) = noted {
            let still = *self.still.entry(top.clone()).or_insert_with(|| {
                crate::git::named_common_dir(&top).is_none_or(|named| named == common)
            });
            if still {
                return Some((top, common));
            }
        }
        self.there(path)
    }

    /// As the nearest `.git` at or above `path` says, noted when it says.
    fn there(&mut self, path: &Path) -> Option<(PathBuf, PathBuf)> {
        if let Some(known) = self.tops.get(path) {
            return known.clone();
        }
        let found = if path.join(".git").exists() {
            let common = crate::git::named_common_dir(path);
            if let Some(common) = &common {
                self.found.push((
                    path.to_string_lossy().into_owned(),
                    OutcomeRepo::Found(common.to_string_lossy().into_owned()),
                ));
            }
            common.map(|common| (path.to_path_buf(), common))
        } else {
            path.parent().and_then(|up| self.there(up))
        };
        self.tops.insert(path.to_path_buf(), found.clone());
        found
    }
}

/// A session's paths as uploaded: as `relative_path` has them, but a file in
/// another worktree of the session's repository relative to that worktree's
/// top, where it is the repository's file all the same: an agent given a
/// worktree of its own edits there, and a pull request names the file by its
/// path in the repository. A worktree Claude Code made in the repository
/// (`.claude/worktrees/<name>`) is one by its place, there or not; any
/// other is one as `Worktrees` knows it.
pub struct Paths<'a> {
    root: Option<PathBuf>,
    home: Option<&'a str>,
    /// The repository's common git directory, where it is known.
    common: Option<PathBuf>,
    worktrees: &'a mut Worktrees,
}

impl<'a> Paths<'a> {
    pub fn new(session: &Session, home: Option<&'a str>, worktrees: &'a mut Worktrees) -> Self {
        let root = session
            .repo
            .as_ref()
            .map(|r| crate::outcomes::lexical(Path::new(&r.root)))
            .filter(|root| root.is_absolute());
        let common = root.as_ref().and_then(|root| {
            worktrees
                .of(root)
                .filter(|(top, _)| top == root)
                .map(|(_, common)| common)
        });
        Paths {
            root,
            home,
            common,
            worktrees,
        }
    }

    pub fn of(&mut self, path: &str) -> String {
        if !Path::new(path).is_absolute() {
            return relative_path(path, None, None);
        }
        let path = crate::outcomes::lexical(Path::new(path));
        let rest = match &self.root {
            Some(root) if path.starts_with(root) => claude_worktree(&path, root),
            Some(_) => self.in_worktree(&path),
            None => None,
        };
        match rest {
            Some(rest) if rest.as_os_str().is_empty() => ".".into(),
            Some(rest) => rest.to_string_lossy().into_owned(),
            None => {
                let root = self.root.as_ref().map(|r| r.to_string_lossy());
                relative_path(&path.to_string_lossy(), root.as_deref(), self.home)
            }
        }
    }

    /// Where `path` is in another worktree of the session's repository.
    fn in_worktree(&mut self, path: &Path) -> Option<PathBuf> {
        let common = self.common.as_ref()?;
        let (top, of) = self.worktrees.of(path)?;
        (&of == common)
            .then(|| path.strip_prefix(&top).ok().map(Path::to_path_buf))
            .flatten()
    }
}

/// Where `path`, in the checkout at `root`, is in a worktree Claude Code made
/// there: `<root>/.claude/worktrees/<name>/…`.
fn claude_worktree(path: &Path, root: &Path) -> Option<PathBuf> {
    let mut rest = path.strip_prefix(root).ok()?.components();
    let named = [rest.next(), rest.next(), rest.next()];
    match named {
        [Some(claude), Some(worktrees), Some(_)]
            if claude.as_os_str() == ".claude" && worktrees.as_os_str() == "worktrees" =>
        {
            Some(rest.as_path().to_path_buf())
        }
        _ => None,
    }
}

/// The files a record touched, those under one path made one: a file
/// edited in two worktrees is one file of the repository. Whether any was.
fn merge_files(files: &mut Vec<FileTouched>) -> bool {
    let before = files.len();
    let mut merged: Vec<FileTouched> = Vec::with_capacity(before);
    let mut at = HashMap::new();
    for file in files.drain(..) {
        match at.get(&file.path) {
            Some(&i) => {
                let one: &mut FileTouched = &mut merged[i];
                one.reads += file.reads;
                one.writes += file.writes;
                one.created |= file.created;
                one.lines_added += file.lines_added;
                one.lines_removed += file.lines_removed;
            }
            None => {
                at.insert(file.path.clone(), merged.len());
                merged.push(file);
            }
        }
    }
    *files = merged;
    files.len() < before
}

/// The record as it may be uploaded at the given content level, with paths
/// as `paths` has them.
pub fn redact(session: &Session, content: Content, paths: &mut Paths) -> Session {
    if content == Content::Local {
        return session.clone();
    }
    let mut s = session.clone();
    s.content = content;

    for file in &mut s.files {
        file.path = paths.of(&file.path);
    }
    if merge_files(&mut s.files) {
        // As `normalize` counts them, of the files as they are now.
        s.counts.files_read = s.files.iter().filter(|f| f.reads > 0).count() as u64;
        s.counts.files_changed = s.files.iter().filter(|f| f.writes > 0).count() as u64;
    }
    for call in &mut s.tool_calls {
        call.file_path = call.file_path.as_deref().map(|p| paths.of(p));
    }
    let mut seen = HashSet::new();
    s.instruction_files = std::mem::take(&mut s.instruction_files)
        .into_iter()
        .map(|path| paths.of(&path))
        .filter(|path| seen.insert(path.clone()))
        .collect();
    let home = paths.home;
    // The repository root and working directory are only shortened to `~/…`:
    // relative to the repository they would both be ".".
    s.cwd = s.cwd.as_deref().map(|p| relative_path(p, None, home));
    if let Some(repo) = &mut s.repo {
        repo.root = relative_path(&repo.root, None, home);
    }

    if content == Content::Metadata {
        s.title = None;
        for prompt in &mut s.prompts {
            prompt.text.preview.clear();
            // An unsalted hash of a short prompt can be guessed; drop it too.
            prompt.text.sha256.clear();
        }
        for call in &mut s.tool_calls {
            call.input_summary = None;
            call.input_sha256.clear();
            call.error = None;
        }
        for subagent in &mut s.subagents {
            subagent.description = None;
        }
    }
    s
}

/// The latest rewrite measurement of a session, with paths as in the
/// uploaded record. `None` if nothing was measured.
fn rewrite_measurement(
    ledger: &Ledger,
    session: &Session,
    paths: &mut Paths,
) -> Result<Option<RewriteMeasurement>> {
    let (rows, measured_at) = ledger.rewrite_of(&session.session_id)?;
    if rows.is_empty() {
        return Ok(None);
    }
    // A file measured in two worktrees is one file of the repository, with
    // the lines of both: one rewritten in one and kept in the other is as
    // much of the repository's file as is left.
    let mut files: Vec<RewriteFile> = Vec::with_capacity(rows.len());
    let mut at = HashMap::new();
    for r in &rows {
        let path = paths.of(&r.path);
        match at.get(&path) {
            Some(&i) => {
                let one: &mut RewriteFile = &mut files[i];
                one.lines_added += r.added;
                one.lines_surviving += r.surviving;
                one.exists |= r.file_exists;
            }
            None => {
                at.insert(path.clone(), files.len());
                files.push(RewriteFile {
                    path,
                    lines_added: r.added,
                    lines_surviving: r.surviving,
                    exists: r.file_exists,
                });
            }
        }
    }
    let rewritten =
        |added: u64, surviving: u64| (surviving as f64) < REWRITTEN_BELOW * added as f64;
    Ok(Some(RewriteMeasurement {
        measured_at: measured_at
            .and_then(|t| DateTime::parse_from_rfc3339(&t).ok())
            .map(|t| t.with_timezone(&Utc)),
        branch: rows.iter().find_map(|r| r.branch.clone()),
        head: rows.iter().find_map(|r| r.head.clone()),
        files_measured: files.len() as u64,
        files_rewritten: files
            .iter()
            .filter(|f| rewritten(f.lines_added, f.lines_surviving))
            .count() as u64,
        lines_added: files.iter().map(|f| f.lines_added).sum(),
        lines_surviving: files.iter().map(|f| f.lines_surviving).sum(),
        files,
    }))
}

/// The lines the session's agent added, as hashes, with paths as in the
/// uploaded record: those of one model in one file together, whichever
/// worktree they were written in, each line as many times as the most of
/// them has it: the same edit made in two is one edit of the repository's
/// file, as outcomes counts it.
fn added_lines(ledger: &Ledger, session: &Session, paths: &mut Paths) -> Result<Vec<AddedLines>> {
    let mut lines: Vec<(String, Option<String>, Vec<u64>)> = Vec::new();
    // Where each path's are, a few models at most.
    let mut at: HashMap<String, Vec<usize>> = HashMap::new();
    for file in ledger.lines_of(&session.session_id)? {
        let path = paths.of(&file.path);
        for (model, hashes) in file.by_model {
            let here = at.entry(path.clone()).or_default();
            match here.iter().find(|&&i| lines[i].1 == model) {
                Some(&i) => lines[i].2 = crate::outcomes::most_of(&lines[i].2, &hashes),
                None => {
                    here.push(lines.len());
                    lines.push((path.clone(), model, hashes));
                }
            }
        }
    }
    Ok(lines
        .into_iter()
        .map(|(path, model, hashes)| AddedLines {
            path,
            model,
            hashes: hashes.into_iter().map(crate::rewrite::hash_hex).collect(),
        })
        .collect())
}

/// Everything a server gets for one session. `line_hashes` adds the hashes
/// of the lines the agent wrote; `outcomes` what later commits did to them.
/// `worktrees` is the sync's, for every session it builds.
pub fn build(
    ledger: &Ledger,
    session: &Session,
    content: Content,
    line_hashes: bool,
    outcomes: bool,
    worktrees: &mut Worktrees,
) -> Result<Upload> {
    let home = crate::paths::home_dir().map(|h| h.to_string_lossy().into_owned());
    let mut paths = Paths::new(session, home.as_deref(), worktrees);
    Ok(Upload {
        schema_version: SCHEMA_VERSION,
        session: redact(session, content, &mut paths),
        rewrite: rewrite_measurement(ledger, session, &mut paths)?,
        lines: if line_hashes && content != Content::Local {
            added_lines(ledger, session, &mut paths)?
        } else {
            Vec::new()
        },
        checkpoints: ledger.checkpoints_of(&session.session_id)?,
        outcomes: if outcomes {
            ledger.outcome_checkpoints_of(&session.session_id)?
        } else {
            Vec::new()
        },
    })
}

/// What is sent of a session, and the hashes of it the server is known to
/// have it as. With outcomes switched off they are not sent, and a server
/// keeps what it has of them: a session that was sent with them, and is
/// the same but for them, is not sent again; one sent without them is, once
/// they are on again.
fn to_send(mut payload: Upload, outcomes: bool) -> (Upload, String, Vec<String>) {
    let whole = payload_hash(&payload);
    if outcomes || payload.outcomes.is_empty() {
        return (payload, whole.clone(), vec![whole]);
    }
    payload.outcomes.clear();
    let without = payload_hash(&payload);
    (payload, without.clone(), vec![without, whole])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::*;

    #[test]
    fn makes_paths_relative() {
        let rel = |p: &str| relative_path(p, Some("/home/ann/src/web"), Some("/home/ann"));
        assert_eq!(rel("/home/ann/src/web/app/main.rs"), "app/main.rs");
        assert_eq!(rel("/home/ann/src/web"), ".");
        assert_eq!(rel("/home/ann/src/web-old/x.rs"), "~/src/web-old/x.rs");
        assert_eq!(rel("/home/ann/.claude/CLAUDE.md"), "~/.claude/CLAUDE.md");
        assert_eq!(rel("/home/ann"), "~");
        assert_eq!(rel("/etc/hosts"), "/etc/hosts");
        assert_eq!(rel("already/relative.rs"), "already/relative.rs");
        assert_eq!(relative_path("/a/b", None, None), "/a/b");
        assert_eq!(relative_path("/a/b", Some(""), Some("/")), "/a/b");
        assert_eq!(
            relative_path(
                r"C:\Users\ann\web\src\a.rs",
                Some(r"C:\Users\ann\web"),
                None
            ),
            r"src\a.rs"
        );
    }

    /// `redact` with `/home/ann` the home directory and no worktree known.
    fn redact_at_home(session: &Session, content: Content) -> Session {
        let mut worktrees = Worktrees::default();
        redact(
            session,
            content,
            &mut Paths::new(session, Some("/home/ann"), &mut worktrees),
        )
    }

    /// A record holding a marker string in every content-bearing field.
    fn local_record() -> Session {
        let secret = "SECRET-sk-live-123";
        Session {
            schema_version: SCHEMA_VERSION,
            source: "claude-code".into(),
            session_id: "s1".into(),
            machine_id: "m1".into(),
            title: Some(format!("title {secret}")),
            cwd: Some("/home/ann/src/web/sub".into()),
            repo: Some(Repo {
                root: "/home/ann/src/web".into(),
                remote: Some("github.com/acme/web".into()),
                branch: Some("main".into()),
            }),
            user: Some(User {
                name: Some("Ann".into()),
                email: Some("ann@example.com".into()),
            }),
            prompts: vec![Prompt {
                prompt_id: Some("p1".into()),
                text: Text {
                    sha256: "abc123".into(),
                    chars: 40,
                    preview: format!("deploy with {secret}"),
                },
                outcome: Some(Outcome::Completed),
                ..Default::default()
            }],
            tool_calls: vec![
                ToolCall {
                    tool_use_id: "t1".into(),
                    tool: "Bash".into(),
                    status: ToolStatus::Failed,
                    file_path: Some("/home/ann/src/web/app/main.rs".into()),
                    input_sha256: "def456".into(),
                    input_summary: Some(format!("curl -H 'Authorization: {secret}'")),
                    error: Some(format!("denied: {secret}")),
                    output_bytes: Some(12),
                    ..Default::default()
                },
                ToolCall {
                    tool_use_id: "t2".into(),
                    tool: "Skill".into(),
                    skill: Some("code-review".into()),
                    status: ToolStatus::Ok,
                    ..Default::default()
                },
            ],
            files: vec![FileTouched {
                path: "/home/ann/src/web/app/main.rs".into(),
                writes: 1,
                ..Default::default()
            }],
            subagents: vec![Subagent {
                agent_id: "a1".into(),
                description: Some(format!("look for {secret}")),
                ..Default::default()
            }],
            reviews: vec![review()],
            instruction_files: vec!["/home/ann/.claude/CLAUDE.md".into()],
            counts: Counts {
                prompts: 1,
                tool_calls: 1,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn review() -> ReviewRun {
        ReviewRun {
            id: "t2".into(),
            command: "code-review".into(),
            effort: Some("xhigh".into()),
            pull_number: Some(621),
            subagents: 2,
            estimated_cost_usd: Some(1.5),
            findings: Some(3),
            ..Default::default()
        }
    }

    #[test]
    fn metadata_level_carries_no_text_from_the_session() {
        let record = redact_at_home(&local_record(), Content::Metadata);
        let json = serde_json::to_string(&record).unwrap();
        assert!(!json.contains("SECRET"), "{json}");
        assert!(!json.contains("/home/ann"), "{json}");
        assert!(!json.contains("abc123") && !json.contains("def456"));
        assert_eq!(record.content, Content::Metadata);
        // what a dashboard needs is still there
        assert_eq!(record.prompts[0].text.chars, 40);
        assert_eq!(record.prompts[0].outcome, Some(Outcome::Completed));
        assert_eq!(record.tool_calls[0].tool, "Bash");
        assert_eq!(record.tool_calls[0].status, ToolStatus::Failed);
        assert_eq!(
            record.tool_calls[0].file_path.as_deref(),
            Some("app/main.rs")
        );
        assert_eq!(record.files[0].path, "app/main.rs");
        // skill names and review runs are names and numbers: kept as they are
        assert_eq!(record.tool_calls[1].skill.as_deref(), Some("code-review"));
        assert_eq!(record.reviews, [review()]);
        assert_eq!(record.instruction_files, ["~/.claude/CLAUDE.md"]);
        assert_eq!(record.cwd.as_deref(), Some("~/src/web/sub"));
        let repo = record.repo.unwrap();
        assert_eq!(
            (repo.root.as_str(), repo.remote.as_deref()),
            ("~/src/web", Some("github.com/acme/web"))
        );
        assert_eq!(
            record.user.unwrap().email.as_deref(),
            Some("ann@example.com")
        );
        assert_eq!(
            (record.machine_id.as_str(), record.counts.prompts),
            ("m1", 1)
        );
    }

    #[test]
    fn previews_level_keeps_text_but_not_absolute_paths() {
        let record = redact_at_home(&local_record(), Content::Previews);
        assert_eq!(record.content, Content::Previews);
        assert!(record.prompts[0].text.preview.contains("SECRET"));
        assert!(record.tool_calls[0]
            .error
            .as_deref()
            .unwrap()
            .contains("SECRET"));
        assert_eq!(record.prompts[0].text.sha256, "abc123");
        assert_eq!(record.files[0].path, "app/main.rs");
        assert!(!serde_json::to_string(&record)
            .unwrap()
            .contains("/home/ann"));
    }

    #[test]
    fn local_level_is_left_alone() {
        let record = local_record();
        assert_eq!(redact_at_home(&record, Content::Local), record);
    }
}

/// The repository a server files a session under: its remote, or its root,
/// or the working directory. Empty remote is kept, matching the server,
/// which uses `remote ?? root ?? cwd` and does not skip an empty string.
pub fn submitted_repo(session: &Session) -> Option<String> {
    if let Some(repo) = &session.repo {
        if let Some(remote) = &repo.remote {
            return Some(remote.clone());
        }
        return Some(repo.root.clone());
    }
    session.cwd.clone()
}

// Which name stops which sessions. The rule itself is written in
// `packages/schema/src/repo.ts`, which the server and the dashboard use; the
// four functions below follow it, name for name.

/// A name as rules are written: trimmed, slashes one way, no trailing slash.
/// `/` and nothing are no name.
fn written(text: &str) -> String {
    let mut name = text.trim().replace('\\', "/");
    while name.len() > 1 && name.ends_with('/') {
        name.pop();
    }
    if name == "/" {
        name.clear();
    }
    name
}

/// A path, which covers what is inside it. Anything else is a remote.
fn is_path(name: &str) -> bool {
    name == "~" || name.starts_with("~/") || name.starts_with('/')
}

/// Whether sessions filed under `repo` are stopped by `rule`. `~/Downloads`
/// covers `~/Downloads/notes` and not `~/Downloads-backup`.
pub fn repo_covered(repo: &str, rule: &str) -> bool {
    let name = repo.replace('\\', "/");
    let stopped = written(rule);
    if stopped.is_empty() {
        return false;
    }
    name == stopped || (is_path(&stopped) && name.starts_with(&format!("{stopped}/")))
}

/// Whether one session is stopped by one of `rules`. A path also stops a
/// session that ran inside it and is filed under something else: a clone
/// with a remote, in a stopped folder.
pub fn session_excluded(session: &Session, rules: &[String]) -> bool {
    let filed = submitted_repo(session);
    let root = session.repo.as_ref().map(|repo| repo.root.as_str());
    rules.iter().any(|rule| {
        let places = if is_path(&written(rule)) {
            [filed.as_deref(), root, session.cwd.as_deref()]
        } else {
            [filed.as_deref(), None, None]
        };
        places
            .into_iter()
            .flatten()
            .any(|name| repo_covered(name, rule))
    })
}

/// The repository `text` names, as a server files sessions.
///
/// A directory that exists is the repository it is in: the origin remote,
/// if it has one, otherwise the path shortened to `~/…`. Anything else is
/// already a name, such as `github.com/owner/name` or `~/Documents`.
pub fn repository_name(text: &str) -> Result<String> {
    let path = expand_home(text.trim());
    let resolved = if path.is_dir() {
        // `.` and `Documents` are directories too: named from the root of
        // the file system, as sessions are, or they would match none.
        let path = absolute(&path);
        let root = crate::git::repo_root(&path).unwrap_or(path);
        if let Some(remote) = crate::git::origin_remote(&root) {
            remote
        } else {
            // The directory the command runs in is named as the file system
            // knows it, which need not be how the home directory is named
            // (on macOS `/var` is a link to `/private/var`): both are tried.
            let home = crate::paths::home_dir();
            let real = home.as_deref().and_then(|dir| dir.canonicalize().ok());
            let root = root.to_string_lossy();
            [home, real]
                .into_iter()
                .flatten()
                .map(|home| relative_path(&root, None, Some(&home.to_string_lossy())))
                .find(|short| short.starts_with('~'))
                .unwrap_or_else(|| root.into_owned())
        }
    } else {
        text.to_string()
    };
    // The same shape the server accepts. `/` exists as a directory, and is
    // still not a repository name.
    let repo = written(&resolved);
    if repo.is_empty() {
        anyhow::bail!("name the repository");
    }
    if repo.chars().count() > 1024 {
        anyhow::bail!("that repository name is too long");
    }
    if repo.chars().any(|c| c.is_control()) {
        anyhow::bail!("that repository name is not valid");
    }
    Ok(repo)
}

/// `path` from the root of the file system, with `.` and `..` worked out.
/// Links are not followed: where one leads need not be the name the
/// sessions were filed under.
fn absolute(path: &std::path::Path) -> std::path::PathBuf {
    use std::path::Component;
    let full = std::env::current_dir()
        .map(|dir| dir.join(path))
        .unwrap_or_else(|_| path.to_path_buf());
    let mut out = std::path::PathBuf::new();
    for part in full.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// `~/…` and `~` from the home directory. Anything else is used as given,
/// so a name like `github.com/owner/name` is not looked up as a path
/// unless that path exists.
fn expand_home(text: &str) -> std::path::PathBuf {
    let Some(home) = crate::paths::home_dir() else {
        return std::path::PathBuf::from(text);
    };
    if text == "~" {
        return home;
    }
    text.strip_prefix("~/")
        .map(|rest| home.join(rest))
        .unwrap_or_else(|| std::path::PathBuf::from(text))
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

use crate::config::{Config, Server};
use sha2::{Digest, Sha256};
use std::time::Duration;

const USER_AGENT: &str = concat!("sessionly/", env!("CARGO_PKG_VERSION"));

/// Give up on a run after this many requests in a row could not reach the server.
const MAX_UNREACHABLE: usize = 3;

/// Why a request did not succeed.
#[derive(Debug, PartialEq)]
pub enum SendError {
    /// The server does not accept the token (401 or 403).
    Auth(String),
    /// The server refused this payload (another 4xx). Retrying won't help.
    Rejected(String),
    /// The server could not be reached or failed (network error or 5xx).
    Unavailable(String),
}

impl std::fmt::Display for SendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SendError::Auth(m) => write!(f, "the server did not accept the token ({m})"),
            SendError::Rejected(m) => write!(f, "the server refused it ({m})"),
            SendError::Unavailable(m) => write!(f, "the server could not be reached ({m})"),
        }
    }
}

pub struct Client {
    agent: ureq::Agent,
    base: String,
    token: String,
}

/// What one session upload did. `excluded` means the repository is stopped.
pub struct PutResult {
    pub excluded: bool,
}

/// What the server says of the repositories this person stopped.
pub struct Stopped {
    pub repos: Vec<String>,
    /// How many times they allowed one again. What stopping deleted can be
    /// sent again from then on, so a number this machine has not seen means
    /// asking which of its sessions the server still has.
    pub allowed_again: u64,
}

impl SendError {
    /// The server has no such route: it is older than stopping a repository.
    /// (Allowing a repository that is not stopped is a 404 too, and says so.)
    pub fn no_such_route(&self) -> bool {
        matches!(
            self,
            SendError::Rejected(message)
                if message.starts_with("HTTP 404") && !message.contains("no such repository")
        )
    }
}

/// Whose certificates to accept: those in the file `SSL_CERT_FILE` names,
/// if it names one with certificates in it, else the list built into the
/// binary. A sandbox whose outbound HTTPS is re-signed on the way out (a
/// Claude Code cloud session) names its own certificate that way, as curl
/// and git expect; without this every upload from there would be refused.
fn root_certs(file: Option<&std::path::Path>) -> ureq::tls::RootCerts {
    use ureq::tls::{parse_pem, PemItem, RootCerts};
    let certs: Vec<_> = file
        .and_then(|path| std::fs::read(path).ok())
        .map(|pem| {
            parse_pem(&pem)
                .filter_map(|item| match item {
                    Ok(PemItem::Certificate(cert)) => Some(cert),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    if certs.is_empty() {
        RootCerts::WebPki
    } else {
        RootCerts::new_with_certs(&certs)
    }
}

fn agent() -> ureq::Agent {
    let cert_file = std::env::var_os("SSL_CERT_FILE").filter(|v| !v.is_empty());
    let roots = root_certs(cert_file.as_deref().map(std::path::Path::new));
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(30)))
        .http_status_as_error(false)
        .user_agent(USER_AGENT)
        .tls_config(ureq::tls::TlsConfig::builder().root_certs(roots).build())
        .build()
        .into()
}

/// The body of a public page, for a 2xx answer. No token is sent.
pub fn fetch_text(url: &str) -> Result<String> {
    let mut response = agent().get(url).call()?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        anyhow::bail!("HTTP {status}");
    }
    Ok(response.body_mut().read_to_string()?)
}

/// What is at `url`, for a 2xx answer and no more than `limit` bytes of it.
/// No token is sent. A `file://` address is read from disk: a release can be
/// kept in a folder (see `SESSIONLY_RELEASE_BASE`).
pub fn fetch_bytes(url: &str, limit: u64) -> Result<Vec<u8>> {
    if let Some(path) = url.strip_prefix("file://") {
        let size = std::fs::metadata(path)?.len();
        if size > limit {
            anyhow::bail!("{size} bytes, which is more than the {limit} expected");
        }
        return Ok(std::fs::read(path)?);
    }
    let mut response = agent().get(url).call()?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        anyhow::bail!("HTTP {status}");
    }
    Ok(response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()?)
}

/// Where the page at `url` sends on to, if it does: its `Location`, with the
/// redirect not followed.
pub fn redirect_of(url: &str) -> Result<Option<String>> {
    let response = agent()
        .get(url)
        .config()
        .max_redirects(0)
        .max_redirects_will_error(false)
        .build()
        .call()?;
    let status = response.status().as_u16();
    if !(300..400).contains(&status) {
        anyhow::bail!("HTTP {status}");
    }
    Ok(response
        .headers()
        .get("location")
        .and_then(|to| to.to_str().ok())
        .map(String::from))
}

impl Client {
    pub fn new(server: &Server) -> Client {
        let agent = agent();
        Client {
            agent,
            base: server.url.trim_end_matches('/').to_string(),
            token: server.token.clone(),
        }
    }

    /// The response body as JSON (null if there is none) for a 2xx answer.
    fn check(
        result: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<serde_json::Value, SendError> {
        let mut response = result.map_err(|e| SendError::Unavailable(e.to_string()))?;
        let status = response.status().as_u16();
        let body = response.body_mut().read_to_string().unwrap_or_default();
        if (200..300).contains(&status) {
            return Ok(serde_json::from_str(&body).unwrap_or(serde_json::Value::Null));
        }
        // Prefer the server's own message over the raw body.
        let said = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v["error"].as_str().map(String::from))
            .unwrap_or_else(|| body.split_whitespace().collect::<Vec<_>>().join(" "));
        let detail: String = said.chars().take(200).collect();
        let message = if detail.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {detail}")
        };
        Err(match status {
            401 | 403 if !refuses_this_request(&body) => SendError::Auth(message),
            400..=499 => SendError::Rejected(message),
            _ => SendError::Unavailable(message),
        })
    }

    /// Check that the server is there and accepts the token.
    pub fn ping(&self) -> Result<(), SendError> {
        self.get("/api/v1/ping").map(|_| ())
    }

    pub fn get(&self, path: &str) -> Result<serde_json::Value, SendError> {
        Self::check(
            self.agent
                .get(format!("{}{path}", self.base))
                .header("Authorization", format!("Bearer {}", self.token))
                .call(),
        )
    }

    pub fn post(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value, SendError> {
        Self::check(
            self.agent
                .post(format!("{}{path}", self.base))
                .header("Authorization", format!("Bearer {}", self.token))
                .send_json(body),
        )
    }

    pub fn put(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value, SendError> {
        Self::check(
            self.agent
                .put(format!("{}{path}", self.base))
                .header("Authorization", format!("Bearer {}", self.token))
                .send_json(body),
        )
    }

    pub fn delete(&self, path: &str) -> Result<serde_json::Value, SendError> {
        Self::check(
            self.agent
                .delete(format!("{}{path}", self.base))
                .header("Authorization", format!("Bearer {}", self.token))
                .call(),
        )
    }

    /// The repositories this person stopped. None from a server that is
    /// older than stopping one: nothing is stopped there.
    pub fn stopped(&self) -> Result<Option<Stopped>, SendError> {
        let value = match self.get("/api/v1/repos/excluded") {
            Ok(value) => value,
            Err(err) if err.no_such_route() => return Ok(None),
            Err(err) => return Err(err),
        };
        // An older server may answer any address with the dashboard's page.
        let Some(repos) = value.get("repos").and_then(|repos| repos.as_array()) else {
            return Ok(None);
        };
        Ok(Some(Stopped {
            repos: repos
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect(),
            allowed_again: value
                .get("allowed_again")
                .and_then(|n| n.as_u64())
                .unwrap_or(0),
        }))
    }

    /// The sessions of this person the server has from `machine`, as
    /// (source, session id). None if the answer is not a list of them.
    pub fn held_sessions(
        &self,
        machine: &str,
    ) -> Result<Option<HashSet<(String, String)>>, SendError> {
        let value = self.get(&format!(
            "/api/v1/sessions/held?machine={}",
            url_segment(machine)
        ))?;
        let Some(list) = value.get("sessions").and_then(|list| list.as_array()) else {
            return Ok(None);
        };
        Ok(Some(
            list.iter()
                .filter_map(|item| {
                    Some((
                        item.get("source")?.as_str()?.to_string(),
                        item.get("session_id")?.as_str()?.to_string(),
                    ))
                })
                .collect(),
        ))
    }

    /// Stop submitting `repo` and delete the sessions already submitted from it.
    pub fn exclude_repo(&self, repo: &str) -> Result<serde_json::Value, SendError> {
        self.put(
            "/api/v1/repos/excluded",
            &serde_json::json!({ "repo": repo }),
        )
    }

    /// Submit `repo` again. Sessions already deleted are not restored by this.
    pub fn include_repo(&self, repo: &str) -> Result<serde_json::Value, SendError> {
        self.delete(&format!(
            "/api/v1/repos/excluded?repo={}",
            url_segment(repo)
        ))
    }

    /// Where one session is kept on the server.
    fn session_url(&self, machine_id: &str, source: &str, session_id: &str) -> String {
        format!(
            "{}/api/v1/sessions/{}/{}/{}",
            self.base,
            url_segment(machine_id),
            url_segment(source),
            url_segment(session_id)
        )
    }

    /// Store or replace one session on the server.
    pub fn put_session(&self, upload: &Upload) -> Result<PutResult, SendError> {
        let s = &upload.session;
        Self::check(
            self.agent
                .put(self.session_url(&s.machine_id, &s.source, &s.session_id))
                .header("Authorization", format!("Bearer {}", self.token))
                .send_json(upload),
        )
        .map(|body| PutResult {
            excluded: body.get("excluded").and_then(|v| v.as_bool()) == Some(true),
        })
    }

    /// Take back a session this machine uploaded and no longer has as one.
    pub fn delete_session(
        &self,
        machine_id: &str,
        source: &str,
        session_id: &str,
    ) -> Result<TakenBack, SendError> {
        let result = Self::check(
            self.agent
                .delete(self.session_url(machine_id, source, session_id))
                .header("Authorization", format!("Bearer {}", self.token))
                .call(),
        );
        match result {
            Ok(answer) if answer["removed"] == true => Ok(TakenBack::Removed),
            Ok(_) => Ok(TakenBack::NotThere),
            // A server from before it could take one back has no such
            // address (404). One that can lets a token do only so much (403:
            // a `ci` token, or an `env` token on a server that did not let
            // those yet). Neither says the token is wrong or the session gone.
            Err(SendError::Auth(m) | SendError::Rejected(m))
                if m.starts_with("HTTP 403") || m.starts_with("HTTP 404") =>
            {
                Ok(TakenBack::NotNow)
            }
            Err(other) => Err(other),
        }
    }
}

/// What a server made of being asked to take a session back.
#[derive(Debug, PartialEq)]
pub enum TakenBack {
    /// It had the session and has it no more.
    Removed,
    /// It has none filed under this token's owner: there is nothing to do.
    NotThere,
    /// It cannot, or will not for this token. It may yet, another time.
    NotNow,
}

/// A 403 about this request, not about the token being wrong: the license,
/// the caller's role, or one session filed under someone who was removed.
/// The last of those ends that session. The others in the run still go.
fn refuses_this_request(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["code"].as_str().map(String::from))
        .is_some_and(|code| {
            code.starts_with("license_") || code == "admins_only" || code == "person_removed"
        })
}

/// Percent-encode everything outside `[A-Za-z0-9._-]`.
fn url_segment(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-' => (b as char).to_string(),
            other => format!("%{other:02X}"),
        })
        .collect()
}

/// Hash of a payload's content, used to skip sessions the server already has.
/// The time of the rewrite measurement is left out: re-measuring with the same
/// result is not a change. A checkpoint is in it whole, time and all: it is
/// written once, so a new one is the only change it brings, and is sent.
pub fn payload_hash(upload: &Upload) -> String {
    let mut upload = upload.clone();
    if let Some(rewrite) = &mut upload.rewrite {
        rewrite.measured_at = None;
    }
    let json = serde_json::to_vec(&upload).expect("payload serializes");
    Sha256::digest(&json)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub sent: u64,
    /// Sessions the server already has in their current form.
    pub unchanged: u64,
    /// Sessions from a repository this person stopped submitting.
    pub excluded: u64,
    /// Sessions that could not be sent, with the reason.
    pub failed: Vec<(String, String)>,
    /// Set when the run stopped early; nothing after that point was tried.
    pub stopped: Option<String>,
    /// Set when a dry run could not ask the server what is stopped or what
    /// it still has, with the reason: it counted without knowing.
    pub unasked: Option<String>,
    /// Sessions taken back from the server: they are part of another now.
    pub withdrawn: u64,
    /// Sessions the server was asked to take back and still has, with the
    /// reason. They are asked for again next time.
    pub not_withdrawn: Vec<(String, String)>,
}

impl Report {
    pub fn summary(&self) -> String {
        let mut text = format!(
            "uploaded {} ({} unchanged, {} excluded, {} failed)",
            self.sent,
            self.unchanged,
            self.excluded,
            self.failed.len()
        );
        if self.withdrawn > 0 {
            text.push_str(&format!("; took back {}", self.withdrawn));
        }
        if !self.not_withdrawn.is_empty() {
            text.push_str(&format!("; {} not taken back", self.not_withdrawn.len()));
        }
        if let Some(reason) = &self.stopped {
            text.push_str(&format!("; stopped: {reason}"));
        }
        text
    }
}

/// Send every session the server doesn't have in its current form. With
/// `dry_run`, only count what would be sent.
pub fn run(ledger: &mut Ledger, config: &Config, dry_run: bool) -> Result<Report> {
    let Some(server) = &config.server else {
        anyhow::bail!("no server is configured; run: sessionly connect <url>");
    };
    let client = Client::new(server);
    let mut report = Report::default();
    let mut unreachable = 0;
    // The server's list is what decides, and the server refuses a stopped
    // repository itself. Asking first keeps such a session from being sent
    // at all. A token that only uploads (a cloud environment's) may not
    // ask, and is answered 403: it sends, and the server sorts it out.
    let stopped = match client.stopped() {
        Ok(stopped) => stopped,
        Err(SendError::Auth(message)) if message.starts_with("HTTP 403") => None,
        // Counting needs no server. Without one, nothing is known to be stopped.
        Err(err) if dry_run => {
            report.unasked = Some(err.to_string());
            None
        }
        // A server that does not answer this would not take a session either.
        Err(err) => {
            report.stopped = Some(err.to_string());
            return Ok(report);
        }
    };
    let allowed_again = stopped.as_ref().map(|stopped| stopped.allowed_again);
    let mut rules = stopped.map(|stopped| stopped.repos).unwrap_or_default();
    // A repository was allowed again since this machine last looked. What
    // stopping it deleted is still marked here as sent, from this machine
    // or while another did the stopping and allowing: ask what is there.
    let mut held = None;
    if let Some(times) = allowed_again {
        if times != ledger.allowed_again_seen(&server.url)? {
            match client.held_sessions(&config.machine_id) {
                Ok(sessions) => held = sessions,
                Err(err) if dry_run => report.unasked = Some(err.to_string()),
                Err(err) => {
                    report.stopped = Some(err.to_string());
                    return Ok(report);
                }
            }
        }
    }
    // The sessions the server has as they are now.
    let mut there: HashSet<String> = HashSet::new();
    let mut worktrees = Worktrees::new(ledger.outcome_repos()?);
    for id in ledger.session_ids()? {
        let Some(session) = ledger.get(&id)? else {
            continue;
        };
        let (payload, hash, current) = to_send(
            build(
                ledger,
                &session,
                config.upload_content,
                config.upload_line_hashes,
                true,
                &mut worktrees,
            )?,
            config.outcomes,
        );
        if session_excluded(&payload.session, &rules) {
            report.excluded += 1;
            continue;
        }
        let sent = ledger.uploaded_hash(&id, &server.url)?;
        // Sent once, and the server does not have it: it was deleted when
        // its repository was stopped, and is sent again.
        let deleted = sent.is_some()
            && held.as_ref().is_some_and(|held| {
                let s = &payload.session;
                !held.contains(&(s.source.clone(), s.session_id.clone()))
            });
        if deleted && !dry_run {
            ledger.forget_upload(&id, &server.url)?;
        }
        if !deleted && sent.as_ref().is_some_and(|sent| current.contains(sent)) {
            report.unchanged += 1;
            there.insert(id);
            continue;
        }
        if dry_run {
            report.sent += 1;
            continue;
        }
        match client.put_session(&payload) {
            Ok(result) if result.excluded => {
                // Stopped since the list was read, or the list could not be
                // read. The rest of that repository need not be sent to learn it.
                if let Some(name) = submitted_repo(&payload.session) {
                    if !rules.iter().any(|rule| rule == &name) {
                        rules.push(name);
                    }
                }
                ledger.forget_upload(&id, &server.url)?;
                report.excluded += 1;
                unreachable = 0;
            }
            Ok(_) => {
                ledger.mark_uploaded(&id, &server.url, &hash)?;
                report.sent += 1;
                unreachable = 0;
                there.insert(id);
            }
            Err(err @ SendError::Auth(_)) => {
                report.stopped = Some(err.to_string());
                break;
            }
            Err(err @ SendError::Rejected(_)) => report.failed.push((id, err.to_string())),
            Err(err @ SendError::Unavailable(_)) => {
                report.failed.push((id, err.to_string()));
                unreachable += 1;
                if unreachable >= MAX_UNREACHABLE {
                    report.stopped = Some(err.to_string());
                    break;
                }
            }
        }
    }
    // The worktrees found, noted: their files keep their paths once they are removed.
    ledger.keep_outcome_repos(&worktrees.found)?;
    // Every session was compared with what the server has: nothing more to
    // ask until a repository is allowed again.
    if let Some(times) = allowed_again {
        if held.is_some() && !dry_run && report.stopped.is_none() {
            ledger.saw_allowed_again(&server.url, times)?;
        }
    }
    // Last, so the server never has less than it should: a session that is
    // one no more is taken back only once the session its work is part of
    // now is there. Until then it stays noted, as does one that could not be
    // taken back, and is tried again next time.
    if report.stopped.is_none() && !dry_run {
        for gone in ledger.withdrawals(&server.url)? {
            // One noted before it was known what it became part of goes only
            // after a run in which every session was sent.
            let safe = if gone.part_of.is_empty() {
                report.failed.is_empty()
            } else {
                there.contains(&gone.part_of)
            };
            if !safe {
                continue;
            }
            let id = gone.session_id;
            match client.delete_session(&config.machine_id, &gone.source, &id) {
                Ok(TakenBack::Removed) => {
                    ledger.withdrawn(&id, &server.url)?;
                    report.withdrawn += 1;
                    unreachable = 0;
                }
                Ok(TakenBack::NotThere) => {
                    ledger.withdrawn(&id, &server.url)?;
                    unreachable = 0;
                }
                // The answer would be the same for every other one.
                Ok(TakenBack::NotNow) => break,
                Err(err @ SendError::Auth(_)) => {
                    report.stopped = Some(err.to_string());
                    break;
                }
                Err(err @ SendError::Rejected(_)) => {
                    report.not_withdrawn.push((id, err.to_string()));
                }
                Err(err @ SendError::Unavailable(_)) => {
                    report.not_withdrawn.push((id, err.to_string()));
                    unreachable += 1;
                    if unreachable >= MAX_UNREACHABLE {
                        report.stopped = Some(err.to_string());
                        break;
                    }
                }
            }
        }
    }
    Ok(report)
}

#[cfg(test)]
mod send_tests {
    use super::*;
    use crate::session::Session;

    const TEST_ROOT: &str = "-----BEGIN CERTIFICATE-----\n\
MIIBkzCCATmgAwIBAgIUMqwuwKivQuHPdTx3XTffenXz6iYwCgYIKoZIzj0EAwIw\n\
HjEcMBoGA1UEAwwTU2Vzc2lvbmx5IHRlc3Qgcm9vdDAgFw0yNjExMTQxMzU3NTla\n\
GA8yMTI2MTAyMTEzNTc1OVowHjEcMBoGA1UEAwwTU2Vzc2lvbmx5IHRlc3Qgcm9v\n\
dDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABH9Q+GgpnZUzUofUH5yy7dBItB5q\n\
FGyQ3n7LC0ZtfYV28Gnq/zwh/61wHQvi0Jp72rJxczUEAzxMX8vPhRY82KqjUzBR\n\
MB0GA1UdDgQWBBSqcwZMe68cUp5A6/V80aZWP+7NAzAfBgNVHSMEGDAWgBSqcwZM\n\
e68cUp5A6/V80aZWP+7NAzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gA\n\
MEUCIQD/GGpV2axLeXGbkqFDKzVOvVXX3KKC6M9MGVUtLgk8vwIgNRUflMHi/u/P\n\
JTGUMfPdGlEUsqI/6GEgOApBFCDeE5Y=\n\
-----END CERTIFICATE-----\n";

    #[test]
    fn a_named_certificate_file_replaces_the_built_in_list() {
        use ureq::tls::RootCerts;
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(root_certs(None), RootCerts::WebPki));
        assert!(matches!(
            root_certs(Some(&dir.path().join("missing.pem"))),
            RootCerts::WebPki
        ));
        let empty = dir.path().join("empty.pem");
        std::fs::write(&empty, "nothing to see\n").unwrap();
        assert!(matches!(root_certs(Some(&empty)), RootCerts::WebPki));

        let bundle = dir.path().join("ca.pem");
        std::fs::write(&bundle, format!("# a bundle\n{TEST_ROOT}\n{TEST_ROOT}")).unwrap();
        match root_certs(Some(&bundle)) {
            RootCerts::Specific(certs) => assert_eq!(certs.len(), 2),
            _ => panic!("the file's certificates were not used"),
        }
    }

    #[test]
    fn hash_ignores_only_the_measurement_time() {
        let mut upload = Upload {
            schema_version: 1,
            session: Session {
                session_id: "s".into(),
                ..Default::default()
            },
            rewrite: Some(RewriteMeasurement {
                lines_added: 4,
                lines_surviving: 4,
                ..Default::default()
            }),
            lines: Vec::new(),
            checkpoints: Vec::new(),
            outcomes: Vec::new(),
        };
        let before = payload_hash(&upload);
        upload.rewrite.as_mut().unwrap().measured_at = Some(Utc::now());
        assert_eq!(payload_hash(&upload), before);
        upload.rewrite.as_mut().unwrap().lines_surviving = 3;
        assert_ne!(payload_hash(&upload), before);
        assert_eq!(before.len(), 64);
    }

    #[test]
    fn cost_by_branch_is_sent_and_hashed_only_where_there_is_one() {
        let mut upload = Upload {
            schema_version: 1,
            session: Session {
                session_id: "s".into(),
                cost: Some(crate::session::Cost::estimate(10.0, 0)),
                ..Default::default()
            },
            rewrite: None,
            lines: Vec::new(),
            checkpoints: Vec::new(),
            outcomes: Vec::new(),
        };
        // As every agent but Claude Code sends it, and as it was sent before.
        let before = payload_hash(&upload);
        assert!(!serde_json::to_string(&upload)
            .unwrap()
            .contains("by_branch"));
        upload.session.cost.as_mut().unwrap().by_branch = vec![
            crate::session::BranchCost {
                branch: Some("feat".into()),
                usd: 6.0,
            },
            crate::session::BranchCost {
                branch: None,
                usd: 4.0,
            },
        ];
        assert_ne!(payload_hash(&upload), before);
        let sent = serde_json::to_value(&upload).unwrap();
        assert_eq!(
            sent["session"]["cost"]["by_branch"],
            serde_json::json!([{ "branch": "feat", "usd": 6.0 }, { "branch": null, "usd": 4.0 }])
        );
    }

    #[test]
    fn a_new_checkpoint_is_sent_once_and_none_changes_nothing() {
        use crate::ledger::Fingerprint;
        use crate::rewrite::FileLines;
        use crate::session::{Content, FileTouched, Repo};
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.rs");
        std::fs::write(&file, "one();\ntwo();\n").unwrap();
        let path = file.to_string_lossy().into_owned();
        let mut ledger = Ledger::open(&dir.path().join("ledger.db")).unwrap();
        let ended = Utc::now();
        let session = Session {
            session_id: "s".into(),
            ended_at: Some(ended),
            repo: Some(Repo {
                root: dir.path().to_string_lossy().into_owned(),
                ..Default::default()
            }),
            files: vec![FileTouched {
                path: path.clone(),
                writes: 1,
                ..Default::default()
            }],
            ..Default::default()
        };
        let lines = [FileLines {
            path,
            by_model: vec![(
                None,
                ["one();", "two();"]
                    .iter()
                    .filter_map(|l| crate::rewrite::line_hash(l))
                    .collect(),
            )],
        }];
        let built_from = Fingerprint {
            built_with: "test".into(),
            raw_bytes: 1,
            transcript_path: None,
            transcript_bytes: 0,
        };
        ledger.upsert(&session, &built_from, &lines).unwrap();
        let day = chrono::Duration::days(1);
        let hash = |ledger: &Ledger| {
            let upload = build(
                ledger,
                &session,
                Content::Metadata,
                false,
                true,
                &mut Worktrees::default(),
            )
            .unwrap();
            (payload_hash(&upload), upload)
        };

        // Measured before it is a day old: as an older sessionly sent it.
        crate::rewrite::measure(&mut ledger, ended + day / 2).unwrap();
        let (young, upload) = hash(&ledger);
        assert!(upload.checkpoints.is_empty());
        assert!(!serde_json::to_string(&upload)
            .unwrap()
            .contains("checkpoints"));

        // A day old: the checkpoint is new, and that is a change to send.
        crate::rewrite::measure(&mut ledger, ended + day * 2).unwrap();
        let (with_one, upload) = hash(&ledger);
        assert_ne!(with_one, young);
        let sent = serde_json::to_value(&upload.checkpoints).unwrap();
        assert_eq!(sent[0]["checkpoint"], "1d");
        assert_eq!(
            (&sent[0]["added"], &sent[0]["surviving"]),
            (&2.into(), &2.into())
        );
        assert_eq!(sent[0]["age_seconds"], 2 * 86_400);
        // counts and times, and nothing else
        let fields: Vec<&String> = sent[0].as_object().unwrap().keys().collect();
        assert_eq!(
            fields,
            [
                "checkpoint",
                "added",
                "surviving",
                "measured_at",
                "age_seconds",
                "ended_at"
            ]
        );
        // the end it was counted from is the session's own, as a server compares them
        assert_eq!(
            sent[0]["ended_at"],
            serde_json::to_value(&upload.session).unwrap()["ended_at"]
        );

        // Measured again with nothing new: nothing to send.
        crate::rewrite::measure(&mut ledger, ended + day * 3).unwrap();
        assert_eq!(hash(&ledger).0, with_one);
        // The next age is the next change.
        crate::rewrite::measure(&mut ledger, ended + day * 7).unwrap();
        let (with_two, upload) = hash(&ledger);
        assert_ne!(with_two, with_one);
        assert_eq!(upload.checkpoints.len(), 2);
    }

    #[test]
    fn line_hashes_are_sent_only_when_switched_on() {
        use crate::ledger::Fingerprint;
        use crate::rewrite::FileLines;
        use crate::session::{Content, FileTouched, Repo};
        let dir = tempfile::tempdir().unwrap();
        let mut ledger = Ledger::open(&dir.path().join("ledger.db")).unwrap();
        let session = Session {
            session_id: "s".into(),
            repo: Some(Repo {
                root: "/w/repo".into(),
                ..Default::default()
            }),
            files: vec![FileTouched {
                path: "/w/repo/src/a.rs".into(),
                writes: 1,
                ..Default::default()
            }],
            ..Default::default()
        };
        let lines = [FileLines {
            path: "/w/repo/src/a.rs".into(),
            by_model: vec![
                (None, vec![0x0807_0605_0403_0201]),
                (Some("claude-opus-5-5".into()), vec![2, 3]),
            ],
        }];
        let built_from = Fingerprint {
            built_with: "test".into(),
            raw_bytes: 1,
            transcript_path: None,
            transcript_bytes: 0,
        };
        ledger.upsert(&session, &built_from, &lines).unwrap();

        let off = build(
            &ledger,
            &session,
            Content::Metadata,
            false,
            true,
            &mut Worktrees::default(),
        )
        .unwrap();
        assert!(off.lines.is_empty());
        assert!(!serde_json::to_string(&off).unwrap().contains("\"lines\""));

        let on = build(
            &ledger,
            &session,
            Content::Metadata,
            true,
            true,
            &mut Worktrees::default(),
        )
        .unwrap();
        let sent: Vec<_> = on
            .lines
            .iter()
            .map(|l| (l.path.as_str(), l.model.as_deref(), l.hashes.clone()))
            .collect();
        assert_eq!(
            sent,
            [
                ("src/a.rs", None, vec!["0102030405060708".to_string()]),
                (
                    "src/a.rs",
                    Some("claude-opus-5-5"),
                    vec![
                        "0200000000000000".to_string(),
                        "0300000000000000".to_string()
                    ]
                ),
            ]
        );
        assert_ne!(payload_hash(&on), payload_hash(&off));
        // a record that stays on the machine carries none
        assert!(build(
            &ledger,
            &session,
            Content::Local,
            true,
            true,
            &mut Worktrees::default()
        )
        .unwrap()
        .lines
        .is_empty());
    }

    #[test]
    fn a_file_in_another_worktree_is_sent_by_its_path_in_the_repository() {
        use crate::ledger::Fingerprint;
        use crate::rewrite::FileLines;
        use crate::session::{Content, Counts, FileTouched, Repo, ToolCall};
        let git = |dir: &Path, args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(dir)
                .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
                .args(args)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
        };
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        std::fs::create_dir_all(main.join("src")).unwrap();
        git(&main, &["init", "--quiet"]);
        git(&main, &["commit", "--quiet", "--allow-empty", "-m", "x"]);
        let add = |wt: &Path| git(&main, &["worktree", "add", "--quiet", wt.to_str().unwrap()]);
        // Away from the checkout, as an agent's scratch directory is: one
        // there through the syncs, one removed after a sync noted it, one
        // removed before any did.
        let wt = dir.path().join("scratch").join("wt");
        let noted = dir.path().join("scratch").join("noted");
        let gone = dir.path().join("scratch").join("gone");
        for one in [&wt, &noted, &gone] {
            add(one);
        }
        // One Claude Code made in the checkout, removed before any sync.
        let claude = main.join(".claude").join("worktrees").join("w");
        // And another repository's, which is not this one's.
        let other = dir.path().join("other");
        std::fs::create_dir(&other).unwrap();
        git(&other, &["init", "--quiet"]);
        let at = |root: &Path| root.join("src").join("a.rs").to_string_lossy().into_owned();
        let roots = [&main, &wt, &noted, &gone, &claude, &other];

        let mut ledger = Ledger::open(&dir.path().join("ledger.db")).unwrap();
        let session = Session {
            session_id: "s".into(),
            repo: Some(Repo {
                root: main.to_string_lossy().into_owned(),
                ..Default::default()
            }),
            files: roots
                .map(|r| FileTouched {
                    path: at(r),
                    writes: 1,
                    lines_added: 2,
                    ..Default::default()
                })
                .to_vec(),
            counts: Counts {
                files_changed: 6,
                ..Default::default()
            },
            tool_calls: vec![
                // the worktree's top itself, and a path out of it again
                ToolCall {
                    file_path: Some(wt.to_string_lossy().into_owned()),
                    ..Default::default()
                },
                ToolCall {
                    file_path: Some(format!("{}/../elsewhere.md", wt.to_string_lossy())),
                    ..Default::default()
                },
            ],
            instruction_files: [&main, &wt]
                .map(|r| r.join("CLAUDE.md").to_string_lossy().into_owned())
                .to_vec(),
            ..Default::default()
        };
        // The same edit in the checkout and in the worktree (1), and one of the worktree's own (2).
        let model = Some("claude-opus-5-5".to_string());
        let lines = roots.map(|r| FileLines {
            path: at(r),
            by_model: vec![(
                model.clone(),
                match r {
                    r if *r == wt => vec![1, 2],
                    r if *r == main => vec![1],
                    r => vec![r.to_string_lossy().len() as u64],
                },
            )],
        });
        let built_from = Fingerprint {
            built_with: "test".into(),
            raw_bytes: 1,
            transcript_path: None,
            transcript_bytes: 0,
        };
        ledger.upsert(&session, &built_from, &lines).unwrap();
        git(&main, &["worktree", "remove", gone.to_str().unwrap()]);

        let home = crate::paths::home_dir().map(|h| h.to_string_lossy().into_owned());
        let as_before =
            |r: &Path| relative_path(&at(r), Some(&main.to_string_lossy()), home.as_deref());
        let hex = |hashes: &[u64]| -> Vec<String> {
            hashes
                .iter()
                .map(|h| crate::rewrite::hash_hex(*h))
                .collect()
        };
        let mut want = vec![
            // the checkout's and the worktrees', one file of the repository,
            // with the edit made in both once
            ("src/a.rs".to_string(), {
                let mut all = vec![1, 2];
                for r in [&noted, &claude] {
                    all.push(r.to_string_lossy().len() as u64);
                }
                all.sort();
                hex(&all)
            }),
            // removed before anything said whose it was
            (
                as_before(&gone),
                hex(&[gone.to_string_lossy().len() as u64]),
            ),
            (
                as_before(&other),
                hex(&[other.to_string_lossy().len() as u64]),
            ),
        ];
        want.sort();
        let sync = |ledger: &mut Ledger| {
            let mut worktrees = Worktrees::new(ledger.outcome_repos().unwrap());
            let upload = build(
                ledger,
                &session,
                Content::Metadata,
                true,
                false,
                &mut worktrees,
            );
            ledger.keep_outcome_repos(&worktrees.found).unwrap();
            let upload = upload.unwrap();
            let mut sent: Vec<_> = upload
                .lines
                .iter()
                .map(|l| {
                    let mut hashes = l.hashes.clone();
                    hashes.sort();
                    (l.path.clone(), hashes)
                })
                .collect();
            sent.sort();
            (sent, upload)
        };

        let (sent, first) = sync(&mut ledger);
        assert_eq!(sent, want);
        let mut files: Vec<_> = first
            .session
            .files
            .iter()
            .map(|f| (f.path.clone(), f.writes))
            .collect();
        files.sort();
        let mut expected = vec![
            ("src/a.rs".to_string(), 4),
            (as_before(&gone), 1),
            (as_before(&other), 1),
        ];
        expected.sort();
        assert_eq!(files, expected);
        // counted as the files are now
        assert_eq!(first.session.counts.files_changed, 3);
        let called: Vec<_> = first
            .session
            .tool_calls
            .iter()
            .map(|c| c.file_path.clone().unwrap())
            .collect();
        assert_eq!(
            called,
            [
                ".".to_string(),
                relative_path(
                    &dir.path()
                        .join("scratch")
                        .join("elsewhere.md")
                        .to_string_lossy(),
                    None,
                    home.as_deref()
                )
            ]
        );
        assert_eq!(first.session.instruction_files, ["CLAUDE.md"]);

        // Removed after a sync noted it: the next sends the same.
        git(&main, &["worktree", "remove", noted.to_str().unwrap()]);
        let (again, second) = sync(&mut ledger);
        assert_eq!(again, want);
        assert_eq!(payload_hash(&second), payload_hash(&first));
    }

    #[test]
    fn url_segments_are_safe() {
        assert_eq!(url_segment("abc-123_x.y"), "abc-123_x.y");
        assert_eq!(url_segment("a/b ?#"), "a%2Fb%20%3F%23");
        assert_eq!(url_segment("é"), "%C3%A9");
    }
}

#[cfg(test)]
mod repo_rules {
    use super::*;

    #[test]
    fn a_path_covers_what_is_inside_it_and_a_remote_does_not() {
        assert!(repo_covered("~/Downloads", "~/Downloads"));
        assert!(repo_covered("~/Downloads/notes", "~/Downloads"));
        assert!(repo_covered("~/Downloads\\notes", "~/Downloads"));
        assert!(repo_covered("~/Downloads/a", "~/Downloads/"));
        assert!(!repo_covered("~/Downloads-backup", "~/Downloads"));
        assert!(!repo_covered("~/downloads", "~/Downloads"));
        assert!(repo_covered("github.com/acme/web", "github.com/acme/web"));
        assert!(!repo_covered(
            "github.com/acme/web-ui",
            "github.com/acme/web"
        ));
        assert!(!repo_covered(
            "github.com/acme/web/extra",
            "github.com/acme/web"
        ));
        assert!(repo_covered("~/Documents", "~"));
        assert!(repo_covered("~/Documents", "~/"));
        assert!(!repo_covered("/tmp/x", "~"));
        assert!(!repo_covered("github.com/acme/web", "~"));
        assert!(repo_covered("~/100%_done/child", "~/100%_done"));
        assert!(!repo_covered("~/100XYdone/child", "~/100%_done"));
        assert!(!repo_covered("", "~/Documents"));
        assert!(!repo_covered("~/Documents", ""));
        assert!(!repo_covered("~/Documents", " "));
        assert!(!repo_covered("~/Documents", "/"));
    }

    #[test]
    fn a_stopped_folder_covers_a_clone_inside_it_that_is_filed_under_its_remote() {
        let rules = |rule: &str| vec![rule.to_string()];
        let clone = Session {
            cwd: Some("~/Documents/client-x/app".into()),
            repo: Some(crate::session::Repo {
                root: "~/Documents/client-x".into(),
                remote: Some("github.com/acme/client-x".into()),
                branch: None,
            }),
            ..Default::default()
        };
        assert!(session_excluded(&clone, &rules("~/Documents")));
        assert!(session_excluded(&clone, &rules("~/Documents/client-x/app")));
        assert!(session_excluded(&clone, &rules("github.com/acme/client-x")));
        assert!(!session_excluded(&clone, &rules("~/Docs")));
        assert!(!session_excluded(&clone, &[]));
        // A remote is only the name a session is filed under.
        let odd = Session {
            repo: Some(crate::session::Repo {
                root: "github.com/acme/other".into(),
                remote: Some("github.com/acme/web".into()),
                branch: None,
            }),
            ..Default::default()
        };
        assert!(!session_excluded(&odd, &rules("github.com/acme/other")));
        let loose = Session {
            cwd: Some("~/Downloads/notes".into()),
            ..Default::default()
        };
        assert!(session_excluded(&loose, &rules("~/Downloads")));
        assert!(!session_excluded(&Session::default(), &rules("~")));
    }

    #[test]
    fn a_path_is_worked_out_from_the_root_without_following_links() {
        let here = std::env::current_dir().unwrap();
        assert_eq!(absolute(std::path::Path::new(".")), here);
        assert_eq!(absolute(std::path::Path::new("notes/../.")), here);
        assert_eq!(absolute(std::path::Path::new("notes")), here.join("notes"));
        #[cfg(unix)]
        assert_eq!(
            absolute(std::path::Path::new("/a/./b/../c")),
            std::path::Path::new("/a/c")
        );
    }

    #[test]
    fn a_directory_is_named_as_its_remote_or_its_shortened_path() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
        };
        git(&["init", "--quiet", "--initial-branch", "main"]);
        let path = dir.path().to_string_lossy().into_owned();
        let home = crate::paths::home_dir().map(|home| home.to_string_lossy().into_owned());
        assert_eq!(
            repository_name(&path).unwrap(),
            relative_path(&path, None, home.as_deref())
        );

        git(&["remote", "add", "origin", "git@github.com:acme/hidden.git"]);
        assert_eq!(repository_name(&path).unwrap(), "github.com/acme/hidden");
        let nested = dir.path().join("docs");
        std::fs::create_dir(&nested).unwrap();
        assert_eq!(
            repository_name(&nested.to_string_lossy()).unwrap(),
            "github.com/acme/hidden"
        );

        assert_eq!(
            repository_name("github.com/acme/web").unwrap(),
            "github.com/acme/web"
        );
        assert_eq!(
            repository_name(" ~/sessionly-test-no-such-repo-9f3a/ ").unwrap(),
            "~/sessionly-test-no-such-repo-9f3a"
        );
        assert_eq!(
            repository_name("~\\sessionly-test-no-such-repo-9f3a\\notes").unwrap(),
            "~/sessionly-test-no-such-repo-9f3a/notes"
        );
        assert_eq!(repository_name("~").unwrap(), "~");
        assert_eq!(repository_name("~/").unwrap(), "~");
        assert!(repository_name("").is_err());
        assert!(repository_name("   ").is_err());
        assert!(repository_name("/").is_err());
        assert!(repository_name(&"a".repeat(1025)).is_err());
        assert!(repository_name("has\nbreak").is_err());
        // As the server checks a name: any control character, and length in characters.
        assert!(repository_name("has\u{85}a control").is_err());
        assert!(repository_name(&"😀".repeat(1024)).is_ok());
        assert!(repository_name(&"😀".repeat(1025)).is_err());
    }
}
