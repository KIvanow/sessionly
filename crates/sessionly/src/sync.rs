//! `sessionly sync`: normalize captured sessions into the ledger.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::Result;

use crate::import_codex::Roots;
use crate::ledger::{Fingerprint, Ledger};
use crate::normalize;
use crate::transcript;

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub synced: u64,
    pub unchanged: u64,
    /// Capture files with no usable events.
    pub empty: u64,
    /// Sessions dropped from the ledger because their capture is gone
    /// (only a full rebuild does this), or because they turned out to be a
    /// Codex or Grok subagent's thread, or an OpenCode child session.
    pub removed: u64,
    pub failed: Vec<(PathBuf, String)>,
    /// Why the model that names what shell commands were doing stopped being
    /// asked, if it failed (see `activity`). The sessions are synced all the
    /// same, their commands unnamed.
    pub activity_failed: Option<String>,
}

/// Identifies the code, price table and machine id a record was built with:
/// a record built with anything else is rebuilt.
pub fn built_with(machine_id: &str) -> String {
    format!(
        "{}+schema{}+prices{}+{machine_id}",
        env!("CARGO_PKG_VERSION"),
        crate::session::SCHEMA_VERSION,
        crate::pricing::PRICING_VERSION
    )
}

/// Where one agent's sessions are kept under the data directory.
pub struct SourceDirs {
    pub source: String,
    /// Hook payloads as captured.
    pub raw: PathBuf,
    /// Sessions rebuilt by `sessionly import`.
    pub imported: PathBuf,
    /// Cost, usage and timing last read for each session.
    pub facts: PathBuf,
    /// The other worktrees of its repository each session's paths are in (see `worktrees`).
    pub worktrees: PathBuf,
    /// The agent's version each session started on, where only the hooks
    /// could note it: Grok's (see `installed`).
    pub versions: PathBuf,
}

impl SourceDirs {
    pub fn in_data_dir(data_dir: &Path, source: &str) -> SourceDirs {
        SourceDirs {
            source: source.to_string(),
            raw: data_dir.join("raw").join(source),
            imported: data_dir.join("imported").join(source),
            facts: data_dir.join("transcript-facts").join(source),
            worktrees: data_dir.join("worktrees").join(source),
            versions: crate::installed::dir(data_dir, source),
        }
    }
}

/// Bring the ledger up to date with everything captured or imported on this
/// machine, then re-measure how much of each session's changes is still in
/// the files.
/// History is read for outcomes for no longer than `outcomes_for`: less when
/// someone waits for the answer. Switched off, none is read, and what was
/// counted is kept as it is.
pub fn sync_all(
    ledger: &mut Ledger,
    config: &crate::config::Config,
    force: bool,
    outcomes_for: crate::outcomes::Budget,
) -> Result<(Report, crate::rewrite::Report)> {
    let data_dir = crate::paths::data_dir()?;
    // Imported sessions follow the files they were imported from.
    crate::import::refresh(&crate::import::AgentHomes::detect(), &data_dir);
    let sources: Vec<SourceDirs> = crate::paths::SOURCES
        .iter()
        .map(|source| SourceDirs::in_data_dir(&data_dir, source))
        .collect();
    // Whole commands are kept for a server only in a cloud session's sandbox:
    // where the platform says this is one, and this installation began as
    // one. A person's machine that only looks like a cloud for a moment (a
    // variable left set in a terminal) keeps none.
    let keep = config.whole_commands(crate::runtime::in_cloud());
    let mut namer = crate::activity::Namer::new(&data_dir, keep, force, outcomes_for.waited);
    let mut report = run_with(&sources, ledger, &config.machine_id, force, &mut namer)?;
    if let Some(why) = namer.failed() {
        crate::capture::log_error(&data_dir.join("raw"), &format!("activity: {why}"));
        report.activity_failed = Some(why.to_string());
    }
    // Its worker stops here, before anything else is started or printed.
    drop(namer);
    let now = chrono::Utc::now();
    let rewrite = crate::rewrite::measure(ledger, now)?;
    if config.outcomes {
        let words = crate::outcomes::Words::new(config.outcomes_fix_words.as_deref());
        crate::outcomes::measure(ledger, &words, now, outcomes_for)?;
    }
    Ok((report, rewrite))
}

fn jsonl_files(dir: &Path) -> BTreeMap<String, PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .filter_map(|p| Some((p.file_stem()?.to_string_lossy().into_owned(), p)))
        .collect()
}

/// The thread a Codex session file began as, when that is another thread:
/// the file is of a subagent.
fn codex_root(file: &Path, stem: &str, roots: &mut Roots) -> Option<String> {
    let rollout = roots.rollout_of(file)?;
    roots
        .root_of(&rollout)
        .filter(|root| crate::capture::file_stem(Some(root)) != stem)
}

/// What `take_subagents` found: the captures of each session's subagents, and
/// each subagent's own stem with its session's.
#[derive(Default)]
struct Subagents {
    captures: BTreeMap<String, Vec<PathBuf>>,
    folded: Vec<(String, String)>,
}

/// Codex's hooks run in a subagent's thread too, so its capture is a file of
/// its own, and a subagent whose session was missing once may have been
/// imported alone. Neither is a session while the session that spawned it
/// is: take their stems out of `stems`. That is the importer's rule too: a
/// subagent belongs to a session that has an import, which is when the
/// session's rollout exists. Otherwise it stands alone.
fn take_subagents(
    raw: &BTreeMap<String, PathBuf>,
    imported: &BTreeMap<String, PathBuf>,
    stems: &mut BTreeSet<&String>,
    roots: &mut Roots,
) -> Subagents {
    let mut found = Subagents::default();
    let all: Vec<String> = stems.iter().map(|s| (*s).clone()).collect();
    for stem in all {
        let Some(file) = raw.get(&stem).or(imported.get(&stem)) else {
            continue;
        };
        let Some(root) = codex_root(file, &stem, roots) else {
            continue;
        };
        let root = crate::capture::file_stem(Some(&root));
        if imported.contains_key(&root) {
            stems.remove(&stem);
            if let Some(capture) = raw.get(&stem) {
                found
                    .captures
                    .entry(root.clone())
                    .or_default()
                    .push(capture.clone());
            }
            found.folded.push((stem, root));
        }
    }
    found
}

