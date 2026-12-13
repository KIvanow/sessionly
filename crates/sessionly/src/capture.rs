//! Hook entry point: append the raw Claude Code hook payload to the local ledger.
//!
//! Claude Code runs this on every hook event, so it has to be fast and silent.
//! It never prints: Claude Code reads a hook's stdout, and for some events
//! (SessionStart, UserPromptSubmit, PreCompact, PostModelSwitch) that output is
//! fed to the model. Failures are logged to `_errors.log` and never surface as a
//! non-zero exit, so a capture problem can't block the user's session.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::Result;
use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};

/// Version of the raw record envelope written to disk.
pub const RECORD_VERSION: u64 = 1;

/// How long to wait for another capture to release the file before writing anyway.
const LOCK_WAIT: Duration = Duration::from_millis(1500);

/// Which agent sent a hook payload. Cursor and Grok both run hooks written
/// for Claude Code (they read `~/.claude/settings.json`), and Codex sends
/// payloads of the same shape from its own hooks file, so one capture
/// command hears from all four and has to tell them apart by the payload.
/// OpenCode's plugin sends one when a session goes idle.
pub fn detect_source(payload: &Value) -> &'static str {
    let has = |key: &str| payload.get(key).is_some();
    let transcript = payload["transcript_path"].as_str().unwrap_or_default();
    // OpenCode's plugin, which `sessionly install` writes, says it is.
    if has("opencode_plugin") {
        crate::paths::OPENCODE
    } else if has("cursor_version") || has("conversation_id") || transcript.contains("/.cursor/") {
        crate::paths::CURSOR
    } else if has("workspaceRoot") || has("hookEventName") || transcript.contains("/.grok/") {
        crate::paths::GROK
    } else if is_codex_rollout(transcript)
        // Codex's `transcript_path` can be null, as for a session with no
        // rollout file. Its payloads still name the turn (`turn_id`) where
        // Claude Code's name the prompt (`prompt_id`), and its SessionStart,
        // which has no turn yet, has `permission_mode` but not the
        // `scratchpad_dir` Claude Code adds.
        || (transcript.is_empty()
            && !has("prompt_id")
            && (has("turn_id") || (has("permission_mode") && !has("scratchpad_dir"))))
    {
        crate::paths::CODEX
    } else {
        crate::paths::CLAUDE_CODE
    }
}

/// True for the path of a Codex session file: `…/rollout-<time>-<thread>.jsonl`,
/// wherever `CODEX_HOME` puts it.
fn is_codex_rollout(transcript: &str) -> bool {
    let name = transcript.rsplit(['/', '\\']).next().unwrap_or_default();
    name.starts_with("rollout-")
        || transcript.contains("/.codex/sessions/")
        || transcript.contains("/.codex/archived_sessions/")
}

/// Wrap a raw hook payload in the envelope stored on disk. A payload that
/// isn't a JSON object is kept as text under `_unparsed`, still filed under
/// its session when the id can be found.
pub fn build_record(raw: &str, received_at: &str) -> Value {
    let (payload, hook, session_id, source) = match serde_json::from_str::<Value>(raw) {
        Ok(v @ Value::Object(_)) => {
            let text = |key: &str| v.get(key).and_then(Value::as_str);
            let hook = text("hook_event_name").or(text("hookEventName"));
            let hook = hook.unwrap_or("?").to_string();
            let session_id = ["session_id", "conversation_id", "sessionId"]
                .iter()
                .find_map(|key| v.get(*key).filter(|id| id.is_string()))
                .cloned()
                .unwrap_or(Value::Null);
            let source = detect_source(&v);
            (v, hook, session_id, source)
        }
        _ => (
            json!({ "_unparsed": raw }),
            find_string_field(raw, "hook_event_name").unwrap_or_else(|| "?".into()),
            find_string_field(raw, "session_id").map_or(Value::Null, Value::String),
            crate::paths::CLAUDE_CODE,
        ),
    };
    json!({
        "v": RECORD_VERSION,
        "source": source,
        "received_at": received_at,
        "hook": hook,
        "session_id": session_id,
        "payload": payload,
    })
}

