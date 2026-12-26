//! What each shell command of a session was doing: `explore`, `edit`, `test`
//! and so on, as a small model reads the command.
//!
//! On a person's own machine the model is a folder `sessionly model install`
//! fills (`activity` in the data directory): the model, and a worker that
//! runs it, started when a sync has a command to ask about. The command
//! never leaves the machine; its activity is kept in the record. Without the
//! folder no command is looked at, and everything else is as it was.
//!
//! A sandbox in the cloud is new each time, and the model is large to fetch
//! into each. There, when the environment asks for it
//! (`SESSIONLY_COMMANDS=on`), the record keeps each command whole, for a
//! server that names the activity itself (see `upload`).
//!
//! An answer is a model's and can be wrong. The model leaves about one
//! command in eight without one.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use serde_json::Value;

use crate::session::{Activity, Session};

/// The tools a shell command is run with: every agent's as it is named
/// here, and Cursor's own where its hooks saw the call.
pub const SHELL: [&str; 2] = ["Bash", "Shell"];

/// How long a sync may spend asking the model: one a command waits for, and
/// one nobody waits for. What is left over is asked the next time the
/// session is built, which is when it next changes; `sessionly sync --force`
/// builds every session, and asks about everything.
const WAITED_FOR: Duration = Duration::from_secs(3);
const PATIENT: Duration = Duration::from_secs(30);

/// What the worker is called in the folder.
const WORKER: &str = if cfg!(windows) {
    "sessionly-activity.exe"
} else {
    "sessionly-activity"
};

/// What the ONNX Runtime library is called on this system.
const LIBRARY: &str = if cfg!(target_os = "macos") {
    "libonnxruntime.dylib"
} else if cfg!(windows) {
    "onnxruntime.dll"
} else {
    "libonnxruntime.so"
};

/// Everything the folder holds.
const FILES: [&str; 5] = [
    "policy.json",
    "tokenizer.json",
    "model.onnx",
    LIBRARY,
    WORKER,
];

/// Where the model is kept on this machine.
pub fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("activity")
}

/// The name of the model in `dir`, as its policy gives it. None without one.
pub fn installed(dir: &Path) -> Option<String> {
    let policy: Value =
        serde_json::from_slice(&std::fs::read(dir.join("policy.json")).ok()?).ok()?;
    let name = policy["model"].as_str().filter(|name| !name.is_empty())?;
    FILES
        .iter()
        .all(|file| dir.join(file).is_file())
        .then(|| name.to_string())
}

/// The worker, started and ready.
struct Worker {
    child: Child,
    ask: ChildStdin,
    said: BufReader<ChildStdout>,
}