/// Grok runs a subagent as a session of its own, so the hooks capture it
/// apart, and an import from before it was read into its parent has it
/// alone. Neither is a session once the import of the session that started
/// it has read it in: the importer notes which those are
/// (`import_grok::parents`), and that import says it did (`read_in`). One
/// that has not, as an import from before this or one that failed to be
/// redone, leaves it standing on its own.
fn take_grok_subagents(
    dirs: &SourceDirs,
    raw: &BTreeMap<String, PathBuf>,
    imported: &BTreeMap<String, PathBuf>,
    stems: &mut BTreeSet<&String>,
) -> Subagents {
    let mut found = Subagents::default();
    for (child, parent) in crate::import_grok::parents(&dirs.imported) {
        let child = crate::capture::file_stem(Some(&child));
        let parent = crate::capture::file_stem(Some(&parent));
        let read_in = imported
            .get(&parent)
            .is_some_and(|file| crate::import_grok::read_in(file).contains(&child));
        if !read_in || !stems.remove(&child) {
            continue;
        }
        if let Some(capture) = raw.get(&child) {
            found
                .captures
                .entry(parent.clone())
                .or_default()
                .push(capture.clone());
        }
        found.folded.push((child, parent));
    }
    found
}

/// OpenCode stores a child session in the same database as its parent, and
/// the import writes the child into the parent's file. A child that was
/// imported on its own, because its parent was missing then, stops being a
/// session once the parent's import names it. The names are the
/// `SubagentStart` events in that import: the database is not opened again
/// here.
fn opencode_children(
    imported: &BTreeMap<String, PathBuf>,
    stems: &mut BTreeSet<&String>,
) -> Subagents {
    let mut found = Subagents::default();
    for (parent, path) in imported {
        let mut children = Vec::new();
        let _ = crate::jsonl::for_each(path, |record| {
            if record["hook"] != "SubagentStart" {
                return;
            }
            let Some(id) = record["payload"]["agent_id"].as_str() else {
                return;
            };
            children.push(crate::capture::file_stem(Some(id)));
        });
        for child in children {
            if child != *parent && stems.contains(&child) {
                stems.remove(&child);
                found.folded.push((child, parent.clone()));
            }
        }
    }
    found
}

fn size(path: Option<&PathBuf>) -> u64 {
    path.and_then(|p| fs::metadata(p).ok())
        .map_or(0, |m| m.len())
}

/// How many times Codex asked for permission, from its hook captures: the
/// session's own and its subagents'. One that cannot be read counts for none.
fn permission_requests<'a>(captures: impl Iterator<Item = &'a PathBuf>) -> u64 {
    let mut asked = 0;
    for path in captures {
        let _ = crate::jsonl::for_each(path, |record| {
            asked += u64::from(record["hook"] == "PermissionRequest");
        });
    }
    asked
}

/// A child has its own hook capture even when its calls were imported
/// into the parent. Match within that capture, never across sessions.
fn resolve_grok_calls<'a>(
    stem: &str,
    calls: &mut [crate::session::ToolCall],
    captures: impl Iterator<Item = &'a PathBuf>,
) {
    let mut unresolved = BTreeMap::<_, BTreeMap<_, _>>::new();
    for call in calls.iter_mut().filter(|c| c.tool == "use_tool") {
        let agent = call
            .agent_id
            .as_deref()
            .map_or_else(|| stem.to_owned(), |id| crate::capture::file_stem(Some(id)));
        unresolved
            .entry(agent)
            .or_default()
            .insert(call.tool_use_id.clone(), call);
    }
    for path in captures {
        let Some(by_id) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|agent| unresolved.get_mut(agent))
        else {
            continue;
        };
        // The import is still usable if a capture disappears or cannot be read.
        let _ = crate::jsonl::for_each(path, |event| {
            let p = &event["payload"];
            let Some(call) = p["tool_use_id"].as_str().and_then(|id| by_id.get_mut(id)) else {
                return;
            };
            if let Some(name) = crate::mcp::renamed(
                crate::paths::GROK,
                "use_tool",
                &p["tool_input"],
                &p["tool_response"],
            ) {
                call.tool = name;
            }
        });
    }
}

/// Build a session from its hook capture, its import, or both.
///
/// For Claude Code a capture that saw the session from its start is the
/// better source (it has permission prompts and exact timing); one that began
/// partway covers less than the transcript does, so an import wins over it.
/// For other agents the hooks only say that a session happened: their own
/// session files hold more, so an import always wins. Codex's files leave out
/// two things its hooks do say: that it asked for permission, and what a
/// shell command changed, where the capture looked (see `changes`). Grok's
/// leave out its version, which the hooks keep apart (see `installed`). A
/// subagent's thread has a capture of its own, which counts toward the
/// session that spawned it (`subagent_raw`).
fn build(
    dirs: &SourceDirs,
    stem: &str,
    raw: Option<&PathBuf>,
    imported: Option<&PathBuf>,
    subagent_raw: &[PathBuf],
) -> Result<Option<normalize::Built>> {
    let from = |path: Option<&PathBuf>| match path {
        Some(path) => normalize::build_from_raw(path, &dirs.facts, &dirs.source),
        None => Ok(None),
    };
    if dirs.source != crate::paths::CLAUDE_CODE {
        if dirs.source == crate::paths::CODEX {
            let captured = crate::changes::seen_in(raw.into_iter().chain(subagent_raw));
            let read =
                |path: &PathBuf| normalize::build_with(path, &dirs.facts, &dirs.source, &captured);
            let mut built = imported.map(read).transpose()?.flatten();
            if built.is_none() {
                built = raw.map(read).transpose()?.flatten();
            }
            if let Some(built) = &mut built {
                if raw.is_some() || !subagent_raw.is_empty() {
                    built.session.counts.permission_requests =
                        permission_requests(raw.into_iter().chain(subagent_raw));
                }
            }
            return Ok(built);
        }
        let mut built = match from(imported)? {
            Some(built) => Some(built),
            None => from(raw)?,
        };
        // Grok says its version only in the hooks.
        if let (Some(built), true) = (&mut built, dirs.source == crate::paths::GROK) {
            // The import wins, but only a hook can resolve a file-only MCP call.
            if imported.is_some() {
                resolve_grok_calls(
                    stem,
                    &mut built.session.tool_calls,
                    raw.into_iter().chain(subagent_raw),
                );
            }
            if built.session.agent_version.is_none() {
                let kept = crate::installed::file(&dirs.versions, stem);
                built.session.agent_version = crate::installed::noted(&kept);
            }
        }
        return Ok(built);
    }
    let from_raw = from(raw)?;
    if from_raw
        .as_ref()
        .is_some_and(|b| b.session.captured_from_start)
    {
        return Ok(from_raw);
    }
    // Only the capture knows that a session ran in the cloud, and for whom.
    let runtime = from_raw.as_ref().and_then(|b| b.runtime.clone());
    let mut from_import = from(imported)?;
    if let (Some(built), Some(runtime)) = (&mut from_import, &runtime) {
        normalize::apply_runtime(&mut built.session, runtime);
        built.runtime = Some(runtime.clone());
    }
    Ok(from_import.or(from_raw))
}