/// Best-effort `"key": "value"` lookup in text that failed to parse as JSON.
fn find_string_field(raw: &str, key: &str) -> Option<String> {
    let after_key = &raw[raw.find(&format!("\"{key}\""))? + key.len() + 2..];
    let value = after_key.trim_start().strip_prefix(':')?.trim_start();
    let value = value.strip_prefix('"')?;
    let end = value.find('"')?;
    let found = &value[..end];
    (!found.is_empty() && !found.contains('\\')).then(|| found.to_string())
}

/// File name for a session's raw log; anything outside `[A-Za-z0-9_-]` is dropped.
pub fn file_stem(session_id: Option<&str>) -> String {
    let stem: String = session_id
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if stem.is_empty() {
        "_unknown".to_string()
    } else {
        stem
    }
}

/// Read one payload from `input` and append it to
/// `raw_root/<agent>/<session_id>.jsonl`. Returns the file written and the
/// hook event's name.
///
/// `surroundings` may add to the record what only the place it runs in
/// knows (see [`where_it_runs`]). On a person's own machine it adds nothing
/// unless that person asked for shell commands' changes to be counted. What
/// it keeps beside the capture (worktrees, Grok's version) is not in the record.
pub fn capture(
    raw_root: &Path,
    input: &mut impl Read,
    received_at: &str,
    surroundings: impl Fn(&mut Value),
) -> Result<(PathBuf, String)> {
    let mut bytes = Vec::new();
    input.read_to_end(&mut bytes)?;
    let mut record = build_record(&String::from_utf8_lossy(&bytes), received_at);
    let stem = file_stem(record["session_id"].as_str());
    let source = record["source"]
        .as_str()
        .unwrap_or(crate::paths::CLAUDE_CODE)
        .to_string();
    let source = source.as_str();
    // A payload with no transcript path may be either agent's. If the
    // session already has events filed under exactly one of them, it stays
    // there, so that it is not in two places. Sessions with no id of their
    // own are not one session, and are left where they were detected. So is
    // an event known to be Cursor's or Grok's: only those two are in doubt.
    let no_path = record["payload"]["transcript_path"]
        .as_str()
        .is_none_or(str::is_empty);
    let either = [crate::paths::CODEX, crate::paths::CLAUDE_CODE];
    let source = if no_path && either.contains(&source) && stem != "_unknown" {
        let filed: Vec<&str> = either
            .into_iter()
            .filter(|other| raw_root.join(other).join(format!("{stem}.jsonl")).exists())
            .collect();
        match filed.as_slice() {
            [only] => only,
            _ => source,
        }
    } else {
        source
    };
    record["source"] = json!(source);
    surroundings(&mut record);
    let path = raw_root.join(source).join(format!("{stem}.jsonl"));
    let mut line = serde_json::to_string(&record)?;
    line.push('\n');
    append(&path, line.as_bytes())?;
    let hook = record["hook"].as_str().unwrap_or("?").to_string();
    Ok((path, hook))
}

/// What the place a capture runs in adds to a record (see `around`), and
/// beside it, which worktrees its tool's files are in, while they surely
/// are there (see `worktrees`).
fn where_it_runs(record: &mut Value) {
    let Ok(data_dir) = crate::paths::data_dir() else {
        return;
    };
    around(&data_dir, record);
    if record["hook"] == "SessionEnd" && record["runtime"].is_null() {
        crate::changes::forget(&data_dir, record);
    }
    crate::worktrees::capture(&data_dir, record);
    installed_version(&data_dir, record, crate::paths::grok_home);
}

