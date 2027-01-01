//! Backfill: rebuild a session's activity from the files an agent keeps about
//! it, for sessions the hooks did not capture (or captured only partly).
//!
//! Each agent's session files are turned into the same event records the
//! capture hook writes, so everything downstream (normalizing, rewrite rate,
//! ledger) works unchanged. The records are saved under `imported/<agent>/`,
//! which makes an imported session as durable as a captured one: it survives
//! the agent deleting its files. Tool results are reduced to what normalizing
//! needs, so the saved file is far smaller than the original.
//!
//! This file has the shared parts and Claude Code's transcripts; Grok,
//! Cursor, Codex and OpenCode are in `import_grok`, `import_cursor`,
//! `import_codex` and `import_opencode`.
//!
//! What a Claude Code transcript cannot tell us: permission prompts that were
//! approved, and when the session ended.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::Result;
use serde_json::{json, Value};

use crate::paths::{CLAUDE_CODE, CODEX, CURSOR, GROK, OPENCODE};
use crate::transcript::{self, Facts};

/// Rows a user row can be besides a prompt the person typed.
const NOT_A_PROMPT_PREFIXES: &[&str] = &[
    "<local-command-",
    "<command-name>",
    "<command-message>",
    "<task-notification",
    "<system-reminder",
    "[Request interrupted",
    "Caveat: ",
];

fn text_of(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// True for a user row that is something the person asked, not a tool result,
/// a notification or text Claude Code inserted.
fn is_prompt(row: &Value) -> bool {
    if row["isMeta"].as_bool() == Some(true) || row["isCompactSummary"].as_bool() == Some(true) {
        return false;
    }
    let content = &row["message"]["content"];
    let has_tool_result = content
        .as_array()
        .is_some_and(|blocks| blocks.iter().any(|b| b["type"] == "tool_result"));
    if has_tool_result {
        return false;
    }
    match row["turnOrigin"].as_str() {
        Some("human" | "sdk") => true,
        Some(_) => false,
        // Older transcripts have no origin: go by what the text looks like.
        None => {
            let text = text_of(content);
            let text = text.trim_start();
            !text.is_empty() && !NOT_A_PROMPT_PREFIXES.iter().any(|p| text.starts_with(p))
        }
    }
}

/// True for the row Claude Code writes when the person interrupts a turn.
fn is_interrupt(row: &Value) -> bool {
    text_of(&row["message"]["content"])
        .trim_start()
        .starts_with("[Request interrupted")
}

/// A tool result reduced to what normalizing reads, plus its original size.
fn slim_result(result: &Value) -> Value {
    let mut slim = json!({ "_bytes": result.to_string().len() });
    // `agentId`: the subagent an Agent call, or a skill that forks, started.
    for key in ["type", "structuredPatch", "interrupted", "agentId"] {
        if let Some(value) = result.get(key) {
            slim[key] = value.clone();
        }
    }
    slim
}

/// Collects the events of one imported session.
pub(crate) struct Builder {
    source: &'static str,
    session_id: String,
    events: Vec<(String, Value)>,
}

impl Builder {
    pub(crate) fn new(source: &'static str, session_id: &str) -> Builder {
        Builder {
            source,
            session_id: session_id.to_string(),
            events: Vec::new(),
        }
    }

    /// Add an event. `at` is an RFC 3339 time, or empty if the source has none.
    pub(crate) fn push(&mut self, at: &str, hook: &str, mut payload: Value) {
        payload["session_id"] = json!(self.session_id);
        payload["hook_event_name"] = json!(hook);
        self.events.push((
            at.to_string(),
            json!({
                "v": crate::capture::RECORD_VERSION,
                "source": self.source,
                "origin": "transcript",
                "received_at": if at.is_empty() { Value::Null } else { json!(at) },
                "hook": hook,
                "session_id": self.session_id,
                "payload": payload,
            }),
        ));
    }

    /// Add `value` under `key` to the event added last, beside its payload.
    pub(crate) fn note(&mut self, key: &str, value: Value) {
        if let Some((_, event)) = self.events.last_mut() {
            event[key] = value;
        }
    }

    /// The time of the earliest event added so far that has one.
    pub(crate) fn earliest(&self) -> Option<&str> {
        self.events
            .iter()
            .map(|(at, _)| at.as_str())
            .filter(|at| !at.is_empty())
            .min()
    }

    /// The events in time order, with the session start first among equals.
    /// The sort is stable, so events pushed in order stay in order.
    pub(crate) fn finish(mut self) -> Vec<Value> {
        self.events.sort_by(|a, b| {
            let rank = |e: &Value| u8::from(e["hook"] != "SessionStart");
            a.0.cmp(&b.0).then(rank(&a.1).cmp(&rank(&b.1)))
        });
        self.events.into_iter().map(|(_, event)| event).collect()
    }

    /// The events as they were added, for a source where only some have a time.
    pub(crate) fn in_order(self) -> Vec<Value> {
        self.events.into_iter().map(|(_, event)| event).collect()
    }
}

/// Patch lines (`+added`, `-removed`) taking `old` to `new`, comparing lines
/// as a multiset. Order is not kept; what the rest of the pipeline needs is
/// which lines appeared and which went away.
pub(crate) fn patch_lines(old: &str, new: &str) -> Vec<String> {
    let mut remaining: HashMap<&str, i64> = HashMap::new();
    for line in old.lines() {
        *remaining.entry(line).or_insert(0) += 1;
    }
    let mut patch = Vec::new();
    for line in new.lines() {
        match remaining.get_mut(line) {
            Some(n) if *n > 0 => *n -= 1,
            _ => patch.push(format!("+{line}")),
        }
    }
    for line in old.lines() {
        if let Some(n) = remaining.get_mut(line).filter(|n| **n > 0) {
            *n -= 1;
            patch.push(format!("-{line}"));
        }
    }
    patch
}

/// The result of a file edit as normalizing expects it. `created` marks a
/// file that did not exist before.
pub(crate) fn edit_result(old: &str, new: &str, created: bool) -> Value {
    let mut result = json!({
        "structuredPatch": [{ "lines": patch_lines(old, new) }],
        "_bytes": new.len(),
    });
    if created {
        result["type"] = json!("create");
    }
    result
}

/// Long strings in a tool's input, cut down: the import keeps what was asked
/// for, not whole files.
pub(crate) fn slim_input(input: &Value) -> Value {
    const KEEP: usize = 500;
    match input {
        Value::String(text) if text.len() > KEEP => {
            let end = (0..=KEEP)
                .rev()
                .find(|i| text.is_char_boundary(*i))
                .unwrap_or(0);
            json!(format!("{}…", &text[..end]))
        }
        Value::Array(items) => items.iter().map(slim_input).collect(),
        Value::Object(map) => map
            .iter()
            .map(|(k, v)| (k.clone(), slim_input(v)))
            .collect::<serde_json::Map<_, _>>()
            .into(),
        other => other.clone(),
    }
}

/// Read one transcript file (the main one, or a subagent's) into events.
fn read_file(
    path: &Path,
    agent: Option<(&str, Option<&str>)>,
    out: &mut Builder,
) -> Result<FileFacts> {
    let mut facts = FileFacts::default();
    // tool_use_id -> (name, input, timestamp)
    let mut calls: HashMap<String, (String, Value, String)> = HashMap::new();
    let mut prompt_id: Option<String> = None;
    // The turn in progress: its prompt id, and when the model last finished
    // an answer in it. Headless runs write no turn-duration row, so that
    // finish is the only sign the turn ended.
    let mut open_turn: Option<Value> = None;
    let mut answered_at: Option<String> = None;
    // The prompt the person sent last, and whether the model went on after
    // its turn ended (a background task finished): that is the same turn
    // taken up again, not a prompt.
    let mut asked: Option<Value> = None;
    let mut taken_up = false;
    let with_agent = |mut payload: Value| {
        if let Some((id, kind)) = agent {
            payload["agent_id"] = json!(id);
            payload["agent_type"] = json!(kind.unwrap_or_default());
        }
        payload
    };

    crate::jsonl::for_each(path, |row| {
        let Some(at) = row["timestamp"].as_str() else {
            match row["type"].as_str() {
                Some("custom-title") => {
                    facts.custom_title = row["customTitle"].as_str().map(String::from)
                }
                Some("ai-title") => facts.ai_title = row["aiTitle"].as_str().map(String::from),
                _ => {}
            }
            return;
        };
        if facts.first_at.is_none() {
            facts.first_at = Some(at.to_string());
        }
        facts.last_at = Some(at.to_string());
        if facts.cwd.is_none() {
            facts.cwd = row["cwd"].as_str().map(String::from);
        }
        // A task notification has its own id, but work it sets going while
        // a prompt is still being answered belongs to that prompt. Once the
        // turn has stopped, the notification's work is its own turn, as
        // the hooks record it.
        // Legacy slash commands have a turn ID even though the tagged
        // text is excluded from the person's prompt previews.
        let command = row["type"] == "user"
            && row["turnOrigin"].is_null()
            && row["isMeta"] != true
            && row["isCompactSummary"] != true
            && {
                let text = text_of(&row["message"]["content"]);
                let start = text.trim_start();
                start.starts_with("<command-name>") || start.starts_with("<command-message>")
            };
        if agent.is_some() || open_turn.is_none() || command {
            if let Some(id) = row["promptId"].as_str() {
                prompt_id = Some(id.to_string());
            }
        }
        match row["type"].as_str() {
            Some("user") if is_prompt(&row) && agent.is_none() => {
                if let (Some(id), Some(done)) = (open_turn.take(), answered_at.take()) {
                    out.push(&done, "Stop", json!({ "prompt_id": id }));
                }
                prompt_id = row["promptId"].as_str().map(String::from);
                open_turn = Some(row["promptId"].clone());
                asked = open_turn.clone();
                taken_up = false;
                answered_at = None;
                let mut payload = json!({
                    "prompt_id": row["promptId"],
                    "prompt": text_of(&row["message"]["content"]),
                });
                if let Some(mode) = row["permissionMode"].as_str() {
                    payload["permission_mode"] = json!(mode);
                }
                out.push(at, "UserPromptSubmit", payload);
            }
            Some("user") => {
                // The person stopped the turn: it writes no duration row, and
                // is over. What a background task does after it is not its.
                if agent.is_none() && is_interrupt(&row) {
                    // Where it ended, for a turn that was not seen to stop:
                    // nothing after this is its (see `active_ms`).
                    let id = open_turn
                        .clone()
                        .or_else(|| asked.clone().filter(|_| taken_up));
                    if let Some(id) = id {
                        out.push(at, "TurnInterrupted", json!({ "prompt_id": id }));
                    }
                    open_turn = None;
                    answered_at = None;
                    asked = None;
                    taken_up = false;
                }
                if let Some(mut command) =
                    crate::reviews::command_row(&row).filter(|_| agent.is_none())
                {
                    command["prompt_id"] = row["promptId"].clone();
                    out.push(at, "UserPromptExpansion", command);
                }
                let blocks = row["message"]["content"].as_array();
                for block in blocks
                    .into_iter()
                    .flatten()
                    .filter(|b| b["type"] == "tool_result")
                {
                    let Some(id) = block["tool_use_id"].as_str() else {
                        continue;
                    };
                    let Some((name, input, started)) = calls.remove(id) else {
                        continue;
                    };
                    let mut payload = with_agent(json!({
                        "prompt_id": prompt_id,
                        "tool_use_id": id,
                        "tool_name": name,
                        "tool_input": input,
                    }));
                    let elapsed = || {
                        let parse = |t: &str| chrono::DateTime::parse_from_rfc3339(t).ok();
                        Some((parse(at)? - parse(&started)?).num_milliseconds().max(0))
                    };
                    if let Some(ms) = elapsed() {
                        payload["duration_ms"] = json!(ms);
                    }
                    let error = text_of(&block["content"]);
                    let hook = match row["toolDenialKind"].as_str() {
                        Some("user-rejected") => "ToolRejected",
                        Some("automode-blocked" | "permission-rule") => {
                            payload["reason"] = json!(error);
                            "PermissionDenied"
                        }
                        Some("interrupted") => {
                            payload["error"] = json!(error);
                            payload["is_interrupt"] = json!(true);
                            "PostToolUseFailure"
                        }
                        _ if block["is_error"].as_bool() == Some(true) => {
                            payload["error"] = json!(error);
                            "PostToolUseFailure"
                        }
                        _ => {
                            payload["tool_response"] = slim_result(&row["toolUseResult"]);
                            "PostToolUse"
                        }
                    };
                    out.push(at, hook, payload);
                }
            }
            Some("assistant") => {
                if agent.is_none() && row["message"]["stop_reason"] == "end_turn" {
                    answered_at = Some(at.to_string());
                }
                if let Some(id) = asked.as_ref().filter(|_| agent.is_none()) {
                    if open_turn.is_none() && !taken_up {
                        taken_up = true;
                        out.push(at, "TurnResumed", json!({ "prompt_id": id }));
                    }
                }
                let blocks = row["message"]["content"].as_array();
                for block in blocks
                    .into_iter()
                    .flatten()
                    .filter(|b| b["type"] == "tool_use")
                {
                    let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str())
                    else {
                        continue;
                    };
                    let input = block["input"].clone();
                    calls.insert(
                        id.to_string(),
                        (name.to_string(), input.clone(), at.to_string()),
                    );
                    out.push(
                        at,
                        "PreToolUse",
                        with_agent(json!({
                            "prompt_id": prompt_id,
                            "tool_use_id": id,
                            "tool_name": name,
                            "tool_input": input,
                        })),
                    );
                }
            }
            Some("system") if agent.is_none() => match row["subtype"].as_str() {
                Some("local_command") => {
                    if let Some(mut command) = crate::reviews::command_row(&row) {
                        command["prompt_id"] = row["promptId"].clone();
                        out.push(at, "UserPromptExpansion", command);
                    }
                }
                // The turn is the prompt's, whatever came in it since (a
                // background task's notification has an id of its own).
                Some("turn_duration") => {
                    let id = open_turn
                        .take()
                        .or_else(|| asked.clone().filter(|_| taken_up))
                        .unwrap_or_else(|| json!(prompt_id));
                    taken_up = false;
                    out.push(at, "Stop", json!({ "prompt_id": id }));
                }
                Some("compact_boundary") => out.push(at, "PostCompact", json!({})),
                _ => {}
            },
            _ => {}
        }
    })?;
    if let (Some(id), Some(done)) = (open_turn, answered_at) {
        out.push(&done, "Stop", json!({ "prompt_id": id }));
    }
    Ok(facts)
}