/// What became of one session in a sync.
enum Outcome {
    /// Already in the ledger as it should be.
    Unchanged(String),
    /// The session's id, and the name of its files.
    Synced(String, String),
    /// Nothing usable in its files.
    Empty,
    Failed(PathBuf, String),
}

/// The sessions that are in the ledger once a sync is done: their ids, and
/// the names of their files.
#[derive(Default)]
struct Present {
    ids: Vec<String>,
    stems: HashSet<String>,
}

/// Count `outcome` in `report`, and note the sessions that are in the ledger.
fn record(outcome: Outcome, report: &mut Report, present: &mut Present) {
    match outcome {
        Outcome::Unchanged(stem) => {
            report.unchanged += 1;
            present.ids.push(stem.clone());
            present.stems.insert(stem);
        }
        Outcome::Synced(id, stem) => {
            report.synced += 1;
            present.ids.push(id);
            present.stems.insert(stem);
        }
        Outcome::Empty => report.empty += 1,
        Outcome::Failed(source, reason) => report.failed.push((source, reason)),
    }
}

/// What syncing the sessions of one agent has in common.
struct Pass<'a> {
    dirs: &'a SourceDirs,
    raw: &'a BTreeMap<String, PathBuf>,
    imported: &'a BTreeMap<String, PathBuf>,
    built_with: &'a str,
    machine_id: &'a str,
    force: bool,
    /// What names the activity of shell commands (see `activity`).
    namer: &'a std::cell::RefCell<crate::activity::Namer>,
}

impl Pass<'_> {
    /// What the fingerprint keeps of the session's transcript: its size. An
    /// OpenCode transcript is the one database every session shares, which
    /// changes whenever any session does, so the stamp of this session that
    /// its import recorded stands in for it.
    fn transcript_bytes(&self, transcript: Option<&Path>, imported: Option<&PathBuf>) -> u64 {
        if self.dirs.source == crate::paths::OPENCODE {
            return imported
                .and_then(|path| crate::import::recorded_bytes(path))
                .unwrap_or(0);
        }
        transcript.map_or(0, transcript::tree_size)
    }

    /// The worktrees of its repository a session's paths are in, as kept
    /// beside its capture and its subagents' (see `worktrees`), and as it is
    /// looked at now, kept too for a rebuild once they are removed: where it
    /// ran is not there now, it is looked at when it is next rebuilt.
    fn worktrees(
        &self,
        stem: &str,
        subagent_raw: &[PathBuf],
        session: &crate::session::Session,
    ) -> BTreeSet<crate::worktrees::Top> {
        use crate::worktrees::{file, keep, kept, tops};
        let own = file(&self.dirs.worktrees, stem);
        let mut found = kept(&own);
        for raw in subagent_raw {
            if let Some(sub) = raw.file_stem() {
                found.extend(kept(&file(&self.dirs.worktrees, &sub.to_string_lossy())));
            }
        }
        if let Some(now) = tops(session) {
            if let Err(err) = keep(&own, &now) {
                // Kept in the ledger now, and looked at again on the next rebuild.
                if let Some(raw_root) = self.dirs.raw.parent() {
                    crate::capture::log_error(raw_root, &format!("worktrees: {err:#}"));
                }
            }
            found.extend(now);
        }
        found
    }

    /// Bring one session up to date. `subagent_raw` are the captures of
    /// subagents that are part of it.
    fn stem(&self, ledger: &mut Ledger, stem: &str, subagent_raw: &[PathBuf]) -> Result<Outcome> {
        let (raw, imported) = (self.raw.get(stem), self.imported.get(stem));
        let source_bytes =
            size(raw) + size(imported) + subagent_raw.iter().map(|p| size(Some(p))).sum::<u64>();
        // What Cursor calls the chat now: it keeps that apart from the
        // session's files, so a rename there changes none of them.
        let cursor_name = (self.dirs.source == crate::paths::CURSOR)
            .then(crate::paths::cursor_state_db)
            .flatten()
            .and_then(|db| crate::import_cursor::chat_name(&db, stem));
        if !self.force {
            if let Some(stored) = ledger.fingerprint(stem)? {
                let transcript_bytes = self
                    .transcript_bytes(stored.transcript_path.as_deref().map(Path::new), imported);
                let renamed = cursor_name.is_some() && ledger.title(stem)? != cursor_name;
                if stored.built_with == self.built_with
                    && stored.raw_bytes == source_bytes
                    && stored.transcript_bytes == transcript_bytes
                    && !renamed
                {
                    return Ok(Outcome::Unchanged(stem.to_string()));
                }
            }
        }
        let source = raw.or(imported).cloned().unwrap_or_default();
        Ok(match build(self.dirs, stem, raw, imported, subagent_raw) {
            Ok(Some(mut built)) => {
                built.session.machine_id = self.machine_id.to_string();
                // Files are named after their session. Anything else (a copy,
                // a renamed file) must not overwrite the real session.
                let expected = crate::capture::file_stem(Some(&built.session.session_id));
                if expected != stem {
                    let reason = format!("file name does not match its session id ({expected})");
                    return Ok(Outcome::Failed(source, reason));
                }
                let fingerprint = Fingerprint {
                    built_with: self.built_with.to_string(),
                    raw_bytes: source_bytes,
                    transcript_bytes: self
                        .transcript_bytes(built.transcript_path.as_deref(), imported),
                    transcript_path: built
                        .transcript_path
                        .map(|p| p.to_string_lossy().into_owned()),
                };
                let worktrees = self.worktrees(stem, subagent_raw, &built.session);
                // What a model said of a command before stands: it is asked once.
                // A record that cannot be read is none: this rebuild replaces it.
                // A ledger that cannot be read ends the sync, as one that cannot be
                // written does: nothing is rebuilt without the answers it holds.
                let before = ledger.kept(&built.session.session_id)?;
                // A chat deleted in Cursor keeps the name it had: nothing else
                // holds it.
                if self.dirs.source == crate::paths::CURSOR && built.session.title.is_none() {
                    built.session.title = before
                        .as_ref()
                        .and_then(|kept| kept.session.as_ref())
                        .and_then(|s| s.title.clone());
                }
                self.namer.borrow_mut().name(
                    &mut built.session,
                    &built.commands,
                    before.as_ref().and_then(|kept| kept.session.as_ref()),
                );
                // Another sync may have stored the session while this one waited
                // for the model: what it stored stands, with its answers.
                ledger.upsert_unless_changed(
                    &built.session,
                    &fingerprint,
                    &built.added_lines,
                    &worktrees,
                    before.as_ref(),
                )?;
                Outcome::Synced(built.session.session_id, stem.to_string())
            }
            Ok(None) => Outcome::Empty,
            Err(err) => Outcome::Failed(source, format!("{err:#}")),
        })
    }
}