/// Grok says its version neither in its session files nor to its hooks, so
/// as a Grok session starts the one installed here is kept for it (see
/// `installed`), in a file of the session's own and not in the record. A
/// session is built with it from there (`sync`).
///
/// Two events say that a session starts. Its own `SessionStart`, where it
/// is a new one (`new`, of the two sources Grok names: a saved session
/// opened again starts too, as `load`, with whatever Grok is installed by
/// then). And for a subagent, which runs as a session of its own that
/// Grok's hooks are not told the start of, the `SubagentStart` of the
/// session that started it, which names it. A session the hooks first see
/// partway, or opened again later, may have started on another version, and
/// has none.
fn installed_version(data_dir: &Path, record: &Value, grok_home: impl FnOnce() -> Option<PathBuf>) {
    if record["source"] != crate::paths::GROK {
        return;
    }
    let payload = &record["payload"];
    let started = match record["hook"].as_str() {
        Some("SessionStart") if payload["source"] == "new" => record["session_id"].as_str(),
        Some("SubagentStart") => payload["subagentId"].as_str(),
        _ => None,
    };
    // Events that name no session share a file: they are not one session.
    let Some(stem) = started
        .map(|id| file_stem(Some(id)))
        .filter(|stem| stem != "_unknown")
    else {
        return;
    };
    let dir = crate::installed::dir(data_dir, crate::paths::GROK);
    let file = crate::installed::file(&dir, &stem);
    // Started before (a subagent gone on with): nothing is asked of Grok's folder.
    if crate::installed::noted(&file).is_some() {
        return;
    }
    // A session starts once, and this is all that says why it has no version.
    let unkept = |why: &str| {
        log_error(
            &data_dir.join("raw"),
            &format!("agent version of {stem}: {why}"),
        );
    };
    // Grok writes the file before it calls a hook: one that says no version
    // is a Grok that writes it otherwise, and every session's is lost to it.
    let Some(version) = grok_home().and_then(|home| crate::installed::grok_version(&home)) else {
        return unkept("Grok's .metadata_version is not there, or says no version");
    };
    if let Err(err) = crate::installed::note(&file, &version) {
        unkept(&format!("{err:#}"));
    }
}

/// Note in `raw_root/_errors.log` what went wrong beside a capture, at the
/// time it did. Nothing a hook does may fail the hook, so this cannot fail either.
pub(crate) fn log_error(raw_root: &Path, what: &str) {
    let at = Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true);
    let _ = append(
        &raw_root.join("_errors.log"),
        format!("{at} {what}\n").as_bytes(),
    );
}

/// What a cloud agent's sandbox adds to a record: under `runtime`, what the
/// platform says about the session (see `runtime`), and for a shell command
/// what it changed in the working tree (see `changes`). On a person's own
/// machine only the second, and as much of it as the `shell_edits` setting
/// says: there the agent is not the only one at work.
fn around(data_dir: &Path, record: &mut Value) {
    use crate::changes::Where;
    use crate::config::ShellEdits;
    let text = |key: &str| record[key].as_str().unwrap_or_default().to_string();
    let at = match crate::runtime::describe(&text("source"), &text("hook")) {
        Some(said) => {
            record["runtime"] = said;
            Where::Sandbox
        }
        None => {
            let boundary = text("source") == "codex"
                && matches!(text("hook").as_str(), "Stop" | "StopFailure" | "SessionEnd");
            // Only tool events are looked at: the setting is not read for the rest.
            if !boundary && !record["payload"]["tool_name"].is_string() {
                return;
            }
            let counted = crate::paths::config_path()
                .map_or(ShellEdits::Off, |path| crate::config::shell_edits(&path));
            if counted == ShellEdits::Off {
                return;
            }
            Where::Machine {
                sure: counted == ShellEdits::Sure,
            }
        }
    };
    if let Some(Value::Object(seen)) = crate::changes::observe(data_dir, record, at) {
        for (key, value) in seen {
            record[key] = value;
        }
    }
}

/// Hook entry point. Always returns exit code 0 and never prints.
pub fn run() -> i32 {
    let received_at = Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true);
    // No home directory: nowhere safe to write. Still read the payload, so
    // the process feeding it to us doesn't hit a closed pipe.
    let Ok(raw_dir) = crate::paths::raw_root() else {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
        return 0;
    };
    match capture(
        &raw_dir,
        &mut std::io::stdin().lock(),
        &received_at,
        where_it_runs,
    ) {
        Ok((_, hook)) => {
            if let Ok(data_dir) = crate::paths::data_dir() {
                crate::auto::maybe_spawn(&hook, &data_dir);
            }
        }
        Err(err) => {
            let _ = append(
                &raw_dir.join("_errors.log"),
                format!("{received_at} {err:#}\n").as_bytes(),
            );
        }
    }
    0
}