impl Worker {
    fn start(dir: &Path) -> Result<Worker> {
        let mut child = Command::new(dir.join(WORKER))
            .arg(dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .with_context(|| format!("{} could not be started", dir.join(WORKER).display()))?;
        let ask = child.stdin.take().context("the worker takes no input")?;
        let out = child.stdout.take().context("the worker gives no output")?;
        let mut worker = Worker {
            child,
            ask,
            said: BufReader::new(out),
        };
        // Its first line, once the model is loaded.
        if let Err(err) = worker.line() {
            let mut why = String::new();
            if let Some(mut stderr) = worker.child.stderr.take() {
                let _ = std::io::Read::read_to_string(&mut stderr, &mut why);
            }
            let why = why.trim();
            bail!(
                "the worker did not start: {}",
                if why.is_empty() {
                    err.to_string()
                } else {
                    why.to_string()
                }
            );
        }
        Ok(worker)
    }

    fn line(&mut self) -> Result<Value> {
        let mut line = String::new();
        ensure!(self.said.read_line(&mut line)? > 0, "the worker stopped");
        Ok(serde_json::from_str(&line)?)
    }

    fn answer(&mut self, command: &str, model: &str) -> Result<Activity> {
        writeln!(self.ask, "{}", Value::from(command))?;
        self.ask.flush()?;
        let said = self.line()?;
        if let Some(problem) = said["error"].as_str() {
            bail!("{problem}");
        }
        let labels = match &said["labels"] {
            Value::Null => None,
            labels => Some(serde_json::from_value::<Vec<String>>(labels.clone())?),
        };
        Ok(Activity {
            labels,
            // To four places: the last ones differ from one processor to the next.
            confidence: (said["confidence"].as_f64().unwrap_or(0.0) * 1e4).round() / 1e4,
            model: model.to_string(),
        })
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        // It ends when its input does; this is for one that does not.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The model on this machine, asked for as long as a sync has.
pub struct Local {
    dir: PathBuf,
    model: String,
    worker: Option<Worker>,
    /// Why the worker is not asked any more in this run, once it failed.
    failed: Option<String>,
    until: Option<Instant>,
    /// What it said of each command in this run: the same command is run
    /// many times over.
    answers: HashMap<String, Activity>,
}

impl Local {
    fn answer(&mut self, command: &str) -> Option<Activity> {
        if let Some(known) = self.answers.get(command) {
            return Some(known.clone());
        }
        if self.failed.is_some() || self.until.is_some_and(|until| Instant::now() >= until) {
            return None;
        }
        if self.worker.is_none() {
            match Worker::start(&self.dir) {
                Ok(worker) => self.worker = Some(worker),
                Err(err) => {
                    self.failed = Some(format!("{err:#}"));
                    return None;
                }
            }
        }
        match self.worker.as_mut()?.answer(command, &self.model) {
            Ok(answer) => {
                self.answers.insert(command.to_string(), answer.clone());
                Some(answer)
            }
            Err(err) => {
                self.failed = Some(format!("{err:#}"));
                self.worker = None;
                None
            }
        }
    }
}

/// What a sync does about the activity of shell commands.
pub enum Namer {
    /// Nothing: no model here, and no server asked.
    Off,
    /// Keep the commands of sessions in the cloud whole, for the server.
    Keep,
    Local(Box<Local>),
}

impl Namer {
    /// As this machine is set up: the commands kept for the server in a
    /// cloud session that asks for it, the model here where there is one.
    /// `force` asks the model about every command, however long that takes.
    pub fn new(data_dir: &Path, keep: bool, force: bool, waited: bool) -> Namer {
        if keep {
            return Namer::Keep;
        }
        let dir = dir(data_dir);
        let Some(model) = installed(&dir) else {
            return Namer::Off;
        };
        let patience = if waited { WAITED_FOR } else { PATIENT };
        Namer::Local(Box::new(Local {
            dir,
            model,
            worker: None,
            failed: None,
            until: (!force).then(|| Instant::now() + patience),
            answers: HashMap::new(),
        }))
    }

    /// Why the model stopped being asked in this run, if it failed.
    pub fn failed(&self) -> Option<&str> {
        match self {
            Namer::Local(local) => local.failed.as_deref(),
            _ => None,
        }
    }

    /// Give the shell commands of `session` their activity, or keep them
    /// whole for the server. `commands` are the whole commands by tool call;
    /// `before` is the session as it was last kept, whose answers stand.
    pub fn name(
        &mut self,
        session: &mut Session,
        commands: &HashMap<String, String>,
        before: Option<&Session>,
    ) {
        let cloud = session.runtime.is_some();
        let kept: HashMap<&str, &Activity> = before
            .map(|before| {
                before
                    .tool_calls
                    .iter()
                    .filter_map(|call| Some((call.tool_use_id.as_str(), call.activity.as_ref()?)))
                    .collect()
            })
            .unwrap_or_default();
        for call in session
            .tool_calls
            .iter_mut()
            .filter(|c| SHELL.contains(&c.tool.as_str()))
        {
            let command = commands
                .get(&call.tool_use_id)
                .filter(|command| !command.trim().is_empty());
            let was = kept.get(call.tool_use_id.as_str()).copied();
            match self {
                Namer::Off => call.activity = was.cloned(),
                Namer::Keep => {
                    call.activity = was.cloned();
                    if cloud {
                        call.command = command.cloned();
                    }
                }
                Namer::Local(local) => {
                    // An answer of this model stands; one of another is kept
                    // until this one has answered.
                    call.activity = match was {
                        Some(was) if was.model == local.model => Some(was.clone()),
                        _ => command
                            .and_then(|command| local.answer(command))
                            .or_else(|| was.cloned()),
                    };
                }
            }
        }
    }
}

/// The whole command of each shell call in a capture's events, by tool call.
pub fn commands(events: &[Value]) -> HashMap<String, String> {
    let mut found = HashMap::new();
    for event in events {
        let p = &event["payload"];
        if let (Some(id), Some(command)) = (
            p["tool_use_id"].as_str(),
            p["tool_input"]["command"].as_str(),
        ) {
            found
                .entry(id.to_string())
                .or_insert_with(|| command.to_string());
        }
    }
    found
}

/// Put the model in `from` (a folder with the model, its tokenizer and
/// policy, the ONNX Runtime library and the worker) where syncs find it, and
/// ask it one command to see that it answers. Returns the model's name.
pub fn install(data_dir: &Path, from: &Path) -> Result<String> {
    for file in FILES {
        ensure!(
            from.join(file).is_file(),
            "{} has no {file}",
            from.display()
        );
    }
    let to = dir(data_dir);
    let new = to.with_extension("new");
    let _ = std::fs::remove_dir_all(&new);
    std::fs::create_dir_all(&new)?;
    for file in FILES {
        std::fs::copy(from.join(file), new.join(file))
            .with_context(|| format!("{file} could not be copied"))?;
    }
    let checked = (|| -> Result<String> {
        let model = installed(&new).context("policy.json names no model")?;
        let mut worker = Worker::start(&new)?;
        let said = worker.answer("git status", &model)?;
        ensure!(
            said.labels.is_some_and(|labels| labels == ["git"]),
            "the model does not read `git status` as git"
        );
        Ok(model)
    })();
    let model = match checked {
        Ok(model) => model,
        Err(err) => {
            let _ = std::fs::remove_dir_all(&new);
            return Err(err);
        }
    };
    let _ = std::fs::remove_dir_all(&to);
    std::fs::rename(&new, &to)?;
    Ok(model)
}

/// Take the model away again. False if there was none.
pub fn remove(data_dir: &Path) -> Result<bool> {
    let dir = dir(data_dir);
    if !dir.exists() {
        return Ok(false);
    }
    std::fs::remove_dir_all(&dir)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::ToolCall;
    use serde_json::json;

    fn shell(id: &str) -> ToolCall {
        ToolCall {
            tool_use_id: id.into(),
            tool: SHELL[0].into(),
            ..Default::default()
        }
    }

    fn of(tool_calls: Vec<ToolCall>) -> Session {
        Session {
            tool_calls,
            ..Default::default()
        }
    }

    fn said(labels: &[&str], model: &str) -> Activity {
        Activity {
            labels: Some(labels.iter().map(|l| l.to_string()).collect()),
            confidence: 0.9,
            model: model.into(),
        }
    }

    #[test]
    fn the_whole_command_of_a_call_is_read_from_its_events() {
        let long = "x".repeat(500);
        let events = vec![
            json!({ "payload": { "tool_use_id": "t1", "tool_input": { "command": long } } }),
            json!({ "payload": { "tool_use_id": "t1", "tool_input": { "command": "later" } } }),
            json!({ "payload": { "tool_use_id": "t2", "tool_input": { "file_path": "a" } } }),
        ];
        let found = commands(&events);
        assert_eq!(found.len(), 1);
        assert_eq!(found["t1"], long);
    }

    #[test]
    fn without_a_model_no_command_is_kept_and_what_was_said_before_stands() {
        let commands = HashMap::from([("t1".to_string(), "cargo test".to_string())]);
        let mut before = of(vec![shell("t1")]);
        before.tool_calls[0].activity = Some(said(&["test"], "m1"));
        let mut session = of(vec![shell("t1"), shell("t2")]);
        Namer::Off.name(&mut session, &commands, Some(&before));
        assert_eq!(session.tool_calls[0].activity, Some(said(&["test"], "m1")));
        assert_eq!(session.tool_calls[1].activity, None);
        assert!(session.tool_calls.iter().all(|call| call.command.is_none()));
    }

    #[test]
    fn commands_are_kept_whole_only_for_a_session_in_the_cloud() {
        let commands = HashMap::from([
            ("t1".to_string(), "cargo test".to_string()),
            ("t2".to_string(), "  ".to_string()),
            ("t3".to_string(), "not a shell call".to_string()),
        ]);
        let calls = || {
            let mut other = shell("t3");
            other.tool = "Read".into();
            vec![shell("t1"), shell("t2"), other]
        };
        let mut local = of(calls());
        Namer::Keep.name(&mut local, &commands, None);
        assert!(local.tool_calls.iter().all(|call| call.command.is_none()));

        let mut cloud = Session {
            runtime: Some(Default::default()),
            ..of(calls())
        };
        Namer::Keep.name(&mut cloud, &commands, None);
        let kept: Vec<_> = cloud
            .tool_calls
            .iter()
            .map(|c| c.command.as_deref())
            .collect();
        assert_eq!(kept, [Some("cargo test"), None, None]);
    }

    #[test]
    fn a_model_that_cannot_be_started_is_asked_once_and_leaves_the_rest_alone() {
        let dir = tempfile::tempdir().unwrap();
        let mut namer = Namer::Local(Box::new(Local {
            dir: dir.path().to_path_buf(),
            model: "m2".into(),
            worker: None,
            failed: None,
            until: None,
            answers: HashMap::new(),
        }));
        let commands = HashMap::from([
            ("t1".to_string(), "cargo test".to_string()),
            ("t2".to_string(), "ls".to_string()),
        ]);
        let mut before = of(vec![shell("t1")]);
        before.tool_calls[0].activity = Some(said(&["test"], "m1"));
        let mut session = of(vec![shell("t1"), shell("t2")]);
        namer.name(&mut session, &commands, Some(&before));
        // The earlier model's answer is kept until this one gives its own.
        assert_eq!(session.tool_calls[0].activity, Some(said(&["test"], "m1")));
        assert_eq!(session.tool_calls[1].activity, None);
        assert!(namer
            .failed()
            .is_some_and(|why| why.contains("could not be started")));
    }

    #[test]
    fn a_folder_is_a_model_only_with_everything_in_it() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(installed(dir.path()), None);
        for file in FILES {
            std::fs::write(dir.path().join(file), "{\"model\":\"m1\"}").unwrap();
        }
        assert_eq!(installed(dir.path()).as_deref(), Some("m1"));
        std::fs::remove_file(dir.path().join("model.onnx")).unwrap();
        assert_eq!(installed(dir.path()), None);
        // What is not a model is not installed, and nothing is left behind.
        let data = tempfile::tempdir().unwrap();
        assert!(install(data.path(), dir.path()).is_err());
        assert!(!super::dir(data.path()).exists());
        assert!(!remove(data.path()).unwrap());
    }
}