#[derive(Default)]
struct FileFacts {
    first_at: Option<String>,
    last_at: Option<String>,
    cwd: Option<String>,
    custom_title: Option<String>,
    ai_title: Option<String>,
}

/// The session's activity as capture records, in time order. Empty if the
/// transcript has no dated rows.
pub fn events_from_transcript(path: &Path) -> Result<Vec<Value>> {
    let session_id = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut out = Builder::new(CLAUDE_CODE, &session_id);
    let main = read_file(path, None, &mut out)?;
    let Some(started) = main.first_at.clone() else {
        return Ok(Vec::new());
    };

    let subagent_dir = path.with_extension("").join("subagents");
    let mut files: Vec<PathBuf> = fs::read_dir(&subagent_dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect();
    files.sort();
    for file in files {
        let stem = file
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let agent_id = stem.strip_prefix("agent-").unwrap_or(&stem).to_string();
        let meta: Value = fs::read_to_string(file.with_extension("meta.json"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or(Value::Null);
        let agent_type = meta["agentType"].as_str();
        let facts = read_file(&file, Some((&agent_id, agent_type)), &mut out)?;
        let identity =
            json!({ "agent_id": agent_id, "agent_type": agent_type.unwrap_or_default() });
        if let (Some(first), Some(last)) = (facts.first_at, facts.last_at) {
            out.push(&first, "SubagentStart", identity.clone());
            out.push(&last, "SubagentStop", identity);
        }
    }

    let mut start = json!({
        "source": "startup",
        "transcript_path": path,
        // used to notice that the transcript has grown since the import
        "transcript_bytes": transcript::tree_size(path),
    });
    if let Some(cwd) = &main.cwd {
        start["cwd"] = json!(cwd);
    }
    if let Some(title) = main.custom_title.or(main.ai_title) {
        start["session_title"] = json!(title);
    }
    out.push(&started, "SessionStart", start);

    Ok(out.finish())
}

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub imported: u64,
    pub up_to_date: u64,
    /// Sessions with nothing to import.
    pub empty: u64,
    pub failed: Vec<(PathBuf, String)>,
    /// How many sessions were imported, per agent.
    pub by_source: BTreeMap<String, u64>,
}

/// Where each agent keeps its session files. `None` means not installed.
#[derive(Debug, Default, Clone)]
pub struct AgentHomes {
    /// `~/.claude/projects`
    pub claude_projects: Option<PathBuf>,
    /// `~/.grok/sessions`
    pub grok_sessions: Option<PathBuf>,
    /// `~/.cursor/projects`
    pub cursor_projects: Option<PathBuf>,
    /// `~/.codex`, which has `sessions` and `archived_sessions`
    pub codex_home: Option<PathBuf>,
    /// OpenCode's `opencode.db`, when that file exists.
    pub opencode_db: Option<PathBuf>,
}

impl AgentHomes {
    pub fn detect() -> AgentHomes {
        let home = crate::paths::home_dir();
        let existing = |path: Option<PathBuf>| path.filter(|p| p.is_dir());
        AgentHomes {
            claude_projects: existing(transcript::claude_config_dir().map(|d| d.join("projects"))),
            grok_sessions: existing(crate::paths::grok_home().map(|d| d.join("sessions"))),
            cursor_projects: existing(home.as_ref().map(|h| h.join(".cursor").join("projects"))),
            codex_home: existing(crate::paths::codex_home()),
            opencode_db: crate::paths::opencode_db().filter(|path| path.is_file()),
        }
    }
}

/// Raised when an importer reads more, or differently, from the same files,
/// so that sessions imported by an older binary are imported again.
const IMPORT_VERSION: u64 = 19;

fn import_start(import_file: &Path) -> Option<Value> {
    use std::io::BufRead;
    let mut line = String::new();
    std::io::BufReader::new(fs::File::open(import_file).ok()?)
        .read_line(&mut line)
        .ok()?;
    serde_json::from_str(&line).ok()
}

/// The source file, its size, the importer's version and the stamp of the
/// session's name recorded in an import file's first record.
fn imported_from(record: &Value) -> Option<(PathBuf, u64, u64, u64)> {
    let payload = &record["payload"];
    Some((
        PathBuf::from(payload["transcript_path"].as_str()?),
        payload["transcript_bytes"].as_u64()?,
        payload["import_version"].as_u64().unwrap_or(1),
        payload["name_hash"]
            .as_str()
            .and_then(|hex| u64::from_str_radix(hex, 16).ok())
            .unwrap_or(0),
    ))
}

/// The size or stamp of its source that an import file records.
pub(crate) fn recorded_bytes(import_file: &Path) -> Option<u64> {
    imported_from(&import_start(import_file)?).map(|(_, bytes, _, _)| bytes)
}

/// Write `events` as an import file, replacing any earlier one in one step.
fn write_import(import_file: &Path, events: &[Value]) -> Result<()> {
    use std::io::Write;
    if let Some(dir) = import_file.parent() {
        crate::paths::create_private_dir(dir)?;
    }
    let tmp = import_file.with_extension(format!("jsonl.{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = std::io::BufWriter::new(options.open(&tmp)?);
    for event in events {
        serde_json::to_writer(&mut out, event)?;
        out.write_all(b"\n")?;
    }
    out.flush()?;
    drop(out);
    fs::rename(&tmp, import_file)?;
    Ok(())
}

/// One session an agent has files for.
struct Found {
    source: &'static str,
    session_id: String,
    /// The main file of the session: what an import records as its origin.
    path: PathBuf,
    /// A Cursor session with no transcript yet: `path` is its hook capture.
    hooks_only: bool,
    /// A Codex or Grok session's subagents: each is a thread with a file of
    /// its own (for Grok, its session's `updates.jsonl`).
    subagents: Vec<PathBuf>,
    /// What a Codex thread was called: Codex keeps that apart from the session.
    name: Option<String>,
}

/// The raw hook capture of a session, which a Cursor import also reads.
fn capture_of(found: &Found, data_dir: &Path) -> PathBuf {
    let stem = crate::capture::file_stem(Some(&found.session_id));
    data_dir
        .join("raw")
        .join(found.source)
        .join(format!("{stem}.jsonl"))
}

/// Combined size of the files a session is imported from. An import is redone
/// when this changes.
fn source_bytes(found: &Found, data_dir: &Path) -> u64 {
    let size = |path: &Path| fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    match found.source {
        GROK => crate::import_grok::session_bytes(&found.path, &found.subagents),
        CODEX => crate::import_codex::session_bytes(&found.path, &found.subagents),
        OPENCODE => crate::import_opencode::session_bytes(&found.path, &found.session_id),
        CURSOR if found.hooks_only => size(&found.path),
        CURSOR => {
            crate::import_cursor::session_bytes(&found.path) + size(&capture_of(found, data_dir))
        }
        _ => transcript::tree_size(&found.path),
    }
}

/// What a session is called, as a stamp: Codex keeps that apart from the
/// files, so a rename there has to redo the import. (Cursor does too; a sync
/// looks its names up itself.)
fn name_hash(found: &Found) -> u64 {
    match found.source {
        CODEX => crate::import_codex::name_hash(found.name.as_deref()),
        _ => 0,
    }
}

/// Import one session into `data_dir` unless its import is already current.
fn import_one(found: &Found, data_dir: &Path, report: &mut Report) {
    let stem = crate::capture::file_stem(Some(&found.session_id));
    let target = data_dir
        .join("imported")
        .join(found.source)
        .join(format!("{stem}.jsonl"));
    let bytes = source_bytes(found, data_dir);
    let named = name_hash(found);
    let previous = import_start(&target);
    // Cursor may have removed the transcript. A capture alone cannot recover
    // its MCP namespaces, unhooked turns or subagents. Keep that import until
    // a transcript is available again, even across importer upgrades.
    let would_lose_transcript = found.source == CURSOR
        && found.hooks_only
        && previous
            .as_ref()
            .is_some_and(|start| start["origin"] == "transcript");
    if would_lose_transcript
        || previous.as_ref().and_then(imported_from)
            == Some((found.path.clone(), bytes, IMPORT_VERSION, named))
    {
        report.up_to_date += 1;
        return;
    }
    let built: Result<(Vec<Value>, Option<Facts>)> = match found.source {
        GROK => crate::import_grok::session(&found.path, &found.subagents),
        CODEX => crate::import_codex::session(&found.path, &found.subagents, found.name.as_deref()),
        OPENCODE => crate::import_opencode::session(&found.path, &found.session_id),
        CURSOR if found.hooks_only => crate::import_cursor::session_from_hooks(&found.path),
        CURSOR => {
            let capture = capture_of(found, data_dir);
            crate::import_cursor::session(&found.path, capture.exists().then_some(&*capture))
        }
        _ => events_from_transcript(&found.path).map(|events| (events, None)),
    };
    let result = built.and_then(|(mut events, facts)| {
        let Some(start) = events.iter_mut().find(|e| e["hook"] == "SessionStart") else {
            return Ok(false);
        };
        // Recorded so a later run can tell whether the source has changed.
        start["payload"]["transcript_path"] = json!(found.path);
        start["payload"]["transcript_bytes"] = json!(bytes);
        start["payload"]["import_version"] = json!(IMPORT_VERSION);
        if named != 0 {
            // text: a 64-bit number is more than JSON readers keep exactly
            start["payload"]["name_hash"] = json!(format!("{named:016x}"));
        }
        if let Some(facts) = facts {
            let facts_path = data_dir
                .join("transcript-facts")
                .join(found.source)
                .join(format!("{stem}.json"));
            facts.save(&facts_path)?;
        }
        write_import(&target, &events)?;
        Ok(true)
    });
    match result {
        Ok(true) => {
            report.imported += 1;
            *report
                .by_source
                .entry(found.source.to_string())
                .or_insert(0) += 1;
        }
        Ok(false) => report.empty += 1,
        Err(err) => report.failed.push((found.path.clone(), format!("{err:#}"))),
    }
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    dirs
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Every session the installed agents have files for, and every Cursor
/// session the hooks have captured that Cursor has no transcript for yet.
fn find_sessions(homes: &AgentHomes, data_dir: &Path) -> Vec<Found> {
    let mut found = Vec::new();
    // Claude Code: <projects>/<project>/<session>.jsonl
    for project in homes.claude_projects.iter().flat_map(|d| subdirs(d)) {
        let mut files: Vec<PathBuf> = fs::read_dir(&project)
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
            .collect();
        files.sort();
        for path in files {
            let session_id = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            found.push(Found {
                source: CLAUDE_CODE,
                session_id,
                path,
                hooks_only: false,
                subagents: Vec::new(),
                name: None,
            });
        }
    }
    // Grok: <sessions>/<encoded cwd>/<session>/updates.jsonl. A subagent runs
    // as a session of its own, under the project of the directory it ran in:
    // it belongs to the session that started it, where that one is here. One
    // whose session is gone stands on its own.
    let mut grok: Vec<(String, PathBuf)> = Vec::new();
    for project in homes.grok_sessions.iter().flat_map(|d| subdirs(d)) {
        for session in subdirs(&project) {
            let path = session.join("updates.jsonl");
            if path.is_file() {
                grok.push((name_of(&session), path));
            }
        }
    }
    let where_is: HashMap<&str, &PathBuf> = grok.iter().map(|(id, p)| (id.as_str(), p)).collect();
    let imports = data_dir.join("imported").join(GROK);
    let before = crate::import_grok::parents(&imports);
    let mut parents: BTreeMap<String, String> = BTreeMap::new();
    let mut started: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for (id, path) in &grok {
        let dir = path.parent().unwrap_or(Path::new("."));
        // What cannot be read now leaves its subagents where they were: imported
        // on their own, their cost would be counted a second time.
        let Some(children) = crate::import_grok::spawned(dir) else {
            let kept = before
                .iter()
                .filter(|(child, parent)| *parent == id && where_is.contains_key(child.as_str()));
            parents.extend(kept.map(|(child, parent)| (child.clone(), parent.clone())));
            continue;
        };
        for child in children {
            let Some(child_path) = where_is.get(child.as_str()).filter(|_| child != *id) else {
                continue;
            };
            started
                .entry(id.clone())
                .or_default()
                .push((*child_path).clone());
            parents.insert(child, id.clone());
        }
    }
    // Kept for `sync`, which leaves out what the hooks captured of them. Where
    // that cannot be written, none is read into its parent: sync would keep
    // it as a session too, and count its cost a second time.
    if crate::import_grok::save_parents(&imports, &parents).is_err() {
        parents.clear();
        started.clear();
    }
    for (session_id, path) in grok {
        if parents.contains_key(&session_id) {
            continue;
        }
        found.push(Found {
            source: GROK,
            subagents: started.remove(&session_id).unwrap_or_default(),
            session_id,
            path,
            hooks_only: false,
            name: None,
        });
    }
    // Cursor: <projects>/<project>/agent-transcripts/<session>/<session>.jsonl
    for project in homes.cursor_projects.iter().flat_map(|d| subdirs(d)) {
        for session in subdirs(&project.join("agent-transcripts")) {
            let session_id = name_of(&session);
            let path = session.join(format!("{session_id}.jsonl"));
            if path.is_file() {
                found.push(Found {
                    source: CURSOR,
                    session_id,
                    path,
                    hooks_only: false,
                    subagents: Vec::new(),
                    name: None,
                });
            }
        }
    }
    // Codex: <home>/sessions/<year>/<month>/<day>/rollout-<time>-<thread>.jsonl,
    // and archived ones side by side in <home>/archived_sessions.
    let mut files_of: BTreeMap<String, Vec<PathBuf>> = BTreeMap::new();
    if let Some(home) = &homes.codex_home {
        for path in crate::import_codex::files_in(home) {
            if let Some(thread) = crate::import_codex::thread_id(&path) {
                files_of.entry(thread).or_default().push(path);
            }
        }
    }
    // A thread that was reverted has more than one file: the one nothing
    // else carries on from counts.
    let mut rollouts: BTreeMap<String, PathBuf> = files_of
        .into_iter()
        .filter_map(|(thread, files)| {
            let latest = crate::import_codex::latest_rollout(&files)?.clone();
            Some((thread, latest))
        })
        .collect();
    // A subagent's thread belongs to the session of the thread that began it.
    // One whose session's file is gone stands on its own.
    let mut roots = crate::import_codex::Roots::load(&data_dir.join("imported").join(CODEX));
    let threads: HashSet<String> = rollouts.keys().cloned().collect();
    let mut subagents: HashMap<String, Vec<PathBuf>> = HashMap::new();
    rollouts.retain(|thread, path| {
        let root = roots.root_of(path);
        match root.filter(|root| root != thread && threads.contains(root)) {
            Some(root) => {
                subagents.entry(root).or_default().push(path.clone());
                false
            }
            None => true,
        }
    });
    roots.save();
    let mut names = match &homes.codex_home {
        Some(home) if !rollouts.is_empty() => crate::import_codex::thread_names(home),
        _ => HashMap::new(),
    };
    for (session_id, path) in rollouts {
        found.push(Found {
            source: CODEX,
            subagents: subagents.remove(&session_id).unwrap_or_default(),
            name: names.remove(&session_id),
            session_id,
            path,
            hooks_only: false,
        });
    }
    // OpenCode keeps every session in one database. A child session is not
    // its own row here: `session` folds it into the parent. One whose parent
    // is gone, or is an agent OpenCode runs for itself, is a root of its own.
    if let Some(db) = &homes.opencode_db {
        match crate::import_opencode::root_ids(db) {
            Ok(ids) => {
                for session_id in ids {
                    found.push(Found {
                        source: OPENCODE,
                        session_id,
                        path: db.clone(),
                        hooks_only: false,
                        subagents: Vec::new(),
                        name: None,
                    });
                }
            }
            Err(err) => eprintln!("warning: OpenCode sessions not read: {err:#}"),
        }
    }
    // Cursor writes a transcript when a turn ends. A session the hooks have
    // captured and that has none yet is read from its capture alone.
    let captures = fs::read_dir(data_dir.join("raw").join(CURSOR));
    let mut captures: Vec<PathBuf> = captures
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect();
    captures.sort();
    for path in captures {
        let session_id = path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let has_transcript = found.iter().any(|f| {
            f.source == CURSOR && crate::capture::file_stem(Some(&f.session_id)) == session_id
        });
        if !has_transcript {
            found.push(Found {
                source: CURSOR,
                session_id,
                path,
                hooks_only: true,
                subagents: Vec::new(),
                name: None,
            });
        }
    }
    found
}

/// Import sessions from every installed agent: all of them, or only those of
/// the agents in `agents` and whose id starts with one of `only`.
pub fn import_all(
    homes: &AgentHomes,
    data_dir: &Path,
    agents: &[String],
    only: &[String],
) -> Report {
    let mut report = Report::default();
    for found in find_sessions(homes, data_dir) {
        let wanted_agent = agents.is_empty() || agents.iter().any(|a| a == found.source);
        let wanted_id = only.is_empty()
            || only
                .iter()
                .any(|p| found.session_id.starts_with(p.as_str()));
        if wanted_agent && wanted_id {
            import_one(&found, data_dir, &mut report);
        }
    }
    report
}

/// Keep imports current without importing anything new by surprise: redo the
/// import of a session that was imported before, or that the hooks have
/// captured, when its files have changed.
pub fn refresh(homes: &AgentHomes, data_dir: &Path) -> Report {
    let mut report = Report::default();
    for found in find_sessions(homes, data_dir) {
        let file = format!(
            "{}.jsonl",
            crate::capture::file_stem(Some(&found.session_id))
        );
        let imported = data_dir.join("imported").join(found.source).join(&file);
        let captured = data_dir.join("raw").join(found.source).join(&file);
        // A Claude Code session captured from its start needs no import. In
        // a sandbox nobody will run `import` for one whose capture began
        // partway (it moved in from a sandbox that is gone), so it is done here.
        let wanted = imported.exists()
            || (captured.exists() && (found.source != CLAUDE_CODE || crate::runtime::in_cloud()))
            || (found.source == OPENCODE
                && crate::import_opencode::descendant_captured(
                    &found.path,
                    &found.session_id,
                    data_dir,
                ));
        if wanted {
            import_one(&found, data_dir, &mut report);
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_rows(path: &Path, rows: &[Value]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut f = fs::File::create(path).unwrap();
        for row in rows {
            writeln!(f, "{row}").unwrap();
        }
    }

    fn ts(second: u32) -> String {
        format!("2026-11-01T10:00:{second:02}.000Z")
    }

    fn user(second: u32, prompt_id: &str, content: Value, extra: Value) -> Value {
        let mut row = json!({ "type": "user", "timestamp": ts(second), "promptId": prompt_id,
                              "cwd": "/work/repo", "message": { "role": "user", "content": content } });
        for (k, v) in extra.as_object().unwrap() {
            row[k] = v.clone();
        }
        row
    }

    fn tool_use(second: u32, id: &str, name: &str, input: Value) -> Value {
        json!({ "type": "assistant", "timestamp": ts(second),
                "message": { "id": format!("m-{id}"), "model": "claude-opus-5-5",
                             "usage": { "output_tokens": 10 },
                             "content": [{ "type": "text", "text": "ok" },
                                         { "type": "tool_use", "id": id, "name": name, "input": input }] } })
    }

    fn result(second: u32, id: &str, block_extra: Value, row_extra: Value) -> Value {
        let mut block =
            json!({ "type": "tool_result", "tool_use_id": id, "content": "output text" });
        for (k, v) in block_extra.as_object().unwrap() {
            block[k] = v.clone();
        }
        user(second, "p1", json!([block]), row_extra)
    }

    fn sample(dir: &Path) -> PathBuf {
        let main = dir.join("proj/sess-1.jsonl");
        let big_file = "x".repeat(5000);
        write_rows(
            &main,
            &[
                json!({ "type": "ai-title", "aiTitle": "Generated title" }),
                user(
                    1,
                    "p1",
                    json!("build the thing"),
                    json!({ "turnOrigin": "human", "permissionMode": "default" }),
                ),
                user(
                    1,
                    "p1",
                    json!([{ "type": "text", "text": "[Image: …]" }]),
                    json!({ "isMeta": true }),
                ),
                tool_use(
                    2,
                    "t1",
                    "Write",
                    json!({ "file_path": "/work/repo/new.rs", "content": "fn a() {}\nfn b() {}\n" }),
                ),
                result(
                    3,
                    "t1",
                    json!({}),
                    json!({ "toolUseResult": { "type": "create", "structuredPatch": [], "content": big_file } }),
                ),
                tool_use(4, "t2", "Edit", json!({ "file_path": "/work/repo/old.rs" })),
                result(
                    5,
                    "t2",
                    json!({}),
                    json!({ "toolUseResult": { "originalFile": big_file,
                    "structuredPatch": [{ "lines": ["-old();", "+new_one();", "+new_two();"] }] } }),
                ),
                tool_use(6, "t3", "Bash", json!({ "command": "false" })),
                result(
                    6,
                    "t3",
                    json!({ "is_error": true, "content": [{ "type": "text", "text": "Exit code 1" }] }),
                    json!({ "toolUseResult": "Error: Exit code 1" }),
                ),
                tool_use(7, "t4", "Bash", json!({ "command": "rm -rf x" })),
                result(
                    8,
                    "t4",
                    json!({ "is_error": true }),
                    json!({ "toolDenialKind": "user-rejected", "toolUseResult": "User rejected tool use" }),
                ),
                tool_use(9, "t5", "Bash", json!({ "command": "curl evil" })),
                result(
                    9,
                    "t5",
                    json!({ "is_error": true }),
                    json!({ "toolDenialKind": "automode-blocked" }),
                ),
                tool_use(10, "t6", "Agent", json!({ "description": "look" })),
                result(
                    14,
                    "t6",
                    json!({}),
                    json!({ "toolUseResult": { "status": "completed" } }),
                ),
                user(
                    15,
                    "p1",
                    json!("<task-notification>done</task-notification>"),
                    json!({ "turnOrigin": "task_notification" }),
                ),
                json!({ "type": "system", "subtype": "turn_duration", "timestamp": ts(16), "durationMs": 15000 }),
                user(20, "p2", json!("and now this"), json!({})), // old style: no origin
                user(
                    21,
                    "p2",
                    json!("<local-command-stdout>x</local-command-stdout>"),
                    json!({}),
                ),
                tool_use(
                    22,
                    "t7",
                    "Read",
                    json!({ "file_path": "/work/repo/old.rs" }),
                ), // never answered
                json!({ "type": "custom-title", "customTitle": "My title" }),
            ],
        );
        write_rows(
            &dir.join("proj/sess-1/subagents/agent-a1.jsonl"),
            &[
                user(
                    11,
                    "p1",
                    json!("sub task"),
                    json!({ "isSidechain": true, "turnOrigin": "human" }),
                ),
                tool_use(12, "s1", "Grep", json!({ "pattern": "TODO" })),
                result(
                    13,
                    "s1",
                    json!({}),
                    json!({ "toolUseResult": { "numFiles": 2 } }),
                ),
            ],
        );
        fs::write(
            dir.join("proj/sess-1/subagents/agent-a1.meta.json"),
            r#"{"agentType":"Explore"}"#,
        )
        .unwrap();
        main
    }

    #[test]
    fn rebuilds_a_session_from_its_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let events = events_from_transcript(&sample(dir.path())).unwrap();
        assert_eq!(events[0]["hook"], "SessionStart");
        assert!(events
            .iter()
            .all(|e| e["origin"] == "transcript" && e["session_id"] == "sess-1"));
        let times: Vec<&str> = events
            .iter()
            .map(|e| e["received_at"].as_str().unwrap())
            .collect();
        assert!(
            times.windows(2).all(|w| w[0] <= w[1]),
            "events are in time order"
        );

        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        assert_eq!(s.captured_by, crate::session::CapturedBy::Transcript);
        assert!(s.captured_from_start);
        assert_eq!(s.title.as_deref(), Some("My title"));
        assert_eq!(s.cwd.as_deref(), Some("/work/repo"));
        assert_eq!(s.permission_modes, ["default"]);

        let prompts: Vec<&str> = s.prompts.iter().map(|p| p.text.preview.as_str()).collect();
        assert_eq!(prompts, ["build the thing", "and now this"]);
        use crate::session::{Outcome, ToolStatus::*};
        assert_eq!(s.prompts[0].outcome, Some(Outcome::Completed));
        assert_eq!(s.prompts[1].outcome, None);
        // the turn that never ended counts up to the call made in it
        assert_eq!(s.active_ms, 17_000);

        let status: Vec<_> = s
            .tool_calls
            .iter()
            .map(|c| (c.tool.as_str(), c.status))
            .collect();
        assert_eq!(
            status,
            [
                ("Write", Ok),
                ("Edit", Ok),
                ("Bash", Failed),
                ("Bash", Rejected),
                ("Bash", Denied),
                ("Agent", Ok),
                ("Grep", Ok),
                ("Read", NoResult)
            ]
        );
        assert_eq!(s.tool_calls[0].duration_ms, Some(1000));
        assert_eq!(s.tool_calls[2].error.as_deref(), Some("Exit code 1"));
        assert_eq!(s.tool_calls[6].agent_id.as_deref(), Some("a1"));
        assert_eq!(s.counts.permission_denials, 1);
        assert_eq!(s.counts.tool_failures, 1);

        assert_eq!(s.subagents.len(), 1);
        assert_eq!(s.subagents[0].agent_type.as_deref(), Some("Explore"));
        assert_eq!(s.subagents[0].tool_calls, 1);

        let file = |p: &str| s.files.iter().find(|f| f.path == p).unwrap();
        assert!(file("/work/repo/new.rs").created);
        assert_eq!(file("/work/repo/new.rs").lines_added, 2);
        assert_eq!(
            (
                file("/work/repo/old.rs").lines_added,
                file("/work/repo/old.rs").lines_removed
            ),
            (2, 1)
        );
        // line hashes for the rewrite rate come through too
        let lines = crate::rewrite::added_lines(&events);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].1.len(), 2);
    }

    fn claude_only(projects: &Path) -> AgentHomes {
        AgentHomes {
            claude_projects: Some(projects.to_path_buf()),
            ..Default::default()
        }
    }

    #[test]
    fn a_session_imported_by_0_14_0_is_imported_again() {
        let dir = tempfile::tempdir().unwrap();
        sample(dir.path());
        let data = dir.path().join("data");
        let homes = claude_only(dir.path());
        assert_eq!(import_all(&homes, &data, &[], &[]).imported, 1);
        let file = data.join("imported/claude-code/sess-1.jsonl");
        let saved = fs::read_to_string(&file).unwrap();
        let (first, rest) = saved.split_once('\n').unwrap();
        let mut start: Value = serde_json::from_str(first).unwrap();
        // what 0.14.0's importer recorded
        start["payload"]["import_version"] = json!(15);
        fs::write(&file, format!("{start}\n{rest}")).unwrap();
        assert_eq!(import_all(&homes, &data, &[], &[]).imported, 1);
    }

    #[test]
    fn saved_import_is_small_and_refreshes_when_the_transcript_grows() {
        let dir = tempfile::tempdir().unwrap();
        let transcript = sample(dir.path());
        let data = dir.path().join("data");
        let homes = claude_only(dir.path());

        let first = import_all(&homes, &data, &[], &[]);
        assert_eq!(
            (first.imported, first.up_to_date, first.failed.len()),
            (1, 0, 0)
        );
        assert_eq!(first.by_source["claude-code"], 1);
        let file = data.join("imported/claude-code/sess-1.jsonl");
        let saved = fs::read_to_string(&file).unwrap();
        assert!(
            !saved.contains(&"x".repeat(100)),
            "tool results are not copied"
        );
        assert!(saved.len() < 8000, "{} bytes", saved.len());
        // output size is still known
        let events: Vec<Value> = saved
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        assert!(s.tool_calls[0].output_bytes.unwrap() > 5000);

        assert_eq!(import_all(&homes, &data, &[], &[]).up_to_date, 1);
        assert_eq!(refresh(&homes, &data).up_to_date, 1);

        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(&transcript)
            .unwrap();
        writeln!(
            f,
            "{}",
            user(30, "p3", json!("third"), json!({ "turnOrigin": "human" }))
        )
        .unwrap();
        assert_eq!(refresh(&homes, &data).imported, 1);
        assert!(fs::read_to_string(&file).unwrap().contains("third"));

        // only the named sessions and tools; an unknown prefix matches nothing
        assert_eq!(
            import_all(&homes, &data, &[], &["zzz".to_string()]),
            Report::default()
        );
        assert_eq!(
            import_all(&homes, &data, &["grok".to_string()], &[]),
            Report::default()
        );
        // the transcript goes away: the import stays as it is
        fs::remove_dir_all(dir.path().join("proj")).unwrap();
        assert_eq!(refresh(&homes, &data), Report::default());
        assert!(file.exists());
    }

    #[test]
    fn a_grok_subagent_is_imported_with_the_session_that_started_it() {
        let dir = tempfile::tempdir().unwrap();
        let grok = dir.path().join("grok");
        let (parent, child) = crate::import_grok::tests::reviewed(&grok);
        let data = dir.path().join("data");
        let homes = AgentHomes {
            grok_sessions: Some(grok),
            ..Default::default()
        };
        let imports = data.join("imported/grok");
        assert_eq!(import_all(&homes, &data, &[], &[]).imported, 1);
        assert!(imports.join("g1.jsonl").exists() && !imports.join("r1.jsonl").exists());
        let kept = BTreeMap::from([("r1".to_string(), "g1".to_string())]);
        assert_eq!(crate::import_grok::parents(&imports), kept);
        assert_eq!(
            crate::import_grok::read_in(&imports.join("g1.jsonl")),
            ["r1"]
        );

        // What the session says of its subagents cannot be read: the one known stays its.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let subagents = parent.parent().unwrap().join("subagents");
            fs::set_permissions(&subagents, fs::Permissions::from_mode(0o000)).unwrap();
            let report = import_all(&homes, &data, &[], &[]);
            fs::set_permissions(&subagents, fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(crate::import_grok::parents(&imports), kept);
            assert!(!imports.join("r1.jsonl").exists());
            assert_eq!(report.failed, []);
        }

        // The subagent going on is its session changing.
        fs::OpenOptions::new()
            .append(true)
            .open(&child)
            .unwrap()
            .write_all(b"{}\n")
            .unwrap();
        assert_eq!(refresh(&homes, &data).imported, 1);

        // With the session that started it gone, it stands on its own.
        fs::remove_dir_all(parent.parent().unwrap()).unwrap();
        assert_eq!(import_all(&homes, &data, &[], &[]).imported, 1);
        assert!(imports.join("r1.jsonl").exists());
        assert!(crate::import_grok::parents(&imports).is_empty());
    }

    #[test]
    fn a_grok_subagent_stands_alone_where_its_parent_cannot_be_noted() {
        let dir = tempfile::tempdir().unwrap();
        let grok = dir.path().join("grok");
        crate::import_grok::tests::reviewed(&grok);
        let data = dir.path().join("data");
        let imports = data.join("imported/grok");
        // Something in the way of the file sync reads the pairs from.
        fs::create_dir_all(imports.join("_parents.json")).unwrap();
        let homes = AgentHomes {
            grok_sessions: Some(grok),
            ..Default::default()
        };
        assert_eq!(import_all(&homes, &data, &[], &[]).imported, 2);
        assert!(imports.join("r1.jsonl").exists());
        assert!(crate::import_grok::read_in(&imports.join("g1.jsonl")).is_empty());
    }

    #[test]
    fn refresh_never_imports_a_claude_session_for_the_first_time() {
        let dir = tempfile::tempdir().unwrap();
        sample(dir.path());
        let data = dir.path().join("data");
        assert_eq!(refresh(&claude_only(dir.path()), &data), Report::default());
        assert!(!data.join("imported").exists());
    }

    #[test]
    fn a_cursor_session_is_read_from_its_capture_until_it_has_a_transcript() {
        use crate::cursor_hooks::tests::{event, write};
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let homes = AgentHomes {
            cursor_projects: Some(dir.path().join("projects")),
            ..Default::default()
        };
        write(
            &data.join("raw/cursor/k5.jsonl"),
            &[
                event(1, "beforeSubmitPrompt", "g1", json!({ "prompt": "first" })),
                event(
                    2,
                    "preToolUse",
                    "g1",
                    json!({ "tool_use_id": "c1", "tool_name": "Shell", "tool_input": { "command": "ls" } }),
                ),
            ],
        );
        // the blank chat Cursor announces before anyone types
        write(
            &data.join("raw/cursor/empty-state-draft.jsonl"),
            &[event(1, "sessionStart", "", json!({}))],
        );
        let report = refresh(&homes, &data);
        assert_eq!((report.imported, report.empty), (1, 1));
        let imported = data.join("imported/cursor/k5.jsonl");
        let prompts = |path: &Path| {
            fs::read_to_string(path)
                .unwrap()
                .matches("UserPromptSubmit")
                .count()
        };
        assert_eq!(prompts(&imported), 2); // the hook's name appears twice per event
        assert_eq!(refresh(&homes, &data).up_to_date, 1);

        // the turn ends and Cursor writes the transcript: it takes over
        let transcript = dir.path().join("projects/p/agent-transcripts/k5/k5.jsonl");
        write_rows(
            &transcript,
            &[
                json!({ "role": "user", "message": { "content": [{ "type": "text", "text": "first" }] } }),
                json!({ "role": "user", "message": { "content": [{ "type": "text", "text": "second" }] } }),
                json!({"role":"assistant","message":{"content":[{"type":"tool_use","id":"c2","name":"CallDynamicTool",
                    "input":{"namespace":"user-x","toolName":"move"}}]}}),
            ],
        );
        assert_eq!(refresh(&homes, &data).imported, 1);
        assert_eq!(prompts(&imported), 4);
        assert_eq!(
            import_start(&imported)
                .as_ref()
                .and_then(imported_from)
                .unwrap()
                .0,
            transcript
        );
        fs::remove_file(&transcript).unwrap();
        assert_eq!(refresh(&homes, &data).up_to_date, 1);
        let built = crate::normalize::build_from_raw(
            &imported,
            &data.join("transcript-facts/cursor"),
            CURSOR,
        )
        .unwrap()
        .unwrap();
        assert_eq!(built.session.tool_calls[0].tool, "mcp__x__move");
        assert_eq!(built.session.prompts.len(), 2);
    }

    #[test]
    fn a_codex_session_takes_its_subagents_threads_with_it() {
        use crate::import_codex::tests::{sample, subagent, MAIN};
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("codex");
        let (rollout, child) = (sample(&home), subagent(&home));
        fs::write(home.join("sessions/2026/11/16/notes.jsonl"), "{}\n").unwrap();
        let data = dir.path().join("data");
        let homes = AgentHomes {
            codex_home: Some(home),
            ..Default::default()
        };
        // nothing is imported for the first time by a sync
        assert_eq!(refresh(&homes, &data), Report::default());

        let report = import_all(&homes, &data, &["codex".to_string()], &[]);
        assert_eq!((report.imported, report.failed.len()), (1, 0));
        assert_eq!(report.by_source["codex"], 1);
        let imported = data.join(format!("imported/codex/{MAIN}.jsonl"));
        let saved = fs::read_to_string(&imported).unwrap();
        assert!(saved.contains("SubagentStart") && saved.contains("rg TODO"));
        assert!(data
            .join(format!("transcript-facts/codex/{MAIN}.json"))
            .exists());
        assert_eq!(
            import_start(&imported)
                .as_ref()
                .and_then(imported_from)
                .unwrap()
                .0,
            rollout
        );
        assert_eq!(refresh(&homes, &data).up_to_date, 1);

        // the subagent goes on: its session is imported again
        let mut f = fs::OpenOptions::new().append(true).open(&child).unwrap();
        writeln!(f, "{{}}").unwrap();
        assert_eq!(refresh(&homes, &data).imported, 1);

        // the thread is given another name, and nothing else changes
        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(
                homes
                    .codex_home
                    .as_ref()
                    .unwrap()
                    .join("session_index.jsonl"),
            )
            .unwrap();
        writeln!(f, "{}", json!({ "id": MAIN, "thread_name": "Renamed" })).unwrap();
        assert_eq!(refresh(&homes, &data).imported, 1);
        assert!(fs::read_to_string(&imported).unwrap().contains("Renamed"));
        assert_eq!(refresh(&homes, &data).up_to_date, 1);

        // a session the hooks have seen is imported without being asked for
        let data = dir.path().join("fresh");
        write_rows(
            &data.join(format!("raw/codex/{MAIN}.jsonl")),
            &[json!({ "hook": "Stop", "payload": { "session_id": MAIN } })],
        );
        assert_eq!(refresh(&homes, &data).imported, 1);
    }

    #[test]
    fn review_runs_come_through_the_import_as_through_the_hooks() {
        use crate::session::{ReviewRan, ReviewVia};
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("proj/sess-r.jsonl");
        let review = |second: u32| {
            tool_use(
                second,
                "t1",
                "Skill",
                json!({ "skill": "code-review", "args": "xhigh #621 see /home/ann/notes" }),
            )
        };
        let system = |second: u32, content: &str| {
            json!({ "type": "system", "subtype": "local_command", "timestamp": ts(second),
                    "content": content, "uuid": format!("u{second}") })
        };
        write_rows(
            &main,
            &[
                user(1, "p1", json!("review it"), json!({ "turnOrigin": "human" })),
                // the call's row is written more than once
                review(2),
                review(2),
                result(
                    3,
                    "t1",
                    json!({}),
                    json!({ "toolUseResult": { "success": true, "commandName": "code-review",
                                               "status": "forked", "agentId": "fork1" } }),
                ),
                json!({ "type": "system", "subtype": "turn_duration", "timestamp": ts(4) }),
                system(
                    10,
                    "<command-name>/ultrareview</command-name>\n<command-message>ultrareview</command-message>\n<command-args>#2</command-args>",
                ),
                system(
                    11,
                    "<command-name>/model</command-name>\n<command-args></command-args>",
                ),
                user(
                    12,
                    "p2",
                    json!("<command-name>/security-review</command-name>\n<command-args>high</command-args>"),
                    json!({}),
                ),
                // a summary of what went before quotes a command's row: no run
                user(
                    40,
                    "p3",
                    json!("This session is being continued.\n<command-name>/code-review</command-name>\n<command-args>#9</command-args>"),
                    json!({ "isCompactSummary": true }),
                ),
                user(
                    41,
                    "p3",
                    json!("<command-name>/code-review</command-name>\n<command-args>#9</command-args>"),
                    json!({ "isMeta": true }),
                ),
                system(
                    42,
                    "The earlier run was <command-name>/code-review</command-name> on #9",
                ),
            ],
        );
        write_rows(
            &dir.path().join("proj/sess-r/subagents/agent-fork1.jsonl"),
            &[tool_use(
                5,
                "s1",
                "Bash",
                json!({ "command": "gh pr diff 621" }),
            )],
        );
        let events = events_from_transcript(&main).unwrap();
        let saved = serde_json::to_string(&events).unwrap();
        assert!(!saved.contains("/model"), "other commands are not kept");
        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        let runs: Vec<_> = s
            .reviews
            .iter()
            .map(|r| {
                (
                    r.command.as_str(),
                    r.via,
                    r.ran,
                    r.effort.as_deref(),
                    r.pull_number,
                    r.subagents,
                )
            })
            .collect();
        assert_eq!(
            runs,
            [
                (
                    "code-review",
                    ReviewVia::Skill,
                    ReviewRan::Local,
                    Some("xhigh"),
                    Some(621),
                    1
                ),
                (
                    "ultrareview",
                    ReviewVia::SlashCommand,
                    ReviewRan::Cloud,
                    None,
                    Some(2),
                    0
                ),
                (
                    "security-review",
                    ReviewVia::SlashCommand,
                    ReviewRan::Local,
                    Some("high"),
                    None,
                    0
                ),
            ]
        );
        assert_eq!(s.reviews[0].id, "t1");
        assert_eq!(s.prompts.len(), 1, "a command is not a prompt");
        let record = serde_json::to_string(&s.reviews).unwrap();
        assert!(!record.contains("notes") && !record.contains("/home"));

        // The hooks of the same session: the call with its full result, the
        // subagent, and Claude Code's own command as an expansion.
        let hook = |at: &str, hook: &str, mut payload: Value| {
            payload["session_id"] = json!("sess-r");
            json!({ "v": 1, "source": "claude-code", "hook": hook, "session_id": "sess-r",
                    "received_at": at, "payload": payload })
        };
        let call = json!({ "prompt_id": "p1", "tool_use_id": "t1", "tool_name": "Skill",
                           "tool_input": { "skill": "code-review", "args": "xhigh #621 see /home/ann/notes" } });
        let mut done = call.clone();
        done["tool_response"] = json!({ "success": true, "commandName": "code-review",
                                        "status": "forked", "agentId": "fork1",
                                        "result": "Running in the background as @code-review" });
        done["duration_ms"] = json!(1000);
        let fork = json!({ "agent_id": "fork1", "agent_type": "" });
        let hooks = vec![
            hook(
                &ts(1),
                "UserPromptSubmit",
                json!({ "prompt_id": "p1", "prompt": "review it" }),
            ),
            hook(&ts(2), "PreToolUse", call),
            hook(&ts(3), "PostToolUse", done),
            hook(&ts(4), "Stop", json!({ "prompt_id": "p1" })),
            hook(&ts(5), "SubagentStart", fork.clone()),
            hook(&ts(5), "SubagentStop", fork),
            hook(
                &ts(10),
                "UserPromptExpansion",
                json!({ "expansion_type": "slash_command", "command_name": "ultrareview",
                         "command_args": "#2" }),
            ),
            hook(
                &ts(12),
                "UserPromptExpansion",
                json!({ "prompt_id": "p2", "expansion_type": "slash_command",
                         "command_name": "security-review", "command_args": "high" }),
            ),
        ];
        let live = crate::normalize::from_events(&hooks, None, "claude-code").unwrap();
        assert_eq!(live.reviews, s.reviews);
    }

    #[test]
    fn a_typed_review_owns_the_subagent_it_forked() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("proj/sess-t.jsonl");
        let launch = |second: u32, agent: &str, typed: &str| {
            let launch =
                json!({ "agentId": agent, "skillName": "code-review", "description": typed });
            json!({ "type": "system", "subtype": "local_command", "timestamp": ts(second),
                    "content": format!("<local-command-stdout>Running in the background as @code-review</local-command-stdout>\n<forked-skill-launch>{launch}</forked-skill-launch>") })
        };
        write_rows(
            &main,
            &[
                user(1, "p1", json!("/code-review xhigh #1"), json!({})),
                launch(1, "f1", "/code-review xhigh #1"),
                // typed a moment later, while the first was starting: not forked
                user(2, "p2", json!("/code-review xhigh #2"), json!({})),
            ],
        );
        for (agent, second) in [("f1", 3), ("other", 4)] {
            write_rows(
                &dir.path()
                    .join(format!("proj/sess-t/subagents/agent-{agent}.jsonl")),
                &[tool_use(
                    second,
                    &format!("s{second}"),
                    "Bash",
                    json!({ "command": "ls" }),
                )],
            );
        }
        let events = events_from_transcript(&main).unwrap();
        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        let runs: Vec<_> = s
            .reviews
            .iter()
            .map(|r| (r.id.as_str(), r.pull_number, r.subagents))
            .collect();
        // the fork is the first one's; the second has what started in its turn
        assert_eq!(runs, [("p1", Some(1), 1), ("p2", Some(2), 1)]);
    }

    #[test]
    fn patches_compare_lines_as_a_multiset() {
        assert_eq!(patch_lines("a\nb\nb\n", "b\nc\nb\na\n"), ["+c"]);
        assert_eq!(patch_lines("a\nb\n", "a\n"), ["-b"]);
        assert_eq!(patch_lines("x\n", "x\nx\n"), ["+x"]);
        assert_eq!(patch_lines("", "one\ntwo"), ["+one", "+two"]);
        assert!(patch_lines("same", "same").is_empty());
        let created = edit_result("", "a\nb\n", true);
        assert_eq!(created["type"], "create");
        assert_eq!(created["structuredPatch"][0]["lines"], json!(["+a", "+b"]));
        assert!(edit_result("a", "b", false).get("type").is_none());
    }

    #[test]
    fn a_turn_without_a_duration_row_ends_when_the_model_finishes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("p/headless.jsonl");
        let answer = |second: u32, stop_reason: &str| {
            json!({ "type": "assistant", "timestamp": ts(second),
                    "message": { "id": format!("m{second}"), "stop_reason": stop_reason, "content": [] } })
        };
        write_rows(
            &path,
            &[
                user(1, "p1", json!("first"), json!({ "turnOrigin": "sdk" })),
                answer(3, "tool_use"),
                answer(9, "end_turn"),
                user(20, "p2", json!("second"), json!({ "turnOrigin": "sdk" })),
                answer(22, "tool_use"), // cut off: never finished
            ],
        );
        let events = events_from_transcript(&path).unwrap();
        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        assert_eq!(s.active_ms, 8_000);
        assert_eq!(
            s.prompts[0].outcome,
            Some(crate::session::Outcome::Completed)
        );
        assert_eq!(s.prompts[1].outcome, None);
    }

    #[test]
    fn a_legacy_slash_command_starts_its_own_turn() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("p/command.jsonl");
        write_rows(
            &path,
            &[
                user(1, "p1", json!("go"), json!({})),
                tool_use(2, "t1", "Bash", json!({"command":"make"})),
                result(3, "t1", json!({"is_error":true}), json!({})),
                json!({"type":"system","subtype":"turn_duration","timestamp":ts(4)}),
                user(
                    5,
                    "p2",
                    json!("<command-name>/security-review</command-name>"),
                    json!({}),
                ),
                tool_use(6, "t2", "Bash", json!({"command":"make"})),
                result(7, "t2", json!({}), json!({})),
                json!({"type":"system","subtype":"turn_duration","timestamp":ts(8)}),
                user(9, "p3", json!("<command-message>security-review</command-message>\n<command-name>/security-review</command-name>"),json!({})),
                tool_use(10, "t3", "Bash", json!({"command":"make"})),
            ],
        );
        let events = events_from_transcript(&path).unwrap();
        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        assert_eq!(s.tool_calls[0].prompt_id.as_deref(), Some("p1"));
        assert_eq!(s.tool_calls[1].prompt_id.as_deref(), Some("p2"));
        assert_eq!(s.tool_calls[2].prompt_id.as_deref(), Some("p3"));
    }

    #[test]
    fn a_turn_ends_for_its_prompt_when_a_background_task_reported_in_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("p/notified.jsonl");
        let notified = |second: u32, content: Value| {
            user(
                second,
                "n1",
                content,
                json!({ "turnOrigin": "task_notification" }),
            )
        };
        write_rows(
            &path,
            &[
                user(1, "p1", json!("go"), json!({ "turnOrigin": "human" })),
                tool_use(2, "t1", "Bash", json!({ "command": "make &" })),
                result(3, "t1", json!({}), json!({})),
                notified(4, json!("<task-notification>done</task-notification>")),
                tool_use(5, "t2", "Bash", json!({ "command": "make test" })),
                notified(
                    6,
                    json!([{ "type": "tool_result", "tool_use_id": "t2", "content": "ok" }]),
                ),
                json!({ "type": "system", "subtype": "turn_duration", "timestamp": ts(8) }),
            ],
        );
        let events = events_from_transcript(&path).unwrap();
        let stops: Vec<&Value> = events
            .iter()
            .filter(|e| e["hook"] == "Stop")
            .map(|e| &e["payload"]["prompt_id"])
            .collect();
        assert_eq!(stops, [&json!("p1")]);
        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        assert_eq!(
            s.prompts[0].outcome,
            Some(crate::session::Outcome::Completed)
        );
        assert_eq!(s.prompts[0].ended_at.unwrap().timestamp() % 60, 8);
        assert_eq!(s.tool_calls[1].prompt_id.as_deref(), Some("p1"));
    }

    #[test]
    fn work_a_background_task_starts_after_the_turn_counts_and_the_wait_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("p/later.jsonl");
        let duration = |second: u32| json!({ "type": "system", "subtype": "turn_duration", "timestamp": ts(second) });
        write_rows(
            &path,
            &[
                user(1, "p1", json!("go"), json!({ "turnOrigin": "human" })),
                tool_use(2, "t1", "Bash", json!({ "command": "make &" })),
                result(3, "t1", json!({}), json!({})),
                duration(5),
                user(
                    30,
                    "n1",
                    json!("<task-notification>done</task-notification>"),
                    json!({ "turnOrigin": "task_notification" }),
                ),
                tool_use(31, "t2", "Bash", json!({ "command": "make test" })),
                user(
                    32,
                    "n1",
                    json!([{ "type": "tool_result", "tool_use_id": "t2", "content": "ok" }]),
                    json!({}),
                ),
                duration(35),
            ],
        );
        let events = events_from_transcript(&path).unwrap();
        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        assert_eq!(s.prompts.len(), 1);
        assert_eq!(s.active_ms, 4_000 + 4_000);
        // The turn had stopped: what the notification set going is its own
        // turn, as the hooks record it, so it is no retry of the prompt's.
        assert_eq!(s.tool_calls[1].prompt_id.as_deref(), Some("n1"));
    }

    #[test]
    fn an_interrupted_turn_is_over_and_takes_no_later_background_turn() {
        // The background task's turn hours later, and within the pause that
        // joins work under no prompt's id to a turn that did not stop: the
        // interruption ends the turn all the same.
        for times in [
            ["13:00:00", "13:00:10", "13:00:50", "13:01:00"],
            ["10:01:00", "10:01:10", "10:01:50", "10:02:00"],
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("p/interrupted.jsonl");
            let at = |mut row: Value, time: &str| {
                row["timestamp"] = json!(format!("2026-11-01T{time}.000Z"));
                row
            };
            write_rows(
                &path,
                &[
                    user(0, "p1", json!("go"), json!({ "turnOrigin": "human" })),
                    tool_use(1, "t1", "Bash", json!({ "command": "make &" })),
                    result(2, "t1", json!({}), json!({})),
                    user(
                        3,
                        "p1",
                        json!([{ "type": "text", "text": "[Request interrupted by user]" }]),
                        json!({}),
                    ),
                    at(
                        user(
                            0,
                            "n1",
                            json!("<task-notification>done</task-notification>"),
                            json!({ "turnOrigin": "task_notification" }),
                        ),
                        times[0],
                    ),
                    at(
                        tool_use(0, "t2", "Bash", json!({ "command": "make test" })),
                        times[1],
                    ),
                    at(
                        user(
                            0,
                            "n1",
                            json!([{ "type": "tool_result", "tool_use_id": "t2", "content": "ok" }]),
                            json!({}),
                        ),
                        times[2],
                    ),
                    at(
                        json!({ "type": "system", "subtype": "turn_duration" }),
                        times[3],
                    ),
                ],
            );
            let events = events_from_transcript(&path).unwrap();
            let stops: Vec<&Value> = events
                .iter()
                .filter(|e| e["hook"] == "Stop" || e["hook"] == "TurnResumed")
                .map(|e| &e["payload"]["prompt_id"])
                .collect();
            assert_eq!(stops, [&json!("n1")], "{times:?}");
            let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
            assert_eq!(s.prompts.len(), 1);
            assert_eq!(s.prompts[0].outcome, None, "{times:?}");
            assert_eq!(s.active_ms, 2_000, "{times:?}");
        }
    }

    #[test]
    fn a_background_stop_under_an_interrupted_prompt_does_not_complete_it() {
        // The background task's notification came under the interrupted
        // prompt's id, and so does the stop its turn ended with.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("p/interrupted.jsonl");
        let at = |mut row: Value, time: &str| {
            row["timestamp"] = json!(format!("2026-11-01T{time}.000Z"));
            row
        };
        write_rows(
            &path,
            &[
                user(0, "p1", json!("go"), json!({ "turnOrigin": "human" })),
                tool_use(1, "t1", "Bash", json!({ "command": "make &" })),
                result(2, "t1", json!({}), json!({})),
                user(
                    3,
                    "p1",
                    json!([{ "type": "text", "text": "[Request interrupted by user]" }]),
                    json!({}),
                ),
                at(
                    user(
                        0,
                        "p1",
                        json!("<task-notification>done</task-notification>"),
                        json!({ "turnOrigin": "task_notification" }),
                    ),
                    "10:01:00",
                ),
                at(
                    tool_use(0, "t2", "Bash", json!({ "command": "make test" })),
                    "10:01:10",
                ),
                at(
                    user(
                        0,
                        "p1",
                        json!([{ "type": "tool_result", "tool_use_id": "t2", "content": "ok" }]),
                        json!({}),
                    ),
                    "10:01:50",
                ),
                at(
                    json!({ "type": "system", "subtype": "turn_duration" }),
                    "10:02:00",
                ),
            ],
        );
        let events = events_from_transcript(&path).unwrap();
        let stops: Vec<&Value> = events
            .iter()
            .filter(|e| e["hook"] == "Stop")
            .map(|e| &e["payload"]["prompt_id"])
            .collect();
        assert_eq!(stops, [&json!("p1")]);
        let s = crate::normalize::from_events(&events, None, "claude-code").unwrap();
        assert_eq!(s.prompts.len(), 1);
        assert_eq!(s.prompts[0].outcome, None);
        assert_eq!(s.prompts[0].ended_at, None);
        assert_eq!(s.active_ms, 2_000);
    }

    #[test]
    fn a_transcript_without_dated_rows_imports_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("p/empty.jsonl");
        write_rows(&path, &[json!({ "type": "ai-title", "aiTitle": "t" })]);
        assert!(events_from_transcript(&path).unwrap().is_empty());
        let report = import_all(&claude_only(dir.path()), &dir.path().join("data"), &[], &[]);
        assert_eq!(report.empty, 1);
    }
}