/// Store an event that no hook sent (see `turn`), as `run` stores one that a
/// hook did. Errors are logged the same way and never returned.
pub fn store(payload: &Value) {
    let received_at = Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true);
    let Ok(raw_dir) = crate::paths::raw_root() else {
        return;
    };
    let text = payload.to_string();
    if let Err(err) = capture(&raw_dir, &mut text.as_bytes(), &received_at, where_it_runs) {
        let _ = append(
            &raw_dir.join("_errors.log"),
            format!("{received_at} {err:#}\n").as_bytes(),
        );
    }
}

/// Append `bytes` in one write, under an exclusive lock so parallel hook calls
/// never interleave. If the lock can't be had in time we write anyway: a hook
/// must not stall the session.
pub(crate) fn append(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent() {
        crate::paths::create_private_dir(dir)?;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file: File = options.open(path)?;
    let deadline = Instant::now() + LOCK_WAIT;
    while file.try_lock().is_err() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(2));
    }
    file.write_all(bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// A session on a person's own machine: nothing is added.
    fn local(_record: &mut Value) {}

    #[test]
    fn what_a_cloud_platform_says_is_stored_with_the_event() {
        let dir = tempfile::tempdir().unwrap();
        let cloud = |record: &mut Value| {
            let id = format!("{}/{}", record["source"], record["hook"]);
            record["runtime"] = json!({ "kind": "cloud", "id": id });
        };
        let payload = br#"{"session_id":"s1","hook_event_name":"Stop"}"#;
        let (path, _) = capture(dir.path(), &mut &payload[..], "t", cloud).unwrap();
        let record: Value =
            serde_json::from_str(fs::read_to_string(&path).unwrap().trim()).unwrap();
        assert_eq!(
            record["runtime"],
            json!({ "kind": "cloud", "id": "\"claude-code\"/\"Stop\"" })
        );
        assert_eq!(
            record["payload"],
            json!({ "session_id": "s1", "hook_event_name": "Stop" })
        );

        capture(dir.path(), &mut &payload[..], "t", local).unwrap();
        let last: Value =
            serde_json::from_str(fs::read_to_string(&path).unwrap().lines().last().unwrap())
                .unwrap();
        assert_eq!(last.get("runtime"), None);
    }

    #[test]
    fn the_opencode_plugin_is_filed_under_opencode() {
        let dir = tempfile::tempdir().unwrap();
        let payload = br#"{"session_id":"ses_1","hook_event_name":"Stop","opencode_plugin":1}"#;
        let (path, hook) = capture(dir.path(), &mut &payload[..], "t", local).unwrap();
        assert_eq!(path, dir.path().join("opencode/ses_1.jsonl"));
        assert_eq!(hook, "Stop");
    }

    #[test]
    fn wraps_payload_with_hook_and_session() {
        let record = build_record(
            r#"{"session_id":"abc","hook_event_name":"Stop","x":1}"#,
            "2026-01-01T00:00:00Z",
        );
        assert_eq!(record["v"], 1);
        assert_eq!(record["hook"], "Stop");
        assert_eq!(record["session_id"], "abc");
        assert_eq!(record["payload"]["x"], 1);
    }

    #[test]
    fn keeps_unparseable_input() {
        let record = build_record("not json", "t");
        assert_eq!(record["hook"], "?");
        assert_eq!(record["session_id"], Value::Null);
        assert_eq!(record["payload"]["_unparsed"], "not json");
    }

    #[test]
    fn unparseable_payload_still_goes_to_its_session() {
        // a lone surrogate escape is invalid JSON for serde_json
        let raw = r#"{"session_id": "abc-1", "hook_event_name":"PostToolUse", "out":"\ud83d"}"#;
        let record = build_record(raw, "t");
        assert_eq!(record["session_id"], "abc-1");
        assert_eq!(record["hook"], "PostToolUse");
        assert_eq!(record["payload"]["_unparsed"], raw);
    }

    #[test]
    fn file_stem_strips_path_tricks() {
        assert_eq!(file_stem(Some("../../etc/passwd")), "etcpasswd");
        assert_eq!(file_stem(Some("5233c02a-28f3")), "5233c02a-28f3");
        assert_eq!(file_stem(None), "_unknown");
        assert_eq!(file_stem(Some("/..")), "_unknown");
    }

    #[test]
    fn appends_one_line_per_call() {
        let dir = tempfile::tempdir().unwrap();
        let payload = br#"{"session_id":"s1","hook_event_name":"PreToolUse"}"#;
        capture(dir.path(), &mut &payload[..], "t1", local).unwrap();
        let (path, hook) = capture(dir.path(), &mut &payload[..], "t2", local).unwrap();
        assert_eq!(hook, "PreToolUse");
        let text = fs::read_to_string(path).unwrap();
        let lines: Vec<Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[1]["received_at"], "t2");
    }

    #[test]
    fn files_each_agent_under_its_own_name() {
        let dir = tempfile::tempdir().unwrap();
        let cases: [(&str, &str, &str); 8] = [
            (
                r#"{"session_id":"c1","hook_event_name":"Stop","transcript_path":"/home/u/.claude/projects/p/c1.jsonl"}"#,
                "claude-code",
                "c1",
            ),
            // Grok sends Claude's field names and its own camel-case twins.
            (
                r#"{"session_id":"g1","sessionId":"g1","hook_event_name":"Stop","hookEventName":"Stop","workspaceRoot":"/w"}"#,
                "grok",
                "g1",
            ),
            (
                r#"{"conversation_id":"k1","hook_event_name":"stop","cursor_version":"2.0"}"#,
                "cursor",
                "k1",
            ),
            // Claude Code names the prompt, not the turn
            (
                r#"{"session_id":"c2","prompt_id":"p1","turn_id":"t1","hook_event_name":"Stop","transcript_path":null}"#,
                "claude-code",
                "c2",
            ),
            // a project that happens to be called .codex
            (
                r#"{"session_id":"c3","hook_event_name":"Stop","transcript_path":"/home/u/.codex/projects/c3.jsonl"}"#,
                "claude-code",
                "c3",
            ),
            // its SessionStart has no turn yet
            (
                r#"{"session_id":"x3","hook_event_name":"SessionStart","permission_mode":"default","transcript_path":null}"#,
                "codex",
                "x3",
            ),
            // A session with no rollout file has no path to tell it by.
            (
                r#"{"session_id":"x2","turn_id":"t1","hook_event_name":"Stop","transcript_path":null}"#,
                "codex",
                "x2",
            ),
            (
                r#"{"session_id":"x1","turn_id":"t1","hook_event_name":"Stop","transcript_path":"/data/codex/sessions/2026/11/16/rollout-2026-11-16T12-00-00-x1.jsonl"}"#,
                "codex",
                "x1",
            ),
        ];
        for (payload, source, id) in cases {
            let (path, _) = capture(dir.path(), &mut payload.as_bytes(), "t", local).unwrap();
            assert_eq!(path, dir.path().join(source).join(format!("{id}.jsonl")));
            let record: Value =
                serde_json::from_str(fs::read_to_string(path).unwrap().trim()).unwrap();
            assert_eq!(record["source"], source);
            assert_eq!(record["session_id"], id);
        }
    }

    #[test]
    fn the_version_installed_is_kept_as_a_new_grok_session_starts() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let grok_home = data.join("grok");
        fs::create_dir_all(&grok_home).unwrap();
        let installed = |version: &str| {
            fs::write(grok_home.join(".metadata_version"), version).unwrap();
        };
        let event = |id: &str, hook: &str, source: Option<&str>| {
            let mut payload = json!({ "session_id": id, "sessionId": id, "hook_event_name": hook,
                                      "hookEventName": hook, "workspaceRoot": "/w" });
            if let Some(source) = source {
                payload["source"] = json!(source);
            }
            let noted = |record: &mut Value| {
                installed_version(data, record, || Some(grok_home.clone()));
            };
            let bytes = payload.to_string();
            let (path, _) = capture(&data.join("raw"), &mut bytes.as_bytes(), "t", noted).unwrap();
            // Nothing of it is in the record.
            assert!(!fs::read_to_string(path).unwrap().contains("agent_version"));
        };
        let kept = |id: &str| crate::installed::noted(&data.join("agent-versions/grok").join(id));

        installed("1.0.77");
        event("g1", "SessionStart", Some("new"));
        assert_eq!(kept("g1").as_deref(), Some("1.0.77"));
        // Grok is updated and the session opened again: it started on the first.
        installed("1.0.90");
        event("g1", "Stop", None);
        event("g1", "SessionStart", Some("load"));
        event("g1", "SessionStart", Some("new"));
        assert_eq!(kept("g1").as_deref(), Some("1.0.77"));

        // One the hooks first see partway, or opened again, started on a
        // version nobody noted.
        event("g2", "UserPromptSubmit", None);
        event("g2", "Stop", None);
        event("g3", "SessionStart", Some("load"));
        event("g4", "SessionStart", None);
        assert_eq!((kept("g2"), kept("g3"), kept("g4")), (None, None, None));

        // A subagent is a session of its own, which the hooks are told the
        // start of by the session that started it, on the Grok installed then.
        let subagent = |parent: &str, child: Option<&str>| {
            let mut payload = json!({ "session_id": parent, "sessionId": parent,
                "hook_event_name": "SubagentStart", "hookEventName": "SubagentStart",
                "subagentType": "explore", "workspaceRoot": "/w" });
            if let Some(child) = child {
                payload["subagentId"] = json!(child);
            }
            let noted = |record: &mut Value| {
                installed_version(data, record, || Some(grok_home.clone()));
            };
            let bytes = payload.to_string();
            capture(&data.join("raw"), &mut bytes.as_bytes(), "t", noted).unwrap();
        };
        subagent("g1", Some("r1"));
        assert_eq!(kept("r1").as_deref(), Some("1.0.90"));
        assert_eq!(kept("g1").as_deref(), Some("1.0.77"));
        // One that names no session, or none a file can be named for, keeps none:
        // such events share a file.
        subagent("g1", None);
        subagent("g1", Some("/.."));
        event("", "SessionStart", Some("new"));
        assert_eq!(kept("_unknown"), None);
        assert_eq!(
            fs::read_dir(data.join("agent-versions/grok"))
                .unwrap()
                .count(),
            2
        );

        // The others say their own: Grok's folder is not looked for.
        let unasked = |record: &mut Value| {
            installed_version(data, record, || panic!("not a new Grok session"));
        };
        let claude = r#"{"session_id":"c1","hook_event_name":"SessionStart","source":"startup","transcript_path":"/home/u/.claude/projects/p/c1.jsonl"}"#;
        let grok = r#"{"session_id":"g5","sessionId":"g5","hook_event_name":"Stop","hookEventName":"Stop","workspaceRoot":"/w"}"#;
        for payload in [claude, grok] {
            capture(&data.join("raw"), &mut payload.as_bytes(), "t", unasked).unwrap();
        }
        assert_eq!((kept("c1"), kept("g5")), (None, None));
        assert!(!data.join("agent-versions/claude-code").exists());

        // Where it cannot be told the event is stored all the same, with none kept.
        let nowhere = |record: &mut Value| {
            installed_version(data, record, || Some(data.join("no-such")));
        };
        let start = r#"{"session_id":"g6","sessionId":"g6","hook_event_name":"SessionStart","hookEventName":"SessionStart","source":"new","workspaceRoot":"/w"}"#;
        let (path, _) = capture(&data.join("raw"), &mut start.as_bytes(), "t", nowhere).unwrap();
        assert!(path.exists());
        assert_eq!(kept("g6"), None);
        // It is said that it could not: a Grok that writes its version
        // otherwise would leave every session without one.
        let errors = || fs::read_to_string(data.join("raw/_errors.log")).unwrap();
        assert!(errors().contains(" agent version of g6: Grok's .metadata_version"));
        installed("v1.0.90");
        event("g8", "SessionStart", Some("new"));
        assert_eq!(kept("g8"), None);
        assert!(errors().contains(" agent version of g8: Grok's .metadata_version"));
        assert_eq!(errors().lines().count(), 2);
        // One that has its version is not asked about again, nor said to have none.
        subagent("g1", Some("r1"));
        event("g1", "SessionStart", Some("new"));
        assert_eq!(errors().lines().count(), 2);

        // Kept nowhere, it is said why: the session starts only once.
        installed("1.0.90");
        fs::remove_dir_all(data.join("agent-versions")).unwrap();
        fs::write(data.join("agent-versions"), "in the way").unwrap();
        event("g7", "SessionStart", Some("new"));
        let last = errors().lines().last().unwrap().to_string();
        assert!(
            last.contains(" agent version of g7: ") && !last.contains("Grok's"),
            "{last}"
        );
        assert_eq!(errors().lines().count(), 3);
    }

    #[test]
    fn a_session_stays_where_its_first_events_were_filed() {
        let dir = tempfile::tempdir().unwrap();
        let files = |source: &str| fs::read_dir(dir.path().join(source)).map_or(0, Iterator::count);
        for payload in [
            r#"{"session_id":"k9","hook_event_name":"SessionStart","transcript_path":"/home/u/.claude/projects/p/k9.jsonl"}"#,
            // no path, and a field only Codex sends: it is still k9
            r#"{"session_id":"k9","turn_id":"t1","hook_event_name":"Stop","transcript_path":null}"#,
        ] {
            capture(dir.path(), &mut payload.as_bytes(), "t", local).unwrap();
        }
        assert_eq!((files("claude-code"), files("codex")), (1, 0));
        let lines = fs::read_to_string(dir.path().join("claude-code/k9.jsonl")).unwrap();
        assert_eq!(lines.lines().count(), 2);
        assert!(lines
            .lines()
            .all(|l| l.contains("\"source\":\"claude-code\"")));
    }

    #[test]
    fn an_event_known_to_be_another_agents_is_not_moved() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("claude-code")).unwrap();
        fs::write(dir.path().join("claude-code/k7.jsonl"), "").unwrap();
        // Cursor's, with no transcript yet, and a file of that name elsewhere
        let payload = r#"{"conversation_id":"k7","hook_event_name":"stop","transcript_path":null}"#;
        let (path, _) = capture(dir.path(), &mut payload.as_bytes(), "t", local).unwrap();
        assert_eq!(path, dir.path().join("cursor/k7.jsonl"));
    }

    #[test]
    fn a_session_filed_in_both_places_is_left_where_it_is_detected() {
        let dir = tempfile::tempdir().unwrap();
        for source in ["codex", "claude-code"] {
            fs::create_dir_all(dir.path().join(source)).unwrap();
            fs::write(dir.path().join(source).join("k8.jsonl"), "").unwrap();
        }
        // no path, no way to tell: Claude Code's by default
        let payload = r#"{"session_id":"k8","hook_event_name":"Stop","transcript_path":null}"#;
        let (path, _) = capture(dir.path(), &mut payload.as_bytes(), "t", local).unwrap();
        assert_eq!(path, dir.path().join("claude-code/k8.jsonl"));
        // sessions with no id are not one session
        fs::create_dir_all(dir.path().join("codex")).unwrap();
        fs::write(dir.path().join("codex/_unknown.jsonl"), "").unwrap();
        let (path, _) = capture(dir.path(), &mut &b"{"[..], "t", local).unwrap();
        assert_eq!(path, dir.path().join("claude-code/_unknown.jsonl"));
    }

    #[test]
    fn non_utf8_input_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let (path, _) = capture(dir.path(), &mut &b"\xff\xfe{"[..], "t", local).unwrap();
        assert!(path.ends_with("claude-code/_unknown.jsonl"));
        assert_eq!(fs::read_to_string(path).unwrap().lines().count(), 1);
    }

    #[test]
    fn a_held_lock_delays_but_does_not_block() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let holder = File::create(&path).unwrap();
        holder.lock().unwrap();
        let start = Instant::now();
        append(&path, b"line\n").unwrap();
        assert!(start.elapsed() < LOCK_WAIT + Duration::from_secs(2));
        assert_eq!(fs::read_to_string(&path).unwrap(), "line\n");
    }
}