/// Normalize every session whose capture, import or transcript changed since
/// it was last stored (or all of them with `force`).
#[cfg(test)]
pub fn run(
    sources: &[SourceDirs],
    ledger: &mut Ledger,
    machine_id: &str,
    force: bool,
) -> Result<Report> {
    run_with(
        sources,
        ledger,
        machine_id,
        force,
        &mut crate::activity::Namer::Off,
    )
}

/// As `run`, with the activity of shell commands named by `namer`.
pub fn run_with(
    sources: &[SourceDirs],
    ledger: &mut Ledger,
    machine_id: &str,
    force: bool,
    namer: &mut crate::activity::Namer,
) -> Result<Report> {
    // Shared by every session's pass, and handed back with what it learned.
    let asked = std::cell::RefCell::new(std::mem::replace(namer, crate::activity::Namer::Off));
    let report = run_naming(sources, ledger, machine_id, force, &asked);
    *namer = asked.into_inner();
    report
}

fn run_naming(
    sources: &[SourceDirs],
    ledger: &mut Ledger,
    machine_id: &str,
    force: bool,
    namer: &std::cell::RefCell<crate::activity::Namer>,
) -> Result<Report> {
    let mut report = Report::default();
    let built_with = built_with(machine_id);
    let mut present = Present::default();

    for dirs in sources {
        let raw = jsonl_files(&dirs.raw);
        let imported = jsonl_files(&dirs.imported);
        let mut stems: BTreeSet<&String> = raw.keys().chain(imported.keys()).collect();
        let mut roots = Roots::load(&dirs.imported);
        let subagents = match dirs.source.as_str() {
            crate::paths::CODEX => take_subagents(&raw, &imported, &mut stems, &mut roots),
            crate::paths::GROK => take_grok_subagents(dirs, &raw, &imported, &mut stems),
            crate::paths::OPENCODE => opencode_children(&imported, &mut stems),
            _ => Subagents::default(),
        };
        roots.save();
        let pass = Pass {
            dirs,
            raw: &raw,
            imported: &imported,
            built_with: &built_with,
            machine_id,
            force,
            namer,
        };
        for stem in stems {
            let extra = subagents.captures.get(stem).map_or(&[][..], Vec::as_slice);
            record(pass.stem(ledger, stem, extra)?, &mut report, &mut present);
        }
        // A thread that was left out of the sessions for its parent's sake
        // goes once the parent is in the ledger. Until then it keeps what it
        // has, which is all there is of the subagent's work: a parent that
        // came to nothing leaves it to stand alone. An OpenCode child session
        // is the same.
        for (subagent, parent) in &subagents.folded {
            let parent_is_in = present.stems.contains(parent);
            if parent_is_in {
                if ledger.fingerprint(subagent)?.is_some() {
                    report.removed += u64::from(ledger.remove(subagent, parent)?);
                }
            } else {
                record(pass.stem(ledger, subagent, &[])?, &mut report, &mut present);
            }
        }
    }
    // A full rebuild makes the ledger match the captures and imports exactly.
    // A normal sync never removes anything.
    if force {
        report.removed += ledger.retain(&present.ids)?;
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    struct Env {
        _dir: tempfile::TempDir,
        raw: PathBuf,
        facts: PathBuf,
        transcripts: PathBuf,
        ledger: Ledger,
    }

    fn env() -> Env {
        let dir = tempfile::tempdir().unwrap();
        let raw = dir.path().join("raw");
        fs::create_dir_all(&raw).unwrap();
        Env {
            raw,
            facts: dir.path().join("facts"),
            transcripts: dir.path().join("transcripts"),
            ledger: Ledger::open(&dir.path().join("l.db")).unwrap(),
            _dir: dir,
        }
    }

    impl Env {
        fn sync(&mut self, force: bool) -> Report {
            let dirs = SourceDirs {
                source: "claude-code".into(),
                raw: self.raw.clone(),
                imported: self.raw.with_file_name("imported"),
                facts: self.facts.clone(),
                worktrees: self.raw.with_file_name("worktrees"),
                versions: self.raw.with_file_name("agent-versions"),
            };
            run(&[dirs], &mut self.ledger, "machine-1", force).unwrap()
        }

        fn capture(&self, session: &str, prompts: usize) {
            let mut f = fs::File::create(self.raw.join(format!("{session}.jsonl"))).unwrap();
            for i in 0..prompts {
                let line = json!({
                    "hook": "UserPromptSubmit", "received_at": "2026-11-13T10:00:00Z",
                    "payload": { "session_id": session, "prompt_id": format!("p{i}"), "prompt": "hi",
                                 "transcript_path": self.transcripts.join(format!("{session}.jsonl")) }
                });
                writeln!(f, "{line}").unwrap();
            }
        }

        /// Append a response worth $20 (1M opus 5.5 output tokens) to a transcript file.
        fn spend(&self, relative: &str, id: &str) {
            let path = self.transcripts.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let row = json!({ "type": "assistant", "timestamp": "2026-11-13T10:00:00Z",
                "message": { "id": id, "model": "claude-opus-5-5", "usage": { "output_tokens": 1_000_000 } } });
            let mut f = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .unwrap();
            writeln!(f, "{row}").unwrap();
        }

        fn cost(&self, session: &str) -> Option<f64> {
            let record = self.ledger.get(session).unwrap().unwrap();
            record.cost.map(|c| c.total_usd)
        }
    }

    #[test]
    fn a_codex_subagents_capture_is_part_of_its_session() {
        let mut env = env();
        let main = env
            .transcripts
            .join("rollout-2026-11-16T12-00-00-main.jsonl");
        let child = env
            .transcripts
            .join("rollout-2026-11-16T12-00-05-sub.jsonl");
        fs::create_dir_all(&env.transcripts).unwrap();
        fs::write(&main, "{\"payload\":{\"session_id\":\"main\"}}\n").unwrap();
        fs::write(&child, "{\"payload\":{\"session_id\":\"main\"}}\n").unwrap();
        let capture = |session: &str, rollout: &Path, hook: &str| {
            let line = json!({
                "hook": hook, "received_at": "2026-11-16T12:00:00Z",
                "payload": { "session_id": session, "prompt_id": "p", "prompt": "hi",
                             "transcript_path": rollout }
            });
            let mut f = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(env.raw.join(format!("{session}.jsonl")))
                .unwrap();
            writeln!(f, "{line}").unwrap();
        };
        let dirs = || SourceDirs {
            source: "codex".into(),
            raw: env.raw.clone(),
            imported: env.raw.with_file_name("imported"),
            facts: env.facts.clone(),
            worktrees: env.raw.with_file_name("worktrees"),
            versions: env.raw.with_file_name("agent-versions"),
        };
        // until its parent is known, the subagent's thread is a session
        capture("sub", &child, "UserPromptSubmit");
        capture("sub", &child, "PermissionRequest");
        let alone = run(&[dirs()], &mut env.ledger, "machine-1", false).unwrap();
        assert_eq!(alone.synced, 1);
        assert!(env.ledger.get("sub").unwrap().is_some());
        // and may be uploaded as one
        let server = "https://sessionly.example.com";
        env.ledger.mark_uploaded("sub", server, "hash").unwrap();

        // the parent's own import is what makes it a session with subagents
        capture("main", &main, "UserPromptSubmit");
        let imports = env.raw.with_file_name("imported");
        fs::create_dir_all(&imports).unwrap();
        fs::copy(env.raw.join("main.jsonl"), imports.join("main.jsonl")).unwrap();
        let report = run(&[dirs()], &mut env.ledger, "machine-1", false).unwrap();
        assert_eq!((report.synced, report.removed), (1, 1));
        assert!(env.ledger.get("sub").unwrap().is_none());
        // the server still has it: that is noted, for the next upload
        // once it has the session the subagent is part of
        let noted = vec![crate::ledger::Withdrawal {
            session_id: "sub".into(),
            source: "codex".into(),
            part_of: "main".into(),
        }];
        assert_eq!(env.ledger.withdrawals(server).unwrap(), noted);
        // a rebuild reports it once, not twice
        let forced = run(&[dirs()], &mut env.ledger, "machine-1", true).unwrap();
        assert_eq!(forced.removed, 0);
        assert_eq!(env.ledger.withdrawals(server).unwrap(), noted);
        // should it be uploaded as a session again, the server keeps it
        env.ledger.mark_uploaded("sub", server, "hash").unwrap();
        assert!(env.ledger.withdrawals(server).unwrap().is_empty());
        let session = env.ledger.get("main").unwrap().unwrap();
        assert_eq!(session.counts.permission_requests, 1);
    }

    #[test]
    fn a_codex_subagent_stands_alone_while_its_parent_has_nothing() {
        let mut env = env();
        let main = env
            .transcripts
            .join("rollout-2026-11-16T12-00-00-main.jsonl");
        let child = env
            .transcripts
            .join("rollout-2026-11-16T12-00-05-sub.jsonl");
        fs::create_dir_all(&env.transcripts).unwrap();
        for path in [&main, &child] {
            fs::write(path, "{\"payload\":{\"session_id\":\"main\"}}\n").unwrap();
        }
        let line = json!({
            "hook": "UserPromptSubmit", "received_at": "2026-11-16T12:00:00Z",
            "payload": { "session_id": "sub", "prompt_id": "p", "prompt": "hi", "transcript_path": child }
        });
        fs::write(env.raw.join("sub.jsonl"), format!("{line}\n")).unwrap();
        // the parent has an import, but one with nothing to build a session from
        let imports = env.raw.with_file_name("imported");
        fs::create_dir_all(&imports).unwrap();
        fs::write(
            imports.join("main.jsonl"),
            "{\"payload\":{\"_unparsed\":\"x\"}}\n",
        )
        .unwrap();
        let dirs = SourceDirs {
            source: "codex".into(),
            raw: env.raw.clone(),
            imported: imports,
            facts: env.facts.clone(),
            worktrees: env.raw.with_file_name("worktrees"),
            versions: env.raw.with_file_name("agent-versions"),
        };
        let report = run(&[dirs], &mut env.ledger, "machine-1", false).unwrap();
        assert_eq!((report.synced, report.empty), (1, 1));
        assert!(env.ledger.get("sub").unwrap().is_some());
    }

    #[test]
    fn syncs_incrementally() {
        let mut env = env();
        env.capture("s1", 1);
        env.capture("s2", 1);
        fs::write(
            env.raw.join("_unknown.jsonl"),
            "{\"payload\":{\"_unparsed\":\"x\"}}\n",
        )
        .unwrap();

        let first = env.sync(false);
        assert_eq!((first.synced, first.unchanged, first.empty), (2, 0, 1));
        let second = env.sync(false);
        assert_eq!((second.synced, second.unchanged), (0, 2));

        env.capture("s1", 2); // s1 grew
        let third = env.sync(false);
        assert_eq!((third.synced, third.unchanged), (1, 1));
        let s1 = env.ledger.get("s1").unwrap().unwrap();
        assert_eq!(s1.counts.prompts, 2);
        assert_eq!(s1.machine_id, "machine-1");

        let forced = env.sync(true);
        assert_eq!(forced.synced, 2);
        assert!(forced.failed.is_empty());

        // A capture file that is deleted stays in the ledger until a full rebuild.
        fs::remove_file(env.raw.join("s2.jsonl")).unwrap();
        assert_eq!(env.sync(false).removed, 0);
        assert!(env.ledger.get("s2").unwrap().is_some());
        assert_eq!(env.sync(true).removed, 1);
        assert!(env.ledger.get("s2").unwrap().is_none());
        assert!(env.ledger.get("s1").unwrap().is_some());
    }

    #[test]
    fn the_worktrees_kept_beside_a_capture_are_in_the_ledger_and_in_a_rebuilt_one() {
        let mut env = env();
        env.capture("s1", 1);
        let dir = env.raw.with_file_name("worktrees");
        let at = crate::worktrees::file(&dir, "s1");
        let top = ("/r/scratch/wt".to_string(), "/r/main/.git".to_string());
        crate::worktrees::keep(&at, &[top.clone()].into()).unwrap();
        env.sync(false);
        assert_eq!(
            env.ledger.worktrees_of("s1").unwrap(),
            std::slice::from_ref(&top)
        );

        // The ledger deleted and rebuilt: the same.
        env.ledger = Ledger::open(&env.raw.with_file_name("rebuilt.db")).unwrap();
        env.sync(true);
        assert_eq!(env.ledger.worktrees_of("s1").unwrap(), [top]);
    }

    #[test]
    fn transcript_and_subagent_growth_trigger_a_resync() {
        let mut env = env();
        env.capture("s1", 1);
        env.spend("s1.jsonl", "m1");
        env.sync(false);
        assert_eq!(env.cost("s1"), Some(20.0));

        env.spend("s1/subagents/agent-a.jsonl", "m2");
        assert_eq!(env.sync(false).synced, 1);
        assert_eq!(env.cost("s1"), Some(40.0));
        assert_eq!(env.sync(false).unchanged, 1);
    }

    #[test]
    fn first_request_is_kept_after_claude_deletes_the_transcript() {
        let mut env = env();
        env.capture("s1", 1);
        fs::create_dir_all(&env.transcripts).unwrap();
        let path = env.transcripts.join("s1.jsonl");
        fs::write(
            &path,
            json!({"type":"assistant","message":{"id":"m1","model":"claude-opus-5-5",
            "usage":{"input_tokens":100,"cache_read_input_tokens":25}}})
            .to_string(),
        )
        .unwrap();
        env.sync(false);
        fs::remove_file(path).unwrap();
        env.sync(true);
        assert_eq!(
            env.ledger.get("s1").unwrap().unwrap().starting_context,
            Some(crate::session::StartingContext::first(125, 25))
        );
    }

    #[test]
    fn cost_is_kept_when_the_transcript_is_deleted_and_the_ledger_rebuilt() {
        let mut env = env();
        env.capture("s1", 1);
        env.spend("s1.jsonl", "m1");
        env.sync(false);
        fs::remove_dir_all(&env.transcripts).unwrap();

        assert_eq!(env.sync(false).synced, 1); // the change is noticed
        assert_eq!(env.cost("s1"), Some(20.0));
        assert_eq!(env.sync(false).unchanged, 1); // and it settles

        assert_eq!(env.sync(true).synced, 1); // a full rebuild keeps it too
        assert_eq!(env.cost("s1"), Some(20.0));

        env.spend("s1.jsonl", "m1"); // the transcript comes back, larger
        env.spend("s1.jsonl", "m2");
        assert_eq!(env.sync(false).synced, 1);
        assert_eq!(env.cost("s1"), Some(40.0));
    }

    #[test]
    fn a_copied_capture_file_does_not_replace_the_session() {
        let mut env = env();
        env.capture("s1", 2);
        fs::copy(env.raw.join("s1.jsonl"), env.raw.join("s1 copy.jsonl")).unwrap();
        let report = env.sync(false);
        assert_eq!(report.synced, 1);
        assert_eq!(report.failed.len(), 1);
        assert!(report.failed[0].1.contains("does not match"));
    }

    #[test]
    fn an_import_fills_in_for_a_capture_that_began_partway() {
        let mut env = env();
        let imported = env.raw.with_file_name("imported");
        fs::create_dir_all(&imported).unwrap();
        let event = |hook: &str, origin: Option<&str>, extra: serde_json::Value| {
            let mut payload = json!({ "session_id": "s1" });
            for (k, v) in extra.as_object().unwrap() {
                payload[k] = v.clone();
            }
            let mut record =
                json!({ "hook": hook, "received_at": "2026-11-13T10:00:00Z", "payload": payload });
            if let Some(origin) = origin {
                record["origin"] = json!(origin);
            }
            record.to_string() + "\n"
        };
        let prompt = |n: u32, origin| {
            event(
                "UserPromptSubmit",
                origin,
                json!({ "prompt_id": format!("p{n}"), "prompt": "x" }),
            )
        };
        let from = |env: &Env| env.ledger.get("s1").unwrap().unwrap();
        use crate::session::CapturedBy::{Hooks, Transcript};

        // Hooks installed mid-session: one prompt captured, no session start.
        fs::write(env.raw.join("s1.jsonl"), prompt(3, None)).unwrap();
        env.sync(false);
        assert_eq!(
            (from(&env).captured_by, from(&env).counts.prompts),
            (Hooks, 1)
        );

        // The import knows the whole session and takes over.
        let whole = event(
            "SessionStart",
            Some("transcript"),
            json!({ "source": "startup" }),
        ) + &prompt(1, Some("transcript"))
            + &prompt(2, Some("transcript"))
            + &prompt(3, Some("transcript"));
        fs::write(imported.join("s1.jsonl"), whole).unwrap();
        assert_eq!(env.sync(false).synced, 1);
        assert_eq!(
            (from(&env).captured_by, from(&env).counts.prompts),
            (Transcript, 3)
        );
        assert_eq!(env.sync(false).unchanged, 1);

        // A capture that saw the session start is preferred over an import.
        let complete =
            event("SessionStart", None, json!({ "source": "startup" })) + &prompt(1, None);
        fs::write(env.raw.join("s1.jsonl"), complete).unwrap();
        env.sync(false);
        assert_eq!(
            (from(&env).captured_by, from(&env).counts.prompts),
            (Hooks, 1)
        );

        // Import only.
        let start = event(
            "SessionStart",
            Some("transcript"),
            json!({ "session_id": "s2" }),
        );
        let asked = event(
            "UserPromptSubmit",
            Some("transcript"),
            json!({ "session_id": "s2", "prompt_id": "p1", "prompt": "x" }),
        );
        fs::write(imported.join("s2.jsonl"), start.clone() + &asked).unwrap();
        env.sync(false);
        assert_eq!(
            env.ledger.get("s2").unwrap().unwrap().captured_by,
            Transcript
        );

        // An agent opened and closed again, with nothing asked, is no session.
        fs::write(imported.join("s3.jsonl"), start.replace("s2", "s3")).unwrap();
        assert_eq!(env.sync(false).empty, 1);
        assert!(env.ledger.get("s3").unwrap().is_none());
    }

    #[test]
    fn grok_file_calls_use_their_own_capture_and_survive_read_errors() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = SourceDirs::in_data_dir(dir.path(), "grok");
        fs::create_dir_all(&dirs.raw).unwrap();
        fs::create_dir_all(&dirs.imported).unwrap();
        fs::write(dirs.imported.join("_parents.json"), r#"{"child":"main"}"#).unwrap();
        let start =
            json!({"hook":"SessionStart","payload":{"session_id":"main","subagents":["child"]}});
        let call = |id: &str, agent: Option<&str>| {
            json!({"hook":"PreToolUse","payload":{"session_id":"main",
            "agent_id":agent,"tool_use_id":id,"tool_name":"use_tool","tool_input":{"file":"args"}}})
        };
        fs::write(
            dirs.imported.join("main.jsonl"),
            format!(
                "{}\n{}\n{}\n",
                start,
                call("c1", None),
                call("c2", Some("child"))
            ),
        )
        .unwrap();
        let response = |id: &str| {
            json!({"hook":"PostToolUse","payload":{"tool_use_id":id,
            "tool_response":{"type":"MCP","server_name":"db","tool_name":"find"}}})
        };
        fs::write(
            dirs.raw.join("child.jsonl"),
            format!("{}\n{}\n", response("c1"), response("c2")),
        )
        .unwrap();
        let mut ledger = Ledger::open(&dir.path().join("l.db")).unwrap();
        for unreadable in [false, true] {
            if unreadable {
                fs::create_dir(dirs.raw.join("main.jsonl")).unwrap();
            }
            let report = run(std::slice::from_ref(&dirs), &mut ledger, "m", true).unwrap();
            assert!(report.failed.is_empty());
            let calls = ledger.get("main").unwrap().unwrap().tool_calls;
            assert_eq!(calls[0].tool, "use_tool");
            assert_eq!(calls[1].tool, "mcp__db__find");
        }
    }

    #[test]
    fn other_agents_prefer_their_import_and_keep_their_name() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = SourceDirs::in_data_dir(dir.path(), "grok");
        fs::create_dir_all(&dirs.raw).unwrap();
        fs::create_dir_all(&dirs.imported).unwrap();
        let line = |origin: Option<&str>, prompt: u32| {
            let mut record = json!({ "hook": "UserPromptSubmit", "received_at": "2026-11-13T10:00:00Z",
                "payload": { "session_id": "g1", "prompt_id": format!("p{prompt}"), "prompt": "x" } });
            if let Some(origin) = origin {
                record["origin"] = json!(origin);
            }
            record.to_string() + "\n"
        };
        // The hooks saw the session start, but Grok's own files hold more.
        let start = json!({ "hook": "SessionStart", "payload": { "session_id": "g1", "source": "startup" } });
        fs::write(
            dirs.raw.join("g1.jsonl"),
            start.to_string() + "\n" + &line(None, 1),
        )
        .unwrap();
        let mut ledger = Ledger::open(&dir.path().join("l.db")).unwrap();
        run(std::slice::from_ref(&dirs), &mut ledger, "m", false).unwrap();
        let hooks_only = ledger.get("g1").unwrap().unwrap();
        assert_eq!(
            (hooks_only.source.as_str(), hooks_only.counts.prompts),
            ("grok", 1)
        );

        fs::write(
            dirs.imported.join("g1.jsonl"),
            line(Some("transcript"), 1) + &line(Some("transcript"), 2),
        )
        .unwrap();
        run(&[dirs], &mut ledger, "m", false).unwrap();
        let imported = ledger.get("g1").unwrap().unwrap();
        assert_eq!(imported.counts.prompts, 2);
        assert_eq!(imported.captured_by, crate::session::CapturedBy::Transcript);
        assert_eq!(imported.source, "grok");
    }

    #[test]
    fn a_grok_session_has_the_version_kept_as_it_started() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = SourceDirs::in_data_dir(dir.path(), "grok");
        fs::create_dir_all(&dirs.raw).unwrap();
        fs::create_dir_all(&dirs.imported).unwrap();
        let line = |session: &str, origin: Option<&str>| {
            let mut record = json!({ "hook": "UserPromptSubmit", "received_at": "2026-11-13T10:00:00Z",
                "payload": { "session_id": session, "prompt_id": "p1", "prompt": "x" } });
            if let Some(origin) = origin {
                record["origin"] = json!(origin);
            }
            record.to_string() + "\n"
        };
        let mut ledger = Ledger::open(&dir.path().join("l.db")).unwrap();
        let sync = |ledger: &mut Ledger, force: bool| {
            let report = run(std::slice::from_ref(&dirs), ledger, "m", force).unwrap();
            (report.synced, report.failed.len())
        };
        let version = |ledger: &Ledger, id: &str| ledger.get(id).unwrap().unwrap().agent_version;

        // Its folder is gone, or was never read: the capture is all there is.
        // No version was kept for the second: the hooks did not see it start.
        let (g1, g2) = (dirs.raw.join("g1.jsonl"), dirs.raw.join("g2.jsonl"));
        fs::write(&g1, line("g1", None)).unwrap();
        fs::write(&g2, line("g2", None)).unwrap();
        let kept = crate::installed::file(&dirs.versions, "g1");
        crate::installed::note(&kept, "1.0.77").unwrap();
        assert_eq!(sync(&mut ledger, false), (2, 0));
        assert_eq!(version(&ledger, "g1").as_deref(), Some("1.0.77"));
        assert_eq!(version(&ledger, "g2"), None);

        // Grok's own files hold more of the session, but not that.
        let imported = dirs.imported.join("g1.jsonl");
        fs::write(imported, line("g1", Some("transcript"))).unwrap();
        assert_eq!(sync(&mut ledger, false), (1, 0));
        let built = ledger.get("g1").unwrap().unwrap();
        assert_eq!(built.captured_by, crate::session::CapturedBy::Transcript);
        assert_eq!(built.agent_version.as_deref(), Some("1.0.77"));

        // The capture deleted, the session is built again with the version
        // it started on, in a ledger made anew as well.
        fs::remove_file(&g1).unwrap();
        assert_eq!(sync(&mut ledger, true), (2, 0));
        assert_eq!(version(&ledger, "g1").as_deref(), Some("1.0.77"));
        let mut anew = Ledger::open(&dir.path().join("anew.db")).unwrap();
        assert_eq!(sync(&mut anew, false), (2, 0));
        assert_eq!(version(&anew, "g1").as_deref(), Some("1.0.77"));

        // A subagent standing alone has what was kept as it was started, which
        // may be after the session that started it was opened again on a later Grok.
        fs::write(dirs.raw.join("r1.jsonl"), line("r1", None)).unwrap();
        let parents = BTreeMap::from([("r1".to_string(), "g1".to_string())]);
        crate::import_grok::save_parents(&dirs.imported, &parents).unwrap();
        assert_eq!(sync(&mut ledger, false), (1, 0));
        assert_eq!(version(&ledger, "r1"), None);
        crate::installed::note(&crate::installed::file(&dirs.versions, "r1"), "1.0.90").unwrap();
        assert_eq!(sync(&mut ledger, true), (3, 0));
        assert_eq!(version(&ledger, "r1").as_deref(), Some("1.0.90"));
        assert_eq!(version(&ledger, "g1").as_deref(), Some("1.0.77"));

        // What is kept cannot be read: the session is built all the same, with none.
        fs::remove_file(&kept).unwrap();
        fs::create_dir(&kept).unwrap();
        assert_eq!(sync(&mut ledger, true), (3, 0));
        assert_eq!(version(&ledger, "g1"), None);
    }

    #[test]
    fn a_grok_subagent_is_no_session_once_its_parent_is_imported() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = SourceDirs::in_data_dir(dir.path(), "grok");
        fs::create_dir_all(&dirs.raw).unwrap();
        fs::create_dir_all(&dirs.imported).unwrap();
        let line = |session: &str, origin: Option<&str>| {
            let mut record = json!({ "hook": "UserPromptSubmit", "received_at": "2026-11-13T10:00:00Z",
                "payload": { "session_id": session, "prompt_id": "p1", "prompt": "x" } });
            if let Some(origin) = origin {
                record["origin"] = json!(origin);
            }
            record.to_string() + "\n"
        };
        // Its hooks captured it, and an older import had it alone: it was a session.
        fs::write(dirs.raw.join("r1.jsonl"), line("r1", None)).unwrap();
        fs::write(
            dirs.imported.join("r1.jsonl"),
            line("r1", Some("transcript")),
        )
        .unwrap();
        let mut ledger = Ledger::open(&dir.path().join("l.db")).unwrap();
        run(std::slice::from_ref(&dirs), &mut ledger, "m", false).unwrap();
        assert!(ledger.get("r1").unwrap().is_some());
        ledger.mark_uploaded("r1", "https://s", "h").unwrap();

        // Named as its parent's, it stays while the parent's import does not say it read it in.
        fs::write(
            dirs.imported.join("g1.jsonl"),
            line("g1", Some("transcript")),
        )
        .unwrap();
        let parents = BTreeMap::from([("r1".to_string(), "g1".to_string())]);
        crate::import_grok::save_parents(&dirs.imported, &parents).unwrap();
        let report = run(std::slice::from_ref(&dirs), &mut ledger, "m", false).unwrap();
        assert_eq!(report.removed, 0);
        assert!(ledger.get("r1").unwrap().is_some());

        // Read into its parent, it goes; and is not made again from its capture.
        let start = json!({ "hook": "SessionStart", "origin": "transcript", "received_at": "2026-11-13T10:00:00Z",
            "payload": { "session_id": "g1", "source": "startup", "subagents": ["r1"] } });
        fs::write(
            dirs.imported.join("g1.jsonl"),
            start.to_string() + "\n" + &line("g1", Some("transcript")),
        )
        .unwrap();
        let report = run(std::slice::from_ref(&dirs), &mut ledger, "m", false).unwrap();
        assert_eq!((report.synced, report.removed), (1, 1));
        assert!(ledger.get("g1").unwrap().is_some() && ledger.get("r1").unwrap().is_none());
        // The server it went to gets it taken back, as part of its parent.
        let back = ledger.withdrawals("https://s").unwrap();
        let back: Vec<_> = back
            .iter()
            .map(|w| (w.session_id.as_str(), w.part_of.as_str()))
            .collect();
        assert_eq!(back, [("r1", "g1")]);
        let again = run(std::slice::from_ref(&dirs), &mut ledger, "m", false).unwrap();
        assert_eq!((again.synced, again.removed), (0, 0));
        assert!(ledger.get("r1").unwrap().is_none());
    }

    #[test]
    fn a_codex_import_takes_its_permission_requests_from_the_hooks() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = SourceDirs::in_data_dir(dir.path(), "codex");
        fs::create_dir_all(&dirs.raw).unwrap();
        fs::create_dir_all(&dirs.imported).unwrap();
        let record = |hook: &str, origin: &str| {
            json!({ "hook": hook, "origin": origin, "received_at": "2026-11-16T10:00:00Z",
                    "payload": { "session_id": "x1", "prompt_id": "t1", "prompt": "x", "tool_name": "Bash" } })
            .to_string()
                + "\n"
        };
        fs::write(
            dirs.imported.join("x1.jsonl"),
            record("UserPromptSubmit", "transcript"),
        )
        .unwrap();
        let mut ledger = Ledger::open(&dir.path().join("l.db")).unwrap();
        run(std::slice::from_ref(&dirs), &mut ledger, "m", false).unwrap();
        let asked = |ledger: &Ledger| {
            let session = ledger.get("x1").unwrap().unwrap();
            (session.captured_by, session.counts.permission_requests)
        };
        use crate::session::CapturedBy::Transcript;
        assert_eq!(asked(&ledger), (Transcript, 0));

        fs::write(
            dirs.raw.join("x1.jsonl"),
            record("PermissionRequest", "hook")
                + &record("PreToolUse", "hook")
                + &record("PermissionRequest", "hook"),
        )
        .unwrap();
        run(&[dirs], &mut ledger, "m", false).unwrap();
        assert_eq!(asked(&ledger), (Transcript, 2));
    }

    #[test]
    fn a_codex_import_takes_what_its_shell_commands_changed_from_the_hooks() {
        use serde_json::Value;
        let dir = tempfile::tempdir().unwrap();
        let dirs = SourceDirs::in_data_dir(dir.path(), "codex");
        fs::create_dir_all(&dirs.raw).unwrap();
        fs::create_dir_all(&dirs.imported).unwrap();
        let record = |hook: &str, origin: &str, at: u32, more: Value| {
            let mut payload = json!({ "session_id": "x1", "prompt_id": "t1", "cwd": "/repo" });
            payload
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            json!({ "hook": hook, "origin": origin, "payload": payload,
                    "received_at": format!("2026-11-16T10:00:{at:02}Z") })
        };
        let shell = |id: &str| json!({ "tool_use_id": id, "tool_name": "Bash", "tool_input": { "command": "sed -i s/a/b/ a.txt" } });
        let write = |path: PathBuf, records: &[Value]| {
            let lines: Vec<String> = records.iter().map(Value::to_string).collect();
            fs::write(path, lines.join("\n") + "\n").unwrap();
        };
        // Codex's own file: the command, and nothing of what it changed.
        write(
            dirs.imported.join("x1.jsonl"),
            &[
                record(
                    "UserPromptSubmit",
                    "transcript",
                    0,
                    json!({ "prompt": "x" }),
                ),
                record("PreToolUse", "transcript", 1, shell("c1")),
                record("PostToolUse", "transcript", 2, shell("c1")),
                record("PreToolUse", "transcript", 3, shell("c2")),
                record("PostToolUse", "transcript", 4, shell("c2")),
            ],
        );
        let mut ledger = Ledger::open(&dir.path().join("l.db")).unwrap();
        run(std::slice::from_ref(&dirs), &mut ledger, "m", false).unwrap();
        assert_eq!(ledger.get("x1").unwrap().unwrap().files, []);

        // The capture looked at the files around the first command.
        let mut ended = record("PostToolUse", "hook", 2, shell("c1"));
        ended["changes"] =
            json!([{ "path": "/repo/a.txt", "status": "M", "lines": ["-a", "+b", "+c"] }]);
        write(
            dirs.raw.join("x1.jsonl"),
            &[record("PreToolUse", "hook", 1, shell("c1")), ended],
        );
        run(&[dirs], &mut ledger, "m", false).unwrap();
        let session = ledger.get("x1").unwrap().unwrap();
        assert_eq!(session.captured_by, crate::session::CapturedBy::Transcript);
        let files: Vec<_> = session
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.lines_added, f.lines_removed))
            .collect();
        assert_eq!(files, [("/repo/a.txt", 2, 1)]);
        let lines: Vec<_> = session.tool_calls.iter().map(|c| c.lines_added).collect();
        assert_eq!(lines, [2, 0]);
    }

    #[test]
    fn missing_raw_dir_is_fine() {
        let mut env = env();
        env.raw = env.raw.join("nope");
        assert_eq!(env.sync(false), Report::default());
    }
}
