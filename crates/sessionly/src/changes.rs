//! What a shell command changed.
//!
//! An agent's file tools say what they changed. A shell command does not, and
//! in a cloud sandbox agents often edit with the shell (`sed -i`, a heredoc),
//! so a session there could show no changed file at all. This module looks at
//! the working tree just before a shell command runs and again just after,
//! and stores what differs with the command's event: the files, and the lines
//! added and removed.
//!
//! The working tree is read with git, into an index and an object directory
//! kept under the data directory. The repository's own index, objects and
//! HEAD are never written.
//!
//! In a sandbox (see `runtime`) the agent is the only one working, and all
//! that differs is the command's. On a person's machine whatever the person
//! saved while a command ran would be put down to the agent, and so would
//! what another session changed meanwhile. There only what is sure to be the
//! command's is counted, unless the person asks for all of it or for none
//! (`sessionly settings --shell-edits`):
//!
//! - everything, when the command was over within `QUICK_MS` and no other
//!   session was seen at work in the repository meanwhile: nobody saves a
//!   file in that time;
//! - otherwise the added lines that the command's own text spells out (a
//!   heredoc, a script given inline), and nothing of a file where it spells
//!   out none.
//!
//! What is kept for a session is removed when the session ends. A home
//! directory that is itself a repository is not looked at there.
//!
//! A command that begins `cd <somewhere> &&` (or `W=<somewhere>; cd $W &&`)
//! is looked at where it goes, if that is another worktree of the session's
//! repository, or the repository the session's own is kept inside of: an
//! agent given a worktree of its own often works that way. Other
//! repositories are left alone.
//!
//! A session's agents may run commands side by side, in several worktrees:
//! each repository is looked at on its own, and commands that overlap in one
//! are answered for together (see `shell`).
//!
//! Deliberate limits:
//! - A command that moves HEAD to commits it did not make itself (`git pull`,
//!   `git checkout main`, a rebase) is not counted: what it brought in is
//!   other people's work.
//! - What git itself restores with HEAD staying put (`git stash pop`,
//!   `git checkout <branch> -- <file>`) counts as the command's.
//! - A command that carries on in the background is counted up to when the
//!   call returned.
//! - Files git ignores are not looked at. New files over 1 MB are left out.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::git::Stop;
mod recovery;

/// The shell tool as Claude Code and as Cursor name it.
const SHELL_TOOLS: &[&str] = &["Bash", "Shell"];

/// Codex's file tool, as its hooks name it.
const PATCH_TOOL: &str = "apply_patch";

/// Not a tool: a whole turn of an agent that runs no hooks (see `turn`). Its
/// start and end are looked at as a shell command's are.
pub const TURN_TOOL: &str = "Turn";

/// How long one look at the working tree may take. A hook must not stall
/// the session. A look that runs out of time is tried once more; a
/// repository that misses both is left alone.
const BUDGET: Duration = Duration::from_secs(5);

/// A comparison longer than this is not stored.
const MAX_PATCH_BYTES: usize = 8 * 1024 * 1024;

/// New files larger than this are left out, and so are new files past this many at once.
const MAX_NEW_FILE_BYTES: u64 = 1024 * 1024;
const MAX_NEW_FILES: usize = 2000;

const LOCK_WAIT: Duration = Duration::from_secs(3);

/// How long the look at a turn's or a session's end may take, over all its
/// repositories. Less than `LOCK_WAIT`: it is taken with the session's lock
/// held, and a hook that waits for that must not give up meanwhile.
const CHECKPOINT_BUDGET: Duration = Duration::from_secs(2);

/// Tools that only read: the file they name is not being changed.
pub(crate) const READ_ONLY: &[&str] = &["Read", "Grep", "Glob", "LS"];

/// A file tool seen to start and never to end is taken to be at work this long.
const EDIT_LASTS_MS: u64 = 60_000;

/// On a person's machine, a command over within this long is taken to be the
/// only thing that changed a file meanwhile.
const QUICK_MS: u64 = 2_000;

/// A line of at least this many characters tells whose it is by being in a
/// command's text as one of its lines; one of twice as many, by being
/// anywhere in it. Shorter ones are in too many files to tell.
const TELLING: usize = 16;

/// Another session's shell command seen to start and never to end is taken
/// to be running this long.
const COMMAND_LASTS_MS: u64 = 60 * 60_000;

/// What was kept for a session not heard of for this long is removed: it
/// ended without saying so.
const KEPT_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// What is remembered between the events of one session.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct State {
    /// Each repository the session's shell commands were at work in, by
    /// its root: a session's agents may work in several worktrees side by
    /// side, and a command in one is no reason to lose the look at another.
    roots: BTreeMap<String, Look>,
    /// Repositories a look could not be finished for, twice: there it is not tried again.
    too_slow: Vec<String>,
    /// Files the agent's file tools are changing or changed lately.
    edited: Vec<Edited>,
    /// How many looks were taken: their order, which the clock, read before
    /// waiting for the lock, may not give.
    looks: u64,
}

/// What is known of one repository's working tree, and the shell commands at work in it.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Look {
    /// When it was last looked at, in milliseconds.
    seen_at: u64,
    /// The looks taken there since the earliest command at work began, in
    /// the order they were taken. Each start and end is one: between two
    /// of them the same commands were at work.
    marks: Vec<Mark>,
    /// Shell commands that have begun there and not been heard to end, each
    /// with the working tree as it was when it began.
    open: Vec<Open>,
}

/// A working tree as seen at one moment.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
struct Seen {
    /// As a git tree.
    tree: String,
    /// The commit that was checked out then.
    head: Option<String>,
    /// When, in milliseconds.
    at: u64,
    /// Its place among the session's looks.
    seq: u64,
}

/// One look, and whether what changed from it to the next has been
/// answered for whole by a command's end.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
struct Mark {
    seen: Seen,
    told: bool,
    /// A command answered for it by its text: the others answer by theirs.
    spoken: bool,
    /// An inconclusive live checkpoint can be compared to the next
    /// checkpoint for this command, without skipping over other commands.
    retry_for: Option<u64>,
}

/// A shell command seen to begin.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Open {
    /// What its start and end both name it by: the tool call's id, or its text.
    id: String,
    /// Where it began, by the name it was given.
    root: String,
    /// Its text, where what is counted goes by it.
    command: String,
    seen: Seen,
    /// A later look found edits its text spells out (see `recovery`). Its
    /// own end, if it comes, then answers even when it has nothing to tell.
    recovered: bool,
}

/// What a session's state was before it was kept by repository, as far as
/// another session asks: a session at work while this was upgraded wrote it.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Before {
    root: String,
    seen_at: u64,
    at: u64,
    open: u32,
}

/// A file one of the agent's file tools was seen at work on.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Edited {
    path: String,
    /// When the tool was last heard of, in milliseconds.
    at: u64,
    /// The tool began and has not been seen to end.
    open: bool,
}

/// One event, as far as it matters here.
enum Event<'a> {
    Checkpoint,
    /// A shell command began, or ended, in the repository at `root`. With
    /// `sure`, only what is sure to be the command's is counted, going by
    /// its text in `command`.
    Shell {
        root: &'a Path,
        ended: bool,
        /// What its start and end both name it by.
        id: &'a str,
        command: &'a str,
        sure: bool,
    },
    /// A file tool began, or ended, its work on a file.
    Edit {
        path: PathBuf,
        ended: bool,
    },
}

/// Called with each captured tool event. For a shell command's start it
/// notes the working tree; for its end it answers what to store with the
/// event: `{"changes": [{"path", "status", "lines"}]}`, or
/// `{"changes_skipped": "<why>"}` when a change was seen and not counted.
/// A Codex command a later look recovered edits for (see `recovery`) answers
/// `{"changes": []}` when none of them is left at its end.
/// `lines` are patch lines, `+added` and `-removed`. With `sure`, as on a
/// person's own machine, only what is sure to be the command's is answered.
///
/// Agents run tools side by side, so a file tool may change a file while a
/// shell command runs. That tool reports the change itself: its events are
/// noted here so the file is not counted a second time as the command's.
pub fn observe(data_dir: &Path, record: &Value, at: Where) -> Option<Value> {
    // The clock is read first: waiting for the lock and looking at the tree
    // take time in which a file can change too.
    let began = Instant::now();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let p = &record["payload"];
    let codex = record["source"] == "codex" && matches!(at, Where::Machine { .. });
    if codex
        && matches!(
            record["hook"].as_str(),
            Some("Stop" | "StopFailure" | "SessionEnd")
        )
    {
        let dir = data_dir
            .join("snapshots")
            .join(crate::capture::file_stem(record["session_id"].as_str()));
        if !dir.join("state.json").exists() {
            return None;
        }
        return step(&dir, Event::Checkpoint, now, began, true);
    }
    let ended = match record["hook"].as_str()?.to_lowercase().as_str() {
        "pretooluse" => false,
        "posttooluse" | "posttoolusefailure" | "afterfileedit" => true,
        _ => return None,
    };
    let (cwd, named) = named_in(p);
    let tool = p["tool_name"].as_str().unwrap_or_default();
    // Codex's file tool names its files in the patch it applies, and there
    // may be several: each is noted as a file tool's work.
    if tool == PATCH_TOOL {
        let dir = data_dir
            .join("snapshots")
            .join(crate::capture::file_stem(record["session_id"].as_str()));
        for path in named {
            step(&dir, Event::Edit { path, ended }, now, began, false);
        }
        return None;
    }
    let root;
    let event = if SHELL_TOOLS.contains(&tool) || tool == TURN_TOOL {
        let command = p["tool_input"]["command"].as_str().unwrap_or_default();
        let home = crate::paths::home_dir();
        let own = cwd.and_then(crate::git::repo_root);
        // In a sandbox the home directory may well be the checkout.
        let holds_all = home.as_deref().filter(|_| at != Where::Sandbox);
        let there = cwd
            .and_then(|cwd| goes_to(command, cwd))
            .and_then(|there| root_there(&there, own.as_deref(), holds_all))
            .or(own)
            // Some keep their home directory in git. That is not a
            // repository an agent is at work in: it is everything.
            .filter(|root| {
                at == Where::Sandbox || home.as_ref().is_none_or(|home| real(home) != real(root))
            });
        // An end is answered where its start was seen, wherever it says it is.
        root = match there {
            Some(there) => there,
            None if ended => PathBuf::new(),
            None => return None,
        };
        let sure = match at {
            Where::Sandbox => false,
            Where::Machine { sure } => sure,
        };
        // A start and its end are paired by the call's id: another hook may
        // have rewritten the command in between.
        let id = p["tool_use_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .unwrap_or(command);
        Event::Shell {
            root: &root,
            ended,
            id,
            command,
            sure,
        }
    } else if READ_ONLY.contains(&tool) {
        return None;
    } else {
        Event::Edit {
            path: named.into_iter().next()?,
            ended,
        }
    };
    let stem = crate::capture::file_stem(record["session_id"].as_str());
    step(
        &data_dir.join("snapshots").join(stem),
        event,
        now,
        began,
        codex,
    )
}

fn text(v: &Value) -> Option<&Path> {
    v.as_str().filter(|text| !text.is_empty()).map(Path::new)
}

/// Where a hook event's tool ran (`p` is its payload), as each agent says
/// it, and the files it names: those a Codex patch adds, updates, deletes
/// or moves to, or the one a file tool is given, a relative one taken from
/// where it ran.
pub(crate) fn named_in(p: &Value) -> (Option<&Path>, Vec<PathBuf>) {
    let cwd = [&p["cwd"], &p["workspace_roots"][0]]
        .into_iter()
        .find_map(text);
    let input = &p["tool_input"];
    if p["tool_name"].as_str() == Some(PATCH_TOOL) {
        let named = input["command"]
            .as_str()
            .map_or_else(Vec::new, |patch| patched(patch, cwd));
        return (cwd, named);
    }
    let named = [
        &p["file_path"],
        &input["file_path"],
        &input["notebook_path"],
        &input["path"],
        &input["target_file"],
    ]
    .into_iter()
    .find_map(text)
    .and_then(|named| {
        if named.is_absolute() {
            Some(named.to_path_buf())
        } else {
            cwd.map(|cwd| cwd.join(named))
        }
    });
    (cwd, named.into_iter().collect())
}

/// Where an event was captured, for what of a shell command's changes may be
/// counted there.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Where {
    /// A cloud agent's sandbox: the agent is alone, and all of it is counted.
    Sandbox,
    /// A person's own machine: with `sure`, only what is sure to be the command's.
    Machine { sure: bool },
}

/// A directory as the file system knows it: links followed, `..` taken out.
/// As it is given when it cannot be found.
fn real(dir: &Path) -> PathBuf {
    fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf())
}

/// The directory git keeps a repository's objects in, shared by all of its
/// worktrees: `.git` itself, or for a worktree what its `.git` file leads to.
fn common_dir(root: &Path) -> Option<PathBuf> {
    let git = root.join(".git");
    if git.is_dir() {
        return Some(real(&git));
    }
    let text = fs::read_to_string(&git).ok()?;
    let own = root.join(text.trim().strip_prefix("gitdir:")?.trim());
    // A worktree's own directory is `<common>/worktrees/<name>`.
    let named = own.parent()?;
    let common = named.parent()?;
    (named.file_name()? == "worktrees").then(|| real(common))
}

/// The repository a command went to, given where it said it goes (`there`)
/// and the repository the session is in (`own`). Only the session's own
/// repository is looked at: a directory inside it, under the name the session
/// knows it by, or another worktree of it. So is one `own` is kept inside of
/// (a repository of notes in a folder of the checkout, say): an agent there
/// is in that one's folder too, and goes back to it; but not the home
/// directory (`home`), kept in git by some. A command that goes anywhere
/// else is none of this session's work on its repository.
fn root_there(there: &Path, own: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    let root = crate::git::repo_root(&fs::canonicalize(there).ok()?)?;
    let common = common_dir(&root);
    // A home directory kept in git holds everything: it is no checkout.
    let home = home.map(real);
    let mut mine = own.map(Path::to_path_buf);
    while let Some(repo) = mine {
        if real(&repo) == root {
            return Some(repo);
        }
        if common.is_some() && common_dir(&repo) == common {
            return Some(root);
        }
        // Up from where it really is, which a link may hide.
        // Not one that holds everything: the home directory, or what holds it.
        mine = real(&repo)
            .parent()
            .and_then(crate::git::repo_root)
            .filter(|up| {
                let up = real(up);
                up.parent().is_some() && !home.as_ref().is_some_and(|home| home.starts_with(&up))
            });
    }
    None
}

/// The files a Codex patch names: those it adds, updates, deletes or moves to.
fn patched(patch: &str, cwd: Option<&Path>) -> Vec<PathBuf> {
    const NAMES: [&str; 4] = [
        "*** Add File: ",
        "*** Update File: ",
        "*** Delete File: ",
        "*** Move to: ",
    ];
    patch
        .lines()
        .filter_map(|line| NAMES.iter().find_map(|name| line.strip_prefix(name)))
        .map(|named| Path::new(named.trim()))
        .filter_map(|named| match (named.is_absolute(), cwd) {
            (true, _) => Some(named.to_path_buf()),
            (false, Some(cwd)) => Some(cwd.join(named)),
            (false, None) => None,
        })
        .collect()
}

/// The session of `record` is over: drop what was kept to compare against.
/// One that starts again begins with a fresh look. What sessions that ended
/// without saying so left behind goes too.
pub fn forget(data_dir: &Path, record: &Value) {
    let kept = data_dir.join("snapshots");
    let stem = crate::capture::file_stem(record["session_id"].as_str());
    let _ = fs::remove_dir_all(kept.join(stem));
    for other in fs::read_dir(&kept).into_iter().flatten().flatten() {
        let heard =
            fs::metadata(other.path().join("state.json")).and_then(|state| state.modified());
        if heard.is_ok_and(|at| at.elapsed().is_ok_and(|ago| ago > KEPT_FOR)) {
            let _ = fs::remove_dir_all(other.path());
        }
    }
}

/// Where a command says it goes before anything else: the `<somewhere>` of
/// `cd <somewhere> && …`, from `cwd`. Names it sets plainly first are put
/// in (`W=/tmp/tree; cd $W && …`, as agents often write it). None when it
/// does not begin that way, or names the place in a way only a shell can
/// work out.
fn goes_to(command: &str, cwd: &Path) -> Option<PathBuf> {
    let mut rest = command.trim_start();
    let mut set = HashMap::new();
    while let Some((name, value, after)) = assignment(rest) {
        set.insert(name, value);
        rest = after;
    }
    let rest = rest.strip_prefix("cd ")?.trim_start();
    let (place, then) = word(rest)?;
    let then = then.trim_start_matches([' ', '\t']);
    let goes_on = then.starts_with("&&") || then.starts_with([';', '\n']);
    // In single quotes a shell puts nothing in; outside double quotes it
    // splits what it puts in at spaces.
    let place = match rest.chars().next() {
        Some('\'') => place.to_string(),
        quote => with_names(place, &set, quote == Some('"'))?,
    };
    let plain =
        !place.is_empty() && !place.starts_with('~') && !place.contains(['$', '`', '\\', '*', '?']);
    (goes_on && plain).then(|| cwd.join(place))
}

/// The first word of `text`, unquoted, and what follows it. A word in
/// quotes is taken as it stands; None for one whose quote does not end.
fn word(text: &str) -> Option<(&str, &str)> {
    Some(match text.chars().next()? {
        quote @ ('"' | '\'') => {
            let end = text[1..].find(quote)? + 1;
            (&text[1..end], &text[end + 1..])
        }
        _ => text.split_at(text.find([' ', '\t', '\n', ';', '&']).unwrap_or(text.len())),
    })
}

/// `NAME=value` at the start of `text`, followed by `;`, `&&` or a new
/// line: the name, the value and what comes after. Only a value a shell
/// takes as it is: nothing in it to expand.
fn assignment(text: &str) -> Option<(&str, &str, &str)> {
    let (name, rest) = text.split_once('=')?;
    let named = name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !named {
        return None;
    }
    let (value, then) = word(rest).unwrap_or(("", rest));
    if value.contains(['$', '`', '\\', '*', '?', '~', '"', '\'']) {
        return None;
    }
    let then = then.trim_start_matches([' ', '\t']);
    let after = ["&&", ";", "\n"]
        .iter()
        .find_map(|sep| then.strip_prefix(sep))?;
    Some((name, value, after.trim_start()))
}

/// `place` with each `$NAME` and `${NAME}` of `set` put in. None when it
/// names one that is not there, or, outside quotes, one a shell would split
/// into several words.
fn with_names(place: &str, set: &HashMap<&str, &str>, quoted: bool) -> Option<String> {
    let mut out = String::new();
    let mut rest = place;
    while let Some(at) = rest.find('$') {
        out.push_str(&rest[..at]);
        let after = &rest[at + 1..];
        let (name, tail) = match after.strip_prefix('{') {
            Some(braced) => {
                let end = braced.find('}')?;
                (&braced[..end], &braced[end + 1..])
            }
            None => {
                let end = after
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .unwrap_or(after.len());
                (&after[..end], &after[end..])
            }
        };
        let value = set.get(name)?;
        if !quoted && value.contains(char::is_whitespace) {
            return None;
        }
        out.push_str(value);
        rest = tail;
    }
    out.push_str(rest);
    Some(out)
}

/// Whether another session was seen at work in the repository at `root`
/// since `since`: a shell command of its own, or a file tool on a file there.
/// `dir` is where this session's own state is kept, next to the others'.
fn others_at_work(dir: &Path, root: &Path, since: u64, now: u64) -> bool {
    let Some(all) = dir.parent() else {
        return false;
    };
    // Two sessions may know one repository by two names, through a link say.
    let root = &real(root);
    fs::read_dir(all)
        .into_iter()
        .flatten()
        .flatten()
        .any(|other| {
            if other.path() == dir {
                return false;
            }
            let Some(text) = fs::read_to_string(other.path().join("state.json")).ok() else {
                return false;
            };
            let Ok(state) = serde_json::from_str::<State>(&text) else {
                return false;
            };
            let command = state.roots.iter().any(|(there, look)| {
                // Kept by the name the file system knows it by already.
                (look.seen_at >= since || look.running(now)) && Path::new(there) == root
            });
            // One written before each repository was kept on its own has none.
            let command = command
                || (state.roots.is_empty()
                    && serde_json::from_str::<Before>(&text).is_ok_and(|before| {
                        let lately = now.saturating_sub(before.at) < COMMAND_LASTS_MS;
                        !before.root.is_empty()
                            && (before.seen_at >= since || (before.open > 0 && lately))
                            && real(Path::new(&before.root)) == *root
                    }));
            let edit = state.edited.iter().any(|edited| {
                Path::new(&edited.path).starts_with(root)
                    && (edited.at >= since
                        || (edited.open && now.saturating_sub(edited.at) < EDIT_LASTS_MS))
            });
            command || edit
        })
}

/// Of the files a command may have changed, what its own text shows it
/// changed: the added lines the text spells out. A file all of whose added
/// lines it spells out is the command's as it is, with what was removed. A
/// file where it spells out fewer than half is left out: there the few are
/// more likely someone else's lines that happen to read the same.
///
/// A line is spelled out when it is a whole line of the command (a heredoc's,
/// or a script's given inline), or is long and stands somewhere in it. A
/// short line says nothing either way, and goes with the rest of its file:
/// `else:` or `}` is in any script, and in whatever a person saved meanwhile.
fn spelled_out(files: Vec<Value>, command: &str) -> Vec<Value> {
    let compact = recovery::compact(command);
    let whole: HashSet<&str> = command.lines().map(str::trim).collect();
    let says = |line: &str| {
        let text = line[1..].trim();
        let length = text.chars().count();
        (length >= TELLING && text.chars().any(char::is_alphanumeric))
            .then(|| whole.contains(text) || (length >= 2 * TELLING && command.contains(text)))
    };
    files
        .into_iter()
        .filter_map(|mut file| {
            let lines: Vec<&str> = file["lines"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .collect();
            let added = || lines.iter().filter(|line| line.starts_with('+'));
            let told: Vec<bool> = added().filter_map(|line| says(line)).collect();
            let spelled = told.iter().filter(|told| **told).count();
            if spelled == 0 || spelled * 2 < told.len() {
                return recovery::formatted(&file, command, &compact);
            }
            if told.contains(&false) {
                let sure: Vec<&str> = added()
                    .filter(|line| says(line) == Some(true))
                    .copied()
                    .collect();
                file["lines"] = json!(sure);
            }
            Some(file)
        })
        .collect()
}

/// A path as the file system knows it, as far as it exists yet, so that two
/// ways of naming one file (through a link, say) compare equal.
fn place(path: &Path) -> PathBuf {
    for known in path.ancestors().skip(1) {
        if let (Ok(real), Ok(rest)) = (fs::canonicalize(known), path.strip_prefix(known)) {
            return real.join(rest);
        }
    }
    path.to_path_buf()
}

/// One event at `now` (in milliseconds), which was `began`, with `dir` to
/// keep what is remembered.
fn step(dir: &Path, event: Event, now: u64, began: Instant, codex: bool) -> Option<Value> {
    crate::paths::create_private_dir(dir).ok()?;
    // Hooks run in parallel: one at a time looks at the tree.
    let lock = File::create(dir.join("lock")).ok()?;
    let deadline = Instant::now() + LOCK_WAIT;
    while lock.try_lock().is_err() {
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(2));
    }

    let state_path = dir.join("state.json");
    let mut state: State = fs::read_to_string(&state_path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    let said = match event {
        Event::Checkpoint => recovery::checkpoint(dir, &mut state, now),
        Event::Edit { path, ended } => {
            let path = place(&path).to_string_lossy().into_owned();
            state.edited.retain(|edited| edited.path != path);
            state.edited.push(Edited {
                path,
                at: now,
                open: !ended,
            });
            None
        }
        Event::Shell {
            root,
            ended,
            id,
            command,
            sure,
        } => {
            let cmd = ShellCommand {
                id,
                text: command,
                sure,
                codex,
            };
            shell(dir, &mut state, root, ended, cmd, now, began)
        }
    };
    // File tools heard of long ago no longer matter, but to a command at
    // work since before.
    let began_first = state
        .roots
        .values()
        .flat_map(|look| &look.open)
        .filter(|open| open.running(now))
        .map(|open| open.seen.at)
        .min();
    state.edited.retain(|edited| {
        now.saturating_sub(edited.at) < 10 * EDIT_LASTS_MS
            || began_first.is_some_and(|first| edited.at >= first)
    });
    // Whole or not at all: other sessions read it without the lock.
    if let Ok(text) = serde_json::to_string(&state) {
        let written = dir.join("state.json.new");
        if fs::write(&written, text).is_ok() {
            let _ = fs::rename(&written, &state_path);
        }
    }
    said
}

/// The most commands kept as begun in one repository and not heard to end:
/// one whose end was missed must not stay for good.
const MOST_OPEN: usize = 32;

/// The most looks kept in one repository. Past it the earliest go, and
/// what changed before those that stay is not told.
const MOST_MARKS: usize = 256;

impl Look {
    /// Whether a shell command is at work there.
    fn running(&self, now: u64) -> bool {
        self.open.iter().any(|open| open.running(now))
    }

    /// Keep no more looks than `MOST_MARKS`.
    fn trim(&mut self) {
        if self.marks.len() > MOST_MARKS {
            self.marks.drain(..self.marks.len() - MOST_MARKS);
        }
    }
}

impl Open {
    /// Whether it is taken to be at work still: heard to begin, not to end,
    /// and not so long ago that it surely has.
    fn running(&self, now: u64) -> bool {
        now.saturating_sub(self.seen.at) < COMMAND_LASTS_MS
    }
}

/// A shell command as `shell` is told of it.
struct ShellCommand<'a> {
    /// What its start and end both name it by.
    id: &'a str,
    text: &'a str,
    codex: bool,
    /// Only what is sure to be its, going by its text.
    sure: bool,
}

/// A shell command's start or end: look at the working tree, and at its end
/// answer what changed while it ran.
///
/// The session's agents may run commands side by side, in one repository
/// or in several. Each repository is looked at on its own, at each start
/// and end there, so between two looks the same commands were at work. A
/// command's end answers for what changed between the looks since its
/// start, but where an end before it answered for that whole: what changed
/// while commands ran side by side is told once. Where only what a
/// command's text spells out is counted, each answers by its own text, and
/// the next to end may still tell what it did not, by its own text too. A
/// command whose end is never heard of answers for nothing, and holds up
/// none of the others.
fn shell(
    dir: &Path,
    state: &mut State,
    root: &Path,
    ended: bool,
    command: ShellCommand,
    now: u64,
    began: Instant,
) -> Option<Value> {
    // By the name the file system knows it by: two agents may name one
    // worktree two ways, through a link.
    let mut key = real(root).to_string_lossy().into_owned();
    let mut root = root.to_path_buf();
    // Only what changed while a shell command ran is the command's: without
    // its start having been seen, the last look may be from before an edit a
    // file tool made. Of two starts under one name, the later is its. Its
    // end may say it goes elsewhere (a hook rewrote the command, or the end
    // does not say): it is answered where it began, by the name it had then.
    let mine = match ended {
        true => {
            let begun = |look: &Look| look.open.iter().rposition(|open| open.id == command.id);
            if state.roots.get(&key).and_then(begun).is_none() {
                let (there, _) = state.roots.iter().find(|(_, look)| begun(look).is_some())?;
                key = there.clone();
            }
            let look = state.roots.get_mut(&key)?;
            let at = begun(look)?;
            let mine = look.open.remove(at);
            root = PathBuf::from(&mine.root);
            Some(mine)
        }
        false => None,
    };
    // Kept by the name it was given before it was kept by its real one.
    let spelled = root.to_string_lossy().into_owned();
    if state
        .too_slow
        .iter()
        .any(|slow| *slow == key || *slow == spelled)
    {
        return None;
    }
    let mut git = Git::new(&root, dir);
    // One look that runs out of time is tried again. Git killed at the
    // deadline leaves its index lock, and a busy machine is not a
    // repository to leave alone. Each repository has an index of its own,
    // so coming back to one is not a first look again.
    let read = match git.snapshot() {
        Err(Stop::TimedOut) => {
            git.unlock();
            git.deadline = Instant::now() + BUDGET;
            git.snapshot()
        }
        other => other,
    };
    let (tree, head) = match read {
        Ok(read) => read,
        Err(stop) => {
            if stop == Stop::TimedOut {
                state.too_slow.push(key);
            }
            return ended
                .then(|| json!({ "changes_skipped": "the working tree could not be read" }));
        }
    };
    state.looks += 1;
    let seen = Seen {
        tree,
        head,
        at: now,
        seq: state.looks,
    };
    let look = state.roots.entry(key).or_default();
    look.seen_at = now;
    look.marks.push(Mark {
        seen: seen.clone(),
        ..Mark::default()
    });
    let Some(mine) = mine else {
        // Those not at work any more go first; else the latest, which has
        // seen the least.
        if look.open.len() >= MOST_OPEN {
            let gone = look
                .open
                .iter()
                .position(|open| !open.running(now))
                .unwrap_or(look.open.len() - 1);
            look.open.remove(gone);
        }
        look.open.push(Open {
            id: command.id.to_string(),
            root: spelled,
            command: if command.sure || command.codex {
                command.text.to_string()
            } else {
                String::new()
            },
            seen,
            recovered: false,
        });
        look.trim();
        return if command.codex {
            recovery::next(&git, look, &state.edited)
        } else {
            None
        };
    };
    // Between each two looks since it began: what is not answered for yet.
    // One in which nothing changed adds nothing, and joins those around it.
    let from = look
        .marks
        .iter()
        .position(|mark| mark.seen.seq >= mine.seen.seq)
        .unwrap_or(0);
    let stretches: Vec<usize> = (from..look.marks.len() - 1)
        .filter(|&i| !look.marks[i].told)
        .collect();
    let changed = |i: &usize| look.marks[*i].seen.tree != look.marks[*i + 1].seen.tree;
    let first = stretches
        .iter()
        .find(|i| changed(i))
        .map(|&i| look.marks[i].seen.at);
    // Where others work too, a command that took a while, or ran beside
    // another session, changed for sure only what its text says.
    let by_text = command.sure
        && first.is_some_and(|first| {
            // From when the look before began to the end of this one: a
            // file saved while either was under way is in it.
            let took = now.saturating_sub(first) + began.elapsed().as_millis() as u64;
            took > QUICK_MS || others_at_work(dir, &root, first, now)
        });
    // Its text as it began and as it ended: another hook may have changed it.
    let text = format!("{}\n{}", mine.command, command.text);
    // Stretches one after another, told alike, are compared as one: from
    // the look before the first to the look after the last.
    let mut runs: Vec<(Vec<usize>, bool)> = Vec::new();
    let mut moved = false;
    for &i in &stretches {
        let foreign = {
            let (from, to) = (&look.marks[i].seen, &look.marks[i + 1].seen);
            // A commit checked out meanwhile that none of the commands at
            // work made, made before the last of them began, is nobody's to tell.
            let since = look
                .open
                .iter()
                .chain([&mine])
                .filter(|open| open.seen.seq <= from.seq && open.running(now))
                .map(|open| open.seen.at)
                .max()
                .unwrap_or(mine.seen.at)
                / 1000;
            // Where the files stayed as they were, there is nothing to tell.
            from.tree != to.tree
                && from.head != to.head
                && !match git.made_since(from.head.as_deref(), to.head.as_deref(), since) {
                    Ok(made) => made,
                    // Unknown: told by no one now, and left for another to tell.
                    Err(_) => return Some(json!({ "changes_skipped": "could not be compared" })),
                }
        };
        if foreign {
            look.marks[i].told = true;
            moved = true;
            continue;
        }
        // One another answered by its text is answered by text again.
        // A checkpoint is provisional. Its own command's real end can still
        // take the whole stretch, including changes with no textual match.
        let own_checkpoint = mine.recovered
            && (look.marks[i].seen.seq == mine.seen.seq
                || look.marks[i].retry_for == Some(mine.seen.seq));
        let by = by_text || (look.marks[i].spoken && !own_checkpoint);
        match runs.last_mut() {
            Some((run, alike)) if *alike == by && run.last() == Some(&(i - 1)) => run.push(i),
            _ => runs.push((vec![i], by)),
        }
    }
    let mut files: Vec<Value> = Vec::new();
    for (run, by) in &runs {
        let from = &look.marks[run[0]].seen;
        let to = &look.marks[run[run.len() - 1] + 1].seen;
        if from.tree == to.tree {
            continue;
        }
        let mut part = match git.diff(&from.tree, &to.tree) {
            Ok(part) => part,
            // Part of an answer would read as all of it.
            Err(Stop::TooLarge) => return Some(json!({ "changes_skipped": "too large" })),
            Err(_) => return Some(json!({ "changes_skipped": "could not be compared" })),
        };
        // A file tool at work since the look it is compared from reports
        // what it changed itself.
        part.retain(|file| {
            let path = place(Path::new(file["path"].as_str().unwrap_or("")));
            !state.edited.iter().any(|edited| {
                Path::new(&edited.path) == path
                    && (edited.at >= from.at
                        || (edited.open && now.saturating_sub(edited.at) < EDIT_LASTS_MS))
            })
        });
        if *by {
            part = spelled_out(part, &text);
        }
        files = joined(files, part);
    }
    for (run, by) in runs {
        for i in run {
            if by {
                look.marks[i].spoken = true;
            } else {
                look.marks[i].told = true;
            }
        }
    }
    // Only what a command at work still may answer for is kept.
    match look.open.iter().map(|open| open.seen.seq).min() {
        Some(earliest) => look.marks.retain(|mark| mark.seen.seq >= earliest),
        None => look.marks.clear(),
    }
    look.trim();
    if files.is_empty() && moved {
        return Some(json!({ "changes_skipped": "the commit checked out changed" }));
    }
    // What was recovered for it is not there any more (a file made and
    // removed again): said plainly, or the recovered lines would stand.
    if files.is_empty() && !mine.recovered {
        return None;
    }
    Some(json!({ "changes": files }))
}

/// The files of two comparisons one after the other as one answer: a file
/// of both has the lines of both, but a line one added and the other
/// removed again is in neither; and is new if it was not there before the
/// first and is there after the second. One made and removed again is none.
fn joined(mut files: Vec<Value>, later: Vec<Value>) -> Vec<Value> {
    if files.is_empty() {
        return later;
    }
    let at: HashMap<String, usize> = files
        .iter()
        .enumerate()
        .map(|(i, file)| (file["path"].as_str().unwrap_or("").to_string(), i))
        .collect();
    let mut gone = Vec::new();
    for file in later {
        let Some(&i) = at.get(file["path"].as_str().unwrap_or("")) else {
            files.push(file);
            continue;
        };
        let had = &mut files[i];
        let status = match (had["status"].as_str(), file["status"].as_str()) {
            (Some("A"), Some("D")) => {
                gone.push(i);
                continue;
            }
            (_, Some("D")) => "D",
            (Some("A"), _) => "A",
            _ => "M",
        };
        had["status"] = json!(status);
        let mut lines: Vec<Value> = had["lines"].as_array().cloned().unwrap_or_default();
        // A file without lines (one git sees as binary) changed all the same.
        let told_lines = !lines.is_empty();
        for line in file["lines"].as_array().into_iter().flatten() {
            let text = line.as_str().unwrap_or_default();
            let undone = match text.split_at_checked(1) {
                Some(("-", rest)) => Some(format!("+{rest}")),
                Some(("+", rest)) => Some(format!("-{rest}")),
                _ => None,
            };
            match undone
                .and_then(|undone| lines.iter().position(|had| had.as_str() == Some(&undone)))
            {
                Some(at) => {
                    lines.remove(at);
                }
                None => lines.push(line.clone()),
            }
        }
        // Changed and changed back: nothing to tell.
        if status == "M" && told_lines && lines.is_empty() {
            gone.push(i);
        }
        had["lines"] = json!(lines);
    }
    files
        .into_iter()
        .enumerate()
        .filter(|(i, _)| !gone.contains(i))
        .map(|(_, file)| file)
        .collect()
}

/// Git, run in a repository with an index and an object directory of our own.
struct Git<'a> {
    root: &'a Path,
    /// Where the index and the objects are kept.
    dir: &'a Path,
    /// When to stop waiting for git.
    deadline: Instant,
    /// The repository's object directory, as a look found it.
    objects: std::cell::OnceCell<String>,
}

impl<'a> Git<'a> {
    fn new(root: &'a Path, dir: &'a Path) -> Self {
        Git {
            root,
            dir,
            deadline: Instant::now() + BUDGET,
            objects: std::cell::OnceCell::new(),
        }
    }

    /// Run git and return what it printed, as far as it fits, and whether it
    /// all fit. `private` reads and writes our index and objects instead of
    /// the repository's.
    fn run(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        private: Option<&Path>,
    ) -> Result<(Vec<u8>, bool), Stop> {
        let mut command = crate::git::command(self.root);
        command.args(args);
        if let Some(objects) = private {
            command
                .env("GIT_INDEX_FILE", self.index())
                .env("GIT_OBJECT_DIRECTORY", self.dir.join("objects"))
                .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", objects);
        }
        crate::git::bounded(command, input, MAX_PATCH_BYTES, self.deadline)
    }

    /// Our index for this repository. A session that works in two (a
    /// worktree beside the checkout it began in) has one for each.
    fn index(&self) -> PathBuf {
        // FNV-1a over the root: a name that stays the same from run to run.
        let name = self
            .root
            .as_os_str()
            .as_encoded_bytes()
            .iter()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
            });
        self.dir.join(format!("index-{name:016x}"))
    }

    /// Git killed at the deadline leaves the lock on our index, and every
    /// look after it would fail. Ours alone: one hook at a time looks.
    fn unlock(&self) {
        let mut lock = self.index().into_os_string();
        lock.push(".lock");
        let _ = fs::remove_file(lock);
    }

    fn text(&self, args: &[&str], private: Option<&Path>) -> Result<String, Stop> {
        let (out, _) = self.run(args, None, private)?;
        Ok(String::from_utf8_lossy(&out).trim().to_string())
    }

    /// The working tree as it is now, as a git tree, and the commit checked
    /// out. Files git ignores are left out; files not yet added are in.
    fn snapshot(&self) -> Result<(String, Option<String>), Stop> {
        let paths = self.text(
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "index",
                "--git-path",
                "objects",
            ],
            None,
        )?;
        let (index, objects) = paths.split_once('\n').ok_or(Stop::Failed)?;
        let _ = self.objects.set(objects.trim().to_string());
        let objects = Path::new(objects.trim());
        fs::create_dir_all(self.dir.join("objects")).map_err(|_| Stop::Failed)?;
        // Our index starts as a copy of the repository's, so git knows which
        // files it has already read. From then on it is the last tree seen.
        let ours = self.index();
        if !ours.exists() && Path::new(index).is_file() {
            fs::copy(index, &ours).map_err(|_| Stop::Failed)?;
        }
        let private = Some(objects);
        self.run(&["add", "--update", "--ignore-errors"], None, private)?;
        let (others, _) = self.run(
            &["ls-files", "--others", "--exclude-standard", "-z"],
            None,
            private,
        )?;
        let mut new: Vec<u8> = Vec::new();
        others
            .split(|byte| *byte == 0)
            .filter_map(|name| std::str::from_utf8(name).ok())
            // A name ending in a slash is another repository inside this one.
            .filter(|name| !name.is_empty() && !name.ends_with('/'))
            .filter(|name| {
                fs::symlink_metadata(self.root.join(name))
                    .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_NEW_FILE_BYTES)
            })
            .take(MAX_NEW_FILES)
            .for_each(|name| {
                new.extend_from_slice(name.as_bytes());
                new.push(0);
            });
        if !new.is_empty() {
            self.run(
                &["update-index", "--add", "-z", "--stdin"],
                Some(&new),
                private,
            )?;
        }
        let tree = self.text(&["write-tree"], private)?;
        let head = self.text(&["rev-parse", "--verify", "--quiet", "HEAD"], None);
        Ok((tree, head.ok().filter(|head| !head.is_empty())))
    }

    /// Whether the commits that took HEAD from `from` to `to` were all made
    /// at or after `since` (in seconds): the command committed its own work.
    /// Anything else moved HEAD to work that was already there.
    /// Out of time, it cannot say.
    fn made_since(&self, from: Option<&str>, to: Option<&str>, since: u64) -> Result<bool, Stop> {
        let Some(to) = to else { return Ok(false) };
        if let Some(from) = from {
            match self.run(&["merge-base", "--is-ancestor", from, to], None, None) {
                Err(Stop::TimedOut) => return Err(Stop::TimedOut),
                Err(_) => return Ok(false),
                Ok(_) => {}
            }
        }
        let range = from.map_or(to.to_string(), |from| format!("{from}..{to}"));
        let listed = match self.text(
            &["rev-list", "--max-count=500", "--format=%ct", &range],
            None,
        ) {
            Err(Stop::TimedOut) => return Err(Stop::TimedOut),
            Err(_) => return Ok(false),
            Ok(listed) => listed,
        };
        let times: Vec<u64> = listed.lines().filter_map(|l| l.parse().ok()).collect();
        // A clock read a moment apart on each side may differ by a second.
        Ok(times.len() < 500 && times.iter().all(|at| at + 2 >= since))
    }

    fn locate_objects(&self) -> Result<(), Stop> {
        let path = self.text(
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "objects",
            ],
            None,
        )?;
        let _ = self.objects.set(path);
        Ok(())
    }

    /// What differs between two trees: one entry per file, with its patch lines.
    fn diff(&self, from: &str, to: &str) -> Result<Vec<Value>, Stop> {
        // Where the look before it found the objects.
        let private = Some(self.objects.get().map(Path::new).ok_or(Stop::Failed)?);
        let compare = ["diff-tree", "-r", "-M", "--no-ext-diff", "--no-textconv"];
        let (names, fits) = self.run(
            &[&compare[..], &["-z", "--name-status", from, to]].concat(),
            None,
            private,
        )?;
        if !fits {
            return Err(Stop::TooLarge);
        }
        let (patch, fits) = self.run(
            &[&compare[..], &["-p", "-U0", "--no-color", from, to]].concat(),
            None,
            private,
        )?;
        if !fits {
            return Err(Stop::TooLarge);
        }
        let mut lines = patch_lines(&String::from_utf8_lossy(&patch)).into_iter();
        let files = name_status(&names);
        // Both list the files in the same order. Should they ever not agree,
        // the files are still known, without their lines.
        let agree = lines.len() == files.len();
        Ok(files
            .into_iter()
            .map(|(status, path)| {
                let lines = lines.next().filter(|_| agree).unwrap_or_default();
                json!({
                    "path": self.root.join(path).to_string_lossy(),
                    "status": status,
                    "lines": lines,
                })
            })
            .collect())
    }
}

/// The files of `git diff-tree -z --name-status`: a status letter and the
/// path. A renamed file is listed under its new name.
fn name_status(out: &[u8]) -> Vec<(String, String)> {
    let mut fields = out
        .split(|byte| *byte == 0)
        .map(|field| String::from_utf8_lossy(field).into_owned());
    let mut files = Vec::new();
    while let Some(status) = fields.next().filter(|status| !status.is_empty()) {
        let letter = status[..1].to_string();
        // A rename or a copy names two paths: where from, then where to.
        if matches!(letter.as_str(), "R" | "C") {
            fields.next();
        }
        let Some(path) = fields.next() else { break };
        files.push((letter, path));
    }
    files
}

/// The added and removed lines of each file in a patch, as `+line` and
/// `-line`, one list per file in the patch's order.
fn patch_lines(patch: &str) -> Vec<Vec<String>> {
    let mut files: Vec<Vec<String>> = Vec::new();
    let mut in_hunk = false;
    for line in patch.lines() {
        // Inside a hunk every line begins with `+`, `-`, a space or a
        // backslash, so these two can only be the patch's own.
        if line.starts_with("diff --git ") {
            files.push(Vec::new());
            in_hunk = false;
        } else if line.starts_with("@@") {
            in_hunk = true;
        } else if in_hunk && (line.starts_with('+') || line.starts_with('-')) {
            if let Some(file) = files.last_mut() {
                file.push(line.to_string());
            }
        }
    }
    files
}

#[derive(Default)]
pub struct Captured {
    pub changes: HashMap<String, Value>,
    pub fallback_starts: Vec<Value>,
    pub(crate) completed_at: HashMap<String, chrono::DateTime<chrono::FixedOffset>>,
    pub missing: HashSet<String>,
    pub coverage: Option<crate::session::ShellCapture>,
}

/// What the captures at `paths` say shell commands changed, by the id of the
/// command's call: `changes`, or `changes_skipped`. For an agent whose
/// sessions are built from its own files, which know the commands and not
/// what they changed. A capture that cannot be read says nothing.
pub fn seen_in<'a>(paths: impl Iterator<Item = &'a PathBuf>) -> Captured {
    let mut seen = HashMap::new();
    let mut coverage = crate::session::ShellCapture::default();
    let mut fallback_starts = Vec::new();
    let mut completed_at = HashMap::new();
    let mut missing = HashSet::new();
    for path in paths {
        let mut starts = BTreeMap::new();
        let mut ends = HashSet::new();
        let mut recovered = HashMap::new();
        let mut edits = recovery::FileEdits::default();
        let _ = crate::jsonl::for_each(path, |record| {
            edits.observe(&record);
            let p = &record["payload"];
            if let Some(id) = p["tool_use_id"]
                .as_str()
                .filter(|id| !id.is_empty() && p["tool_name"] == "Bash")
            {
                match record["hook"].as_str() {
                    Some("PreToolUse") => {
                        let start = json!({
                            "received_at":record["received_at"],
                            "hook":"PreToolUse",
                            "payload":p
                        });
                        starts.insert(id.to_owned(), start);
                    }
                    Some("PostToolUse" | "PostToolUseFailure") => {
                        ends.insert(id.to_owned());
                        // A cached diff can survive an end with no changes of its own.
                        if let Some(at) = event_time(&record) {
                            completed_at.insert(id.to_owned(), at);
                        }
                    }
                    _ => {}
                }
            }
            if let Some(by_id) = record["recovered"].as_object() {
                recovered.extend(by_id.clone());
            }
            let said: serde_json::Map<String, Value> = ["changes", "changes_skipped"]
                .into_iter()
                .filter(|key| !record[*key].is_null())
                .map(|key| (key.to_string(), record[key].clone()))
                .collect();
            if let (Some(id), false) = (record["payload"]["tool_use_id"].as_str(), said.is_empty())
            {
                seen.insert(id.to_string(), Value::Object(said));
            }
        });
        coverage.starts += starts.len() as u64;
        coverage.missing_ends += starts.keys().filter(|id| !ends.contains(*id)).count() as u64;
        // A late completion after snapshot cleanup may have no diff.
        // Prefer a real diff or an explicit skip, never lose a checkpoint
        // just because an empty end arrived. An end that looked and found
        // nothing left of what was recovered says so (`changes`, empty).
        if !starts.is_empty() {
            recovery::retained(path, &starts, &ends, &mut recovered, edits);
        }
        for (id, start) in starts {
            if let Some(mut evidence) = recovered
                .remove(&id)
                .filter(|e| !seen.contains_key(&id) && e["changes"].is_array())
            {
                evidence["recovered_edit"] = json!(true);
                if !ends.contains(&id) {
                    missing.insert(id.clone());
                }
                seen.insert(id.clone(), evidence);
            }
            // Keep the original start even when a real diff arrived. The
            // rollout can still be missing the entire call or its end.
            if seen
                .get(&id)
                .is_some_and(|s| s["changes"].as_array().is_some_and(|a| !a.is_empty()))
            {
                fallback_starts.push(start);
            }
        }
    }
    fallback_starts.sort_by(|a, b| {
        a["received_at"]
            .as_str()
            .cmp(&b["received_at"].as_str())
            .then_with(|| {
                a["payload"]["tool_use_id"]
                    .as_str()
                    .cmp(&b["payload"]["tool_use_id"].as_str())
            })
    });
    Captured {
        fallback_starts,
        completed_at,
        missing,
        changes: seen,
        coverage: (coverage.starts > 0).then_some(coverage),
    }
}

fn event_time(event: &Value) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(event["received_at"].as_str()?).ok()
}

impl Captured {
    /// Replay lines in completion order. Leave tool identity, status and
    /// start time as reported by the rollout.
    pub fn order_for_rewrite(&self, events: &mut [Value]) {
        let completion = |event: &Value| {
            if event["hook"] != "PreToolUse" || event["recovered_edit"] != true {
                return None;
            }
            self.completed_at
                .get(event["payload"]["tool_use_id"].as_str()?)
                .copied()
        };
        if !self.completed_at.is_empty() && events.iter().any(|e| completion(e).is_some()) {
            events.sort_by_cached_key(|e| completion(e).or_else(|| event_time(e)));
        }
    }
}

/// An uncollected process may have no entry at all in the rollout.
/// Restore only corroborated calls, as starts with no invented outcome.
pub fn restore_starts(events: &mut Vec<Value>, starts: &[Value]) {
    if starts.is_empty() {
        return;
    }
    let ids: HashSet<_> = events
        .iter()
        .filter_map(|e| e["payload"]["tool_use_id"].as_str().map(str::to_owned))
        .collect();
    for start in starts {
        if start["payload"]["tool_use_id"]
            .as_str()
            .is_none_or(|id| ids.contains(id))
        {
            continue;
        }
        let Some(session) = events
            .iter()
            .find_map(|e| e["payload"]["session_id"].as_str())
        else {
            continue;
        };
        // A reverted or forked rollout may deliberately omit old turns.
        let Some(turn) = start["payload"]["turn_id"].as_str() else {
            continue;
        };
        let owner = &start["payload"]["session_id"];
        if !events.iter().any(|e| {
            let p = &e["payload"];
            if owner == session {
                p["agent_id"].is_null() && p["prompt_id"] == turn
            } else {
                p["agent_id"] == *owner
                    && (p["prompt_id"] == turn
                        || p["retained_turns"]
                            .as_array()
                            .is_some_and(|ids| ids.iter().any(|id| id == turn)))
            }
        }) {
            continue;
        }
        let mut start = start.clone();
        let p = &mut start["payload"];
        p["prompt_id"] = json!(turn);
        if p["session_id"] != session {
            p["agent_id"] = p["session_id"].take();
            p["session_id"] = json!(session);
        }
        let at = start["received_at"].as_str();
        let pos = events
            .iter()
            .position(|e| e["received_at"].as_str() > at)
            .unwrap_or(events.len());
        events.insert(pos, start);
    }
}

/// Prefer the transcript's end. An edit backed by a checkpoint can
/// alternatively be attached to a start, without assuming success.
pub fn add_seen(events: &mut [Value], seen: &HashMap<String, Value>) -> HashSet<String> {
    if seen.is_empty() {
        return HashSet::new();
    }
    let ended_ids: HashSet<String> = events
        .iter()
        .filter(|e| {
            matches!(
                e["hook"].as_str(),
                Some("PostToolUse" | "PostToolUseFailure")
            )
        })
        .filter_map(|e| e["payload"]["tool_use_id"].as_str().map(str::to_owned))
        .collect();
    let mut used = HashSet::new();
    for event in events {
        let ended = matches!(
            event["hook"].as_str(),
            Some("PostToolUse" | "PostToolUseFailure")
        );
        let p = &event["payload"];
        let shell = p["tool_name"]
            .as_str()
            .is_some_and(|tool| SHELL_TOOLS.contains(&tool));
        if !shell || !event["changes"].is_null() {
            continue;
        }
        let Some(Value::Object(said)) = p["tool_use_id"].as_str().and_then(|id| seen.get(id))
        else {
            continue;
        };
        let id = p["tool_use_id"].as_str().unwrap_or_default();
        if !ended
            && (event["hook"] != "PreToolUse"
                || ended_ids.contains(id)
                || said
                    .get("changes")
                    .and_then(Value::as_array)
                    .is_none_or(|a| a.is_empty()))
        {
            continue;
        }
        if !used.insert(id.to_string()) {
            continue;
        }
        if !ended {
            event["recovered_edit"] = json!(true);
        }
        for (key, value) in said {
            event[key] = value.clone();
        }
    }
    used
}

/// Whether an event may say what a shell command changed: the command's
/// end, or a start an edit was recovered for (see `recovery`).
pub fn told_by(record: &Value) -> bool {
    matches!(
        record["hook"].as_str(),
        Some("PostToolUse" | "PostToolUseFailure")
    ) || record["recovered_edit"] == true
}

/// The files a shell command's event says it changed: path, whether the file
/// is new, and its patch lines.
pub fn of(record: &Value) -> impl Iterator<Item = (&str, bool, impl Iterator<Item = &str>)> {
    record["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|file| {
            let lines = file["lines"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str);
            Some((file["path"].as_str()?, file["status"] == "A", lines))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// One event at `now`, looked at in no time.
    fn step(dir: &Path, event: Event, now: u64) -> Option<Value> {
        super::step(dir, event, now, Instant::now(), false)
    }

    struct Repo {
        _home: tempfile::TempDir,
        root: PathBuf,
        dir: PathBuf,
        /// The time, in milliseconds: each command begins later than the last.
        now: std::cell::Cell<u64>,
    }

    impl Repo {
        fn new() -> Repo {
            let home = tempfile::tempdir().unwrap();
            let root = home.path().join("repo");
            fs::create_dir_all(&root).unwrap();
            let repo = Repo {
                dir: home.path().join("snapshots/s1"),
                _home: home,
                root,
                now: std::cell::Cell::new(1_700_000_000_000),
            };
            repo.git(&["init", "--quiet", "--initial-branch", "main"]);
            repo.write(".gitignore", "target/\n");
            repo.write(
                "hello.py",
                "def greet(name):\n    return \"hello \" + name\n",
            );
            repo.write("old.txt", "one\ntwo\n");
            repo.commit("first");
            repo
        }

        fn git(&self, args: &[&str]) -> String {
            let out = Command::new("git")
                .arg("-C")
                .arg(&self.root)
                .args([
                    "-c",
                    "user.name=Agent",
                    "-c",
                    "user.email=agent@example.com",
                ])
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}: {out:?}");
            String::from_utf8_lossy(&out.stdout).into_owned()
        }

        /// Commit everything, at the time it is now.
        fn commit(&self, message: &str) {
            self.git(&["add", "--all"]);
            let date = format!("@{} +0000", self.now.get() / 1000);
            let out = Command::new("git")
                .arg("-C")
                .arg(&self.root)
                .args([
                    "-c",
                    "user.name=Agent",
                    "-c",
                    "user.email=agent@example.com",
                ])
                .args(["-c", "commit.gpgsign=false"])
                .args(["commit", "--quiet", "-m", message])
                .env("GIT_COMMITTER_DATE", &date)
                .env("GIT_AUTHOR_DATE", &date)
                .output()
                .unwrap();
            assert!(out.status.success(), "{out:?}");
        }

        fn write(&self, name: &str, content: &str) {
            let path = self.root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        /// A shell command's start, then `during`, then what its end answers.
        fn command(&self, during: impl FnOnce()) -> Option<Value> {
            self.now.set(self.now.get() + 100_000);
            assert_eq!(self.shell(false), None);
            self.now.set(self.now.get() + 1000);
            during();
            self.now.set(self.now.get() + 1000);
            self.shell(true)
        }

        /// A shell command's start or end, now.
        fn shell(&self, ended: bool) -> Option<Value> {
            let root = &self.root;
            let event = Event::Shell {
                root,
                ended,
                id: "",
                command: "",
                sure: false,
            };
            step(&self.dir, event, self.now.get())
        }

        /// A shell command with this text that took `ms`, on a person's own
        /// machine: `during` is what happens to the files while it runs.
        fn sure(&self, command: &str, ms: u64, during: impl FnOnce()) -> Option<Value> {
            let event = |ended| Event::Shell {
                root: &self.root,
                ended,
                id: command,
                command,
                sure: true,
            };
            self.now.set(self.now.get() + 10_000);
            step(&self.dir, event(false), self.now.get());
            during();
            self.now.set(self.now.get() + ms);
            step(&self.dir, event(true), self.now.get())
        }

        /// A file tool's start or end on a file, now. It answers nothing.
        fn edit(&self, name: &str, ended: bool) {
            let path = self.root.join(name);
            let said = step(&self.dir, Event::Edit { path, ended }, self.now.get());
            assert_eq!(said, None);
        }

        /// The changed files as (name, status, lines).
        fn changes(&self, said: Option<Value>) -> Vec<(String, String, Vec<String>)> {
            let said = said.expect("nothing was said");
            let prefix = format!("{}/", self.root.display());
            said["changes"]
                .as_array()
                .unwrap_or_else(|| panic!("{said}"))
                .iter()
                .map(|file| {
                    let lines = file["lines"].as_array().unwrap().iter();
                    (
                        file["path"].as_str().unwrap().replace(&prefix, ""),
                        file["status"].as_str().unwrap().to_string(),
                        lines.map(|l| l.as_str().unwrap().to_string()).collect(),
                    )
                })
                .collect()
        }
    }

    fn file(name: &str, status: &str, lines: &[&str]) -> (String, String, Vec<String>) {
        (
            name.to_string(),
            status.to_string(),
            lines.iter().map(|l| l.to_string()).collect(),
        )
    }

    #[test]
    fn what_a_shell_command_changed_is_told_and_the_repository_is_left_alone() {
        let repo = Repo::new();
        let objects = || repo.git(&["count-objects", "-v"]);
        let (status, before) = (repo.git(&["status", "--porcelain"]), objects());
        let said = repo.command(|| {
            repo.write(
                "hello.py",
                "def greet(name):\n    \"\"\"Greet.\"\"\"\n    return \"hello \" + name\n",
            );
            repo.write("src/new.py", "print(1)\nprint(2)\n");
            repo.write("target/built.o", "not looked at\n");
            fs::remove_file(repo.root.join("old.txt")).unwrap();
        });
        assert_eq!(
            repo.changes(said),
            [
                file("hello.py", "M", &["+    \"\"\"Greet.\"\"\""]),
                file("old.txt", "D", &["-one", "-two"]),
                file("src/new.py", "A", &["+print(1)", "+print(2)"]),
            ]
        );
        // Nothing was staged and no object was written to the repository.
        assert_eq!(repo.git(&["status", "--porcelain"]).lines().count(), 3);
        assert_ne!(repo.git(&["status", "--porcelain"]), status);
        assert_eq!(objects(), before);
        assert!(repo.git(&["diff", "--cached", "--name-only"]).is_empty());

        // A command that changes nothing says nothing.
        assert_eq!(repo.command(|| {}), None);
    }

    #[test]
    fn only_what_changed_while_a_command_ran_is_the_commands() {
        let repo = Repo::new();
        assert_eq!(repo.command(|| {}), None);
        // A file tool's edit, between two commands: it reports itself.
        repo.write("hello.py", "edited by a file tool\n");
        let said = repo.command(|| repo.write("old.txt", "one\ntwo\nthree\n"));
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["+three"])]);

        // An end whose start was not seen: nothing can be said of it.
        repo.write("hello.py", "edited again\n");
        assert_eq!(repo.shell(true), None);
        // The next command is seen whole again.
        let said = repo.command(|| repo.write("old.txt", "one\n"));
        assert_eq!(
            repo.changes(said),
            [file("old.txt", "M", &["-two", "-three"])]
        );
    }

    #[test]
    fn a_file_tools_edit_while_a_command_runs_is_not_the_commands() {
        let repo = Repo::new();
        // Side by side: a file tool writes one file, the command another.
        let said = repo.command(|| {
            repo.edit("hello.py", false);
            repo.write("hello.py", "written by a file tool\n");
            repo.edit("hello.py", true);
            repo.write("old.txt", "one\n");
        });
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["-two"])]);
        // The tool began before the command and is still writing as it ends.
        repo.now.set(repo.now.get() + 5000);
        repo.edit("src/new.py", false);
        repo.now.set(repo.now.get() + 1000);
        assert_eq!(repo.shell(false), None);
        repo.write("src/new.py", "print(1)\n");
        repo.now.set(repo.now.get() + 1000);
        assert_eq!(repo.shell(true), None);
        repo.edit("src/new.py", true);

        // One after the other: the tool has finished, so what the command
        // then does to the same file is the command's.
        let said = repo.command(|| repo.write("hello.py", "written by a file tool\nand sed\n"));
        assert_eq!(repo.changes(said), [file("hello.py", "M", &["+and sed"])]);
    }

    #[test]
    fn a_commit_the_command_made_counts_and_one_it_moved_to_does_not() {
        let repo = Repo::new();
        // Edit and commit in one command.
        let said = repo.command(|| {
            repo.git(&["checkout", "--quiet", "-b", "work"]);
            repo.write("old.txt", "one\ntwo\nmine\n");
            repo.commit("mine");
        });
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["+mine"])]);

        // Back to the branch it came from: those lines are not new work,
        // and nor are another branch's when it is checked out.
        let said = repo.command(|| {
            repo.git(&["checkout", "--quiet", "main"]);
        });
        assert_eq!(
            said,
            Some(json!({ "changes_skipped": "the commit checked out changed" }))
        );
        let said = repo.command(|| {
            repo.git(&["merge", "--quiet", "--ff-only", "work"]);
        });
        assert_eq!(
            said,
            Some(json!({ "changes_skipped": "the commit checked out changed" }))
        );

        // A rename is one file, with the lines that changed in it.
        let said = repo.command(|| {
            repo.git(&["mv", "hello.py", "greeting.py"]);
        });
        assert_eq!(repo.changes(said), [file("greeting.py", "R", &[])]);
    }

    #[test]
    fn reads_the_files_and_lines_of_a_comparison() {
        assert_eq!(
            name_status(b"M\0a b.txt\0R090\0old.rs\0new.rs\0A\0c.txt\0"),
            [
                ("M".to_string(), "a b.txt".to_string()),
                ("R".to_string(), "new.rs".to_string()),
                ("A".to_string(), "c.txt".to_string()),
            ]
        );
        let patch = "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n\
                     -old\n+new\n+++ not a header\n\\ No newline at end of file\n\
                     diff --git a/bin b/bin\nBinary files a/bin and b/bin differ\n";
        assert_eq!(
            patch_lines(patch),
            [vec!["-old", "+new", "+++ not a header"], vec![]]
        );
    }

    #[test]
    fn only_shell_commands_in_a_repository_are_looked_at() {
        let repo = Repo::new();
        let data = repo.dir.parent().unwrap().parent().unwrap();
        let event = |hook: &str, tool: &str, cwd: &Path| {
            json!({ "hook": hook, "session_id": "s1",
                    "payload": { "tool_name": tool, "cwd": cwd } })
        };
        let observe = |data: &Path, record: &Value| super::observe(data, record, Where::Sandbox);
        assert_eq!(
            observe(data, &event("PreToolUse", "Edit", &repo.root)),
            None
        );
        assert_eq!(observe(data, &event("Stop", "Bash", &repo.root)), None);
        assert_eq!(
            observe(data, &event("PreToolUse", "Bash", Path::new("/"))),
            None
        );
        assert!(!repo.dir.exists());

        // A file tool's events are only noted.
        let mut write = event("PreToolUse", "Write", &repo.root);
        write["payload"]["tool_input"] = json!({ "file_path": "hello.py" });
        assert_eq!(observe(data, &write), None);
        let state = fs::read_to_string(repo.dir.join("state.json")).unwrap();
        assert!(
            state.contains("hello.py") && state.contains(r#""open":true"#),
            "{state}"
        );
        assert_eq!(
            fs::read_dir(&repo.dir).unwrap().count(),
            2,
            "a lock and what is noted"
        );

        // Cursor names the events and the tool its own way, and the folder too.
        let cursor = |hook: &str| {
            json!({ "hook": hook, "session_id": "s1",
                    "payload": { "tool_name": "Shell", "cwd": "", "workspace_roots": [repo.root] } })
        };
        assert_eq!(observe(data, &cursor("preToolUse")), None);
        repo.write("old.txt", "one\n");
        let said = observe(data, &cursor("postToolUseFailure"));
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["-two"])]);
    }

    #[test]
    fn codex_collects_an_unpolled_edit_at_the_next_command() {
        let repo = Repo::new();
        let data = repo._home.path();
        let event = |id: &str, cmd: &str| {
            json!({"source":"codex","session_id":"s1",
            "hook":"PreToolUse","payload":{"tool_name":"Bash","tool_use_id":id,"cwd":repo.root,"tool_input":{"command":cmd}}})
        };
        let at = Where::Machine { sure: true };
        let edit = event(
            "edit",
            "cat > example.rs <<'EOF'\nfn answer()->usize{42}\nEOF\ncargo fmt && cargo test",
        );
        assert!(super::observe(data, &edit, at).is_none());
        repo.write("example.rs", "fn answer() -> usize {\n    42\n}\n");
        repo.write("human.txt", "an unrelated human change\n");
        let next = event("check", "git status");
        let said = super::observe(data, &next, at).unwrap();
        let files = said["recovered"]["edit"]["changes"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert!(files[0]["path"].as_str().unwrap().ends_with("example.rs"));
        assert_eq!(
            files[0]["lines"],
            json!(["+fn answer() -> usize {", "+    42", "+}"])
        );
    }

    #[test]
    fn codex_last_edit_survives_stop_and_a_late_result_is_not_counted_twice() {
        for hook in ["Stop", "SessionEnd"] {
            let repo = Repo::new();
            let home = repo._home.path();
            let start = json!({"source":"codex","session_id":"s1","hook":"PreToolUse","received_at":"2026-11-10T00:00:01Z",
              "payload":{"session_id":"s1","turn_id":"turn","tool_use_id":"a","tool_name":"Bash","cwd":repo.root,
              "tool_input":{"command":"cat > new.txt <<'EOF'\nsomething unique to the command\nEOF\nmake test"}}});
            let at = Where::Machine { sure: true };
            super::observe(home, &start, at);
            repo.write("new.txt", "something unique to the command\n");
            let mut stop = json!({"source":"codex","session_id":"s1","hook":hook,"payload":{"session_id":"s1"}});
            let said = super::observe(home, &stop, at).unwrap();
            stop["recovered"] = said["recovered"].clone();
            let path = home.join("raw/codex/s1.jsonl");
            crate::capture::append(&path, format!("{start}\n{stop}\n").as_bytes()).unwrap();
            let captured = seen_in([&path].into_iter());
            let stats = captured.coverage.as_ref().unwrap();
            assert_eq!((stats.starts, stats.missing_ends), (1, 1));
            let import = home.join("rollout.jsonl");
            let prompt = json!({"hook":"UserPromptSubmit","origin":"transcript","received_at":"2026-11-10T00:00:00Z",
                 "payload":{"session_id":"s1","prompt_id":"turn","prompt":"write"}});
            fs::write(&import, format!("{prompt}\n")).unwrap();
            let built = crate::normalize::build_with(&import, home, "codex", &captured)
                .unwrap()
                .unwrap();
            assert_eq!(built.session.counts.lines_added, 1);
            assert_eq!(
                built
                    .session
                    .counts
                    .shell_capture
                    .as_ref()
                    .unwrap()
                    .recovered,
                1
            );
            assert_eq!(built.added_lines[0].hashes().count(), 1);
            assert_eq!(
                built.session.tool_calls[0].status,
                crate::session::ToolStatus::NoResult
            );
            // A reverted turn is absent from the rollout.
            let mut other = prompt.clone();
            other["payload"]["prompt_id"] = json!("other");
            let excluded = home.join("excluded.jsonl");
            fs::write(&excluded, format!("{other}\n")).unwrap();
            let excluded = crate::normalize::build_with(&excluded, home, "codex", &captured)
                .unwrap()
                .unwrap();
            assert!(excluded.session.tool_calls.is_empty());
            assert_eq!(excluded.session.counts.shell_capture.unwrap().recovered, 0);
            let mut end = start.clone();
            end["hook"] = json!("PostToolUse");
            end["changes"] = said["recovered"]["a"]["changes"].clone();
            crate::capture::append(&path, format!("{end}\n").as_bytes()).unwrap();
            let captured = seen_in([&path].into_iter());
            let rebuilt = crate::normalize::build_with(&import, home, "codex", &captured)
                .unwrap()
                .unwrap();
            assert_eq!(rebuilt.added_lines[0].hashes().count(), 1);
            let coverage = rebuilt.session.counts.shell_capture.unwrap();
            assert_eq!((coverage.missing_ends, coverage.recovered), (0, 0));
            let mut events = vec![start, end];
            add_seen(&mut events, &captured.changes);
            let hashes = crate::rewrite::added_lines_by_model(&events, &HashMap::new());
            assert_eq!(hashes[0].hashes().count(), 1);
        }
    }

    #[test]
    fn codex_old_snapshots_recover_only_corroborated_lines_and_survive_a_rebuild() {
        let repo = Repo::new();
        let data = repo._home.path();
        let command = "cat > new.py <<'EOF'\ndef unique_formatting_example():\n    return 42\nEOF";
        let start = json!({"source":"codex","session_id":"s1","hook":"PreToolUse","payload":{
            "tool_name":"Bash","tool_use_id":"old","cwd":repo.root,"tool_input":{"command":command}}});
        let path = data.join("raw/codex/s1.jsonl");
        crate::capture::append(&path, format!("{start}\n").as_bytes()).unwrap();
        super::observe(data, &start, Where::Machine { sure: true });
        repo.write(
            "new.py",
            "def unique_formatting_example():\n    return 42\n",
        );
        let mut next = start.clone();
        next["payload"]["tool_use_id"] = json!("later");
        next["payload"]["tool_input"]["command"] = json!("git status");
        // The old collector saved the trees but no recovery record.
        super::observe(data, &next, Where::Machine { sure: true });
        repo.write("new.py", "later unrelated contents\n");
        fs::write(data.join("config.json"), r#"{"shell_edits":"off"}"#).unwrap();
        assert!(seen_in([&path].into_iter()).changes.is_empty());
        fs::write(data.join("config.json"), "{}").unwrap();
        let old = seen_in([&path].into_iter()).changes;
        assert_eq!(
            old["old"]["changes"][0]["lines"],
            json!(["+def unique_formatting_example():", "+    return 42"])
        );
        forget(data, &start);
        assert_eq!(seen_in([&path].into_iter()).changes, old);
    }

    #[test]
    fn long_commands_can_run_a_formatter_but_do_not_get_other_additions() {
        let repo = Repo::new();
        let cmd = "cat > example.rs <<'EOF'\nfn answer()->usize{42}\nEOF\ncargo fmt && cargo test";
        let said = repo
            .sure(cmd, 30_000, || {
                repo.write(
                    "example.rs",
                    "fn answer() -> usize {\n    42\n}\n// other\n",
                )
            })
            .unwrap();
        assert_eq!(
            said["changes"][0]["lines"],
            json!(["+fn answer() -> usize {", "+    42", "+}"])
        );
    }

    #[test]
    fn where_others_work_a_quick_command_alone_changed_all_that_changed() {
        let repo = Repo::new();
        // Nobody saves a file in half a second: whatever the command is.
        let said = repo.sure("sed -i s/two/2/ old.txt && rm hello.py", 500, || {
            repo.write("old.txt", "one\n2\n");
            fs::remove_file(repo.root.join("hello.py")).unwrap();
        });
        assert_eq!(
            repo.changes(said),
            [
                file(
                    "hello.py",
                    "D",
                    &["-def greet(name):", "-    return \"hello \" + name"]
                ),
                file("old.txt", "M", &["-two", "+2"]),
            ]
        );
    }

    #[test]
    fn where_others_work_a_long_command_changed_what_its_text_spells_out() {
        let repo = Repo::new();
        let command = "cat > new.py <<'EOF'\ndef one_more_time():\n    try:\n        \
                       return 'one more time'\n    else:\n        return result\n\nEOF\n\
                       python3 - <<'EOF'\ns = s.replace('two', 'three is what the script puts here')\n\
                       EOF\nmake test > /dev/null 2>&1";
        let said = repo.sure(command, 90_000, || {
            // A file the command writes out in full, and a line it puts in another.
            repo.write(
                "new.py",
                "def one_more_time():\n    try:\n        return 'one more time'\n\n",
            );
            // In that other file someone saved a line of their own meanwhile.
            repo.write(
                "old.txt",
                "one\nthree is what the script puts here\nmine, typed by hand\n",
            );
            // A file the command says nothing of.
            repo.write("hello.py", "def greet(name):\n    return \"hi \" + name\n");
            // Files someone saved with lines any script has, and with a few
            // characters that are somewhere in this one.
            repo.write("theirs.py", "try:\nelse:\n    return result\n1\nnull\n");
            // And one where a single line of many happens to read the same.
            repo.write(
                "also_theirs.py",
                "def one_more_time():\n    a line of their own\n    and another of their own\n",
            );
        });
        assert_eq!(
            repo.changes(said),
            [
                // All of it is in the command: the file is the command's as it is.
                file(
                    "new.py",
                    "A",
                    &[
                        "+def one_more_time():",
                        "+    try:",
                        "+        return 'one more time'",
                        "+"
                    ]
                ),
                // Only the line that is.
                file("old.txt", "M", &["+three is what the script puts here"]),
            ]
        );
        // Nothing the text spells out: nothing is said, and the next command starts from here.
        let said = repo.sure("make format", 90_000, || repo.write("old.txt", "one\n"));
        assert_eq!(said, None);
        let said = repo.sure("true", 500, || repo.write("old.txt", "one\nfour\n"));
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["+four"])]);
    }

    #[test]
    fn where_others_work_a_command_beside_another_session_is_not_alone() {
        let repo = Repo::new();
        let other = repo.dir.with_file_name("s2");
        let beside = |name: &str| {
            let path = repo.root.join(name);
            step(
                &other,
                Event::Edit { path, ended: true },
                repo.now.get() + 100,
            );
        };
        // Another session's file tool was at work in the repository meanwhile.
        let said = repo.sure(
            "echo 'three, as the command itself says it' >> old.txt",
            500,
            || {
                beside("hello.py");
                repo.write(
                    "old.txt",
                    "one\ntwo\nthree, as the command itself says it\n",
                );
                repo.write("hello.py", "def greet(name):\n    return name\n");
            },
        );
        assert_eq!(
            repo.changes(said),
            [file(
                "old.txt",
                "M",
                &["+three, as the command itself says it"]
            )]
        );
        // What it did before this command began does not matter, nor what it does elsewhere.
        let said = repo.sure("make", 500, || {
            let path = repo.root.with_file_name("elsewhere/a.txt");
            step(
                &other,
                Event::Edit { path, ended: true },
                repo.now.get() + 100,
            );
            repo.write("old.txt", "one\n");
        });
        assert_eq!(
            repo.changes(said),
            [file(
                "old.txt",
                "M",
                &["-two", "-three, as the command itself says it"]
            )]
        );

        // The other session may know the repository by another name.
        #[cfg(unix)]
        {
            let link = repo.root.with_file_name("link");
            std::os::unix::fs::symlink(&repo.root, &link).unwrap();
            let third = repo.dir.with_file_name("s3");
            let said = repo.sure("make", 500, || {
                let event = Event::Shell {
                    root: &link,
                    ended: false,
                    id: "make",
                    command: "make",
                    sure: true,
                };
                step(&third, event, repo.now.get() + 100);
                repo.write("old.txt", "one\nfive\n");
            });
            assert_eq!(said, None);
        }
    }

    #[test]
    fn a_command_that_goes_somewhere_first_is_looked_at_there() {
        let cwd = Path::new("/work/app");
        let to = |command: &str| goes_to(command, cwd);
        assert_eq!(to("cd /tmp/tree && make"), Some("/tmp/tree".into()));
        assert_eq!(
            to("  cd packages/web; ls"),
            Some("/work/app/packages/web".into())
        );
        assert_eq!(
            to("cd \"/tmp/my tree\" && make"),
            Some("/tmp/my tree".into())
        );
        assert_eq!(to("cd '/tmp/tree'\nmake"), Some("/tmp/tree".into()));
        // Not first, not followed by anything, or only a shell knows where.
        for command in [
            "make && cd /tmp/tree",
            "cd /tmp/tree",
            "cd $ROOT/tree && make",
            "cd ~/tree && make",
            "cd /tmp/tree | cat",
            "cdx /tmp && ls",
            "cd",
        ] {
            assert_eq!(to(command), None, "{command}");
        }

        // A worktree of the repository, somewhere else: the command names it.
        let repo = Repo::new();
        let tree = repo.root.with_file_name("tree");
        repo.git(&[
            "worktree",
            "add",
            "--quiet",
            tree.to_str().unwrap(),
            "-b",
            "side",
        ]);
        let data = repo.dir.parent().unwrap().parent().unwrap();
        let command = format!("cd {} && echo two >> a.txt", tree.display());
        let event = |hook: &str| {
            json!({ "hook": hook, "session_id": "s1",
                    "payload": { "tool_name": "Bash", "cwd": repo.root, "tool_input": { "command": command } } })
        };
        let local = Where::Machine { sure: true };
        let tree = &fs::canonicalize(&tree).unwrap();
        assert_eq!(observe(data, &event("PreToolUse"), local), None);
        fs::write(tree.join("a.txt"), "two\n").unwrap();
        let said = observe(data, &event("PostToolUse"), local).expect("nothing was said");
        assert_eq!(said["changes"][0]["path"], json!(tree.join("a.txt")));
        assert_eq!(said["changes"][0]["lines"], json!(["+two"]));

        // Back in the repository it began in, by whatever way round: the
        // files are named as the session knows them.
        fs::create_dir_all(repo.root.join("sub/dir")).unwrap();
        let at = |hook: &str, cwd: &Path, command: &str| {
            let event = json!({ "hook": hook, "session_id": "s1",
                "payload": { "tool_name": "Bash", "cwd": cwd, "tool_input": { "command": command } } });
            observe(data, &event, local)
        };
        for (cwd, command) in [
            (repo.root.join("sub/dir"), "cd ../.. && make"),
            (repo.root.clone(), "cd sub/dir && make"),
            (repo.root.clone(), "cd sub/../sub && make"),
        ] {
            assert_eq!(at("PreToolUse", &cwd, command), None);
            let mut text = fs::read_to_string(repo.root.join("old.txt")).unwrap();
            text.push_str("more\n");
            repo.write("old.txt", &text);
            let said = at("PostToolUse", &cwd, command);
            assert_eq!(
                repo.changes(said),
                [file("old.txt", "M", &["+more"])],
                "{command}"
            );
        }
        // Going from one to the other and back is not a first look each time.
        let indexes = fs::read_dir(&repo.dir).unwrap().flatten();
        let indexes =
            indexes.filter(|file| file.file_name().to_string_lossy().starts_with("index-"));
        assert_eq!(indexes.count(), 2);

        // Another repository altogether is none of this session's work.
        let other = repo.root.with_file_name("other");
        fs::create_dir_all(&other).unwrap();
        let init = Command::new("git")
            .arg("-C")
            .arg(&other)
            .args(["init", "--quiet"])
            .output();
        assert!(init.unwrap().status.success());
        let command = format!("cd {} && make", other.display());
        assert_eq!(at("PreToolUse", &repo.root, &command), None);
        fs::write(other.join("b.txt"), "theirs\n").unwrap();
        repo.write("old.txt", "one\n");
        let said = at("PostToolUse", &repo.root, &command).expect("nothing was said");
        // It is looked at where the session is, as any command is.
        assert!(
            said["changes"][0]["path"]
                .as_str()
                .unwrap()
                .ends_with("repo/old.txt"),
            "{said}"
        );
        assert_eq!(said["changes"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_place_set_by_name_first_is_where_a_command_goes() {
        let cwd = Path::new("/work/app");
        let to = |command: &str| goes_to(command, cwd);
        assert_eq!(to("W=/tmp/tree; cd $W && make"), Some("/tmp/tree".into()));
        assert_eq!(
            to("W=/tmp/tree && cd \"$W/apps/web\" && make"),
            Some("/tmp/tree/apps/web".into())
        );
        assert_eq!(
            to("A=/tmp/a\nB=tree; cd ${A}/$B\nmake"),
            Some("/tmp/a/tree".into())
        );
        assert_eq!(
            to("W='/tmp/my tree'; cd \"$W\" && make"),
            Some("/tmp/my tree".into())
        );
        assert_eq!(
            to("W=packages; cd $W/web && ls"),
            Some("/work/app/packages/web".into())
        );
        // A name not set first, a value only a shell knows, or a name a
        // shell would not put in.
        for command in [
            "cd $W && make",
            "V=/tmp/tree; cd $W && make",
            "W=$HOME/tree; cd $W && make",
            "W=`pwd`/tree; cd $W && make",
            "W=~/tree; cd $W && make",
            "W=/tmp/tree make; cd $W && make",
            "W=/tmp/tree; cd '$W' && make",
            "W='/tmp/my tree'; cd $W; make",
            "W=/tmp/tree; cd $W",
            "W=/tmp/tree; make && cd $W && make",
        ] {
            assert_eq!(to(command), None, "{command}");
        }
    }

    #[test]
    fn commands_side_by_side_in_two_worktrees_are_each_told() {
        let repo = Repo::new();
        let tree = repo.root.with_file_name("tree");
        let name = tree.to_str().unwrap();
        repo.git(&["worktree", "add", "--quiet", name, "-b", "side"]);
        let at = |root: &Path, ended: bool| {
            let event = Event::Shell {
                root,
                ended,
                id: "make",
                command: "make",
                sure: false,
            };
            step(&repo.dir, event, repo.now.get())
        };
        repo.now.set(repo.now.get() + 100_000);
        assert_eq!(at(&repo.root, false), None);
        assert_eq!(at(&tree, false), None);
        repo.write("old.txt", "one\n");
        fs::write(tree.join("old.txt"), "one\ntwo\nthree\n").unwrap();
        // The one in the worktree ends first: the look at the checkout stays.
        repo.now.set(repo.now.get() + 1000);
        let said = at(&tree, true).expect("nothing was said");
        assert_eq!(said["changes"][0]["path"], json!(tree.join("old.txt")));
        assert_eq!(said["changes"][0]["lines"], json!(["+three"]));
        let said = at(&repo.root, true);
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["-two"])]);
    }

    #[test]
    fn commands_side_by_side_in_one_repository_are_told_whole() {
        let repo = Repo::new();
        let first = "cat > a.txt <<'EOF'\nthe line the first command writes\n\
                     a line the first command adds later\nEOF\n\
                     cat > c.txt <<'EOF'\nthe line the first command writes last\nEOF\nmake test";
        let second = "cat > b.txt <<'EOF'\nthe line the second command writes\nEOF\nmake test";
        let at = |command: &str, ended: bool| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id: command,
                command,
                sure: true,
            };
            step(&repo.dir, event, repo.now.get())
        };
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at(first, false), None);
        later(30_000);
        repo.write("a.txt", "the line the first command writes\n");
        // Another agent's command begins while the first is at work.
        assert_eq!(at(second, false), None);
        later(30_000);
        repo.write("b.txt", "the line the second command writes\n");
        repo.write(
            "a.txt",
            "the line the first command writes\na line the first command adds later\n",
        );
        repo.write("hello.py", "typed by hand meanwhile\n");
        // Each answers by its own text for what changed while it ran: the
        // first to end leaves what the other's text spells out to it.
        let said = at(second, true);
        assert_eq!(
            repo.changes(said),
            [file("b.txt", "A", &["+the line the second command writes"])]
        );
        later(30_000);
        repo.write("c.txt", "the line the first command writes last\n");
        assert_eq!(
            repo.changes(at(first, true)),
            [
                file(
                    "a.txt",
                    "A",
                    &[
                        "+the line the first command writes",
                        "+a line the first command adds later"
                    ]
                ),
                file("c.txt", "A", &["+the line the first command writes last"]),
            ]
        );
        // Each is seen on its own afterwards.
        later(100_000);
        assert_eq!(at(second, false), None);
        repo.write("b.txt", "");
        later(1000);
        assert_eq!(
            repo.changes(at(second, true)),
            [file("b.txt", "M", &["-the line the second command writes"])]
        );
    }

    #[test]
    fn a_commands_end_is_known_by_its_call_whatever_it_says_then() {
        let repo = Repo::new();
        let data = repo.dir.parent().unwrap().parent().unwrap();
        // Another hook rewrote the command before it ran.
        let event = |hook: &str, command: &str| {
            json!({ "hook": hook, "session_id": "s1",
                    "payload": { "tool_name": "Bash", "tool_use_id": "call-1", "cwd": repo.root,
                                 "tool_input": { "command": command } } })
        };
        assert_eq!(
            observe(data, &event("PreToolUse", "git status"), Where::Sandbox),
            None
        );
        repo.write("old.txt", "one\n");
        let said = observe(
            data,
            &event("PostToolUse", "rtk git status"),
            Where::Sandbox,
        );
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["-two"])]);
    }

    #[test]
    fn a_command_whose_end_is_never_heard_of_holds_up_none_of_the_others() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id,
                command: "make",
                sure: false,
            };
            step(&repo.dir, event, repo.now.get())
        };
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at("lost", false), None);
        later(1000);
        // Between commands, something else changes a file.
        repo.write("hello.py", "changed between commands\n");
        later(1000);
        assert_eq!(at("next", false), None);
        repo.write("old.txt", "one\n");
        later(1000);
        assert_eq!(
            repo.changes(at("next", true)),
            [file("old.txt", "M", &["-two"])]
        );
        // And a command of its own that runs for hours is still answered.
        assert_eq!(at("long", false), None);
        later(3 * 60 * 60_000);
        repo.write("old.txt", "one\nthree\n");
        assert_eq!(
            repo.changes(at("long", true)),
            [file("old.txt", "M", &["+three"])]
        );
    }

    #[test]
    fn a_command_from_a_repository_kept_inside_the_checkout_goes_back_to_it() {
        let repo = Repo::new();
        // A repository of notes in a folder of the checkout, where git leaves it alone.
        let notes = repo.root.join("notes");
        fs::create_dir_all(&notes).unwrap();
        let init = Command::new("git")
            .arg("-C")
            .arg(&notes)
            .args(["init", "--quiet"])
            .output();
        assert!(init.unwrap().status.success());
        repo.write(".gitignore", "target/\nnotes/\n");
        repo.commit("notes");
        let tree = repo.root.with_file_name("tree");
        let name = tree.to_str().unwrap();
        repo.git(&["worktree", "add", "--quiet", name, "-b", "side"]);
        let data = repo.dir.parent().unwrap().parent().unwrap();
        let local = Where::Machine { sure: true };
        let at = |hook: &str, command: &str| {
            let event = json!({ "hook": hook, "session_id": "s1",
                "payload": { "tool_name": "Bash", "cwd": notes, "tool_input": { "command": command } } });
            observe(data, &event, local)
        };
        // To the checkout, and to a worktree of it.
        for (root, line) in [
            (&repo.root, "said in the checkout"),
            (&tree, "said in the worktree"),
        ] {
            let command = format!("cd {} && echo '{line}' >> old.txt", root.display());
            assert_eq!(at("PreToolUse", &command), None);
            let mut text = fs::read_to_string(root.join("old.txt")).unwrap();
            text.push_str(line);
            text.push('\n');
            fs::write(root.join("old.txt"), text).unwrap();
            let said = at("PostToolUse", &command).expect("nothing was said");
            let path = said["changes"][0]["path"].as_str().unwrap().to_string();
            assert!(path.ends_with("old.txt"), "{said}");
            assert_eq!(
                fs::canonicalize(path).unwrap(),
                fs::canonicalize(root.join("old.txt")).unwrap()
            );
            assert_eq!(said["changes"][0]["lines"], json!([format!("+{line}")]));
        }
    }

    #[test]
    fn the_repositories_a_session_is_kept_inside_of_are_the_checkout_and_not_home() {
        let top = tempfile::tempdir().unwrap();
        let git_in = |dir: &Path| {
            fs::create_dir_all(dir).unwrap();
            let init = Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(["init", "--quiet"])
                .output();
            assert!(init.unwrap().status.success());
        };
        // A home directory kept in git, a checkout in it, and notes in that.
        let home = top.path().join("home");
        let app = home.join("code/app");
        let notes = app.join("notes");
        git_in(&home);
        git_in(&app);
        git_in(&notes);
        fs::create_dir_all(home.join("scratch")).unwrap();
        let there = |to: &Path| root_there(to, Some(&notes), Some(&home));
        assert_eq!(there(&app).map(|root| real(&root)), Some(real(&app)));
        // Home is not followed: the command is looked at where the session is.
        assert_eq!(there(&home.join("scratch")), None);

        // A checkout that is a submodule: its `.git` names the module's own
        // directory, which is no worktree's.
        let sub = top.path().join("super/sub");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join(".git"), "gitdir: ../.git/modules/sub\n").unwrap();
        let inner = sub.join("notes");
        git_in(&inner);
        assert_eq!(
            root_there(&sub, Some(&inner), None).map(|root| real(&root)),
            Some(real(&sub))
        );
    }

    #[test]
    fn a_session_written_before_each_repository_was_kept_on_its_own_is_seen_at_work() {
        let repo = Repo::new();
        let other = repo.dir.with_file_name("s2");
        fs::create_dir_all(&other).unwrap();
        let now = repo.now.get() + 100_000;
        let before = json!({ "root": repo.root, "tree": "abc", "seen_at": now - 50_000,
                             "at": now - 50_000, "open": 1, "edited": [] });
        fs::write(other.join("state.json"), before.to_string()).unwrap();
        fs::create_dir_all(&repo.dir).unwrap();
        assert!(others_at_work(&repo.dir, &repo.root, now - 1000, now));
        let done = json!({ "root": repo.root, "seen_at": now - 50_000, "open": 0 });
        fs::write(other.join("state.json"), done.to_string()).unwrap();
        assert!(!others_at_work(&repo.dir, &repo.root, now - 1000, now));
    }

    #[test]
    fn a_commit_checked_out_while_another_command_runs_is_still_not_the_commands() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id,
                command: "make",
                sure: false,
            };
            step(&repo.dir, event, repo.now.get())
        };
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        // A long command at work all along.
        assert_eq!(at("long", false), None);
        // Someone else's commit, made after it began, on another branch.
        later(20 * 60_000);
        repo.git(&["checkout", "--quiet", "-b", "theirs"]);
        repo.write("old.txt", "theirs\n");
        repo.commit("theirs");
        repo.git(&["checkout", "--quiet", "main"]);
        later(30 * 60_000);
        assert_eq!(at("pull", false), None);
        repo.git(&["merge", "--quiet", "--ff-only", "theirs"]);
        later(1000);
        let said = at("pull", true).expect("nothing was said");
        assert_eq!(said["changes_skipped"], "the commit checked out changed");
    }

    /// A shell command's start or end in `root`, at `now`, named `id`.
    fn shell_at(repo: &Repo, root: &Path, id: &str, ended: bool, now: u64) -> Option<Value> {
        let event = Event::Shell {
            root,
            ended,
            id,
            command: "make",
            sure: false,
        };
        step(&repo.dir, event, now)
    }

    #[test]
    fn ends_heard_in_another_order_than_their_clocks_tell_nothing_twice() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        assert_eq!(at("x", false, 1000), None);
        assert_eq!(at("b", false, 2000), None);
        assert_eq!(at("c", false, 3000), None);
        repo.write("a.txt", "one\n");
        // Its clock was read later, and it got to look first.
        assert_eq!(
            repo.changes(at("c", true, 5001)),
            [file("a.txt", "A", &["+one"])]
        );
        repo.write("b.txt", "two\n");
        assert_eq!(
            repo.changes(at("b", true, 5000)),
            [file("b.txt", "A", &["+two"])]
        );
        repo.write("c.txt", "three\n");
        assert_eq!(
            repo.changes(at("x", true, 6000)),
            [file("c.txt", "A", &["+three"])]
        );
    }

    #[test]
    fn many_commands_beside_a_long_one_tell_nothing_twice() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        assert_eq!(at("long", false, 1000), None);
        repo.write("first.txt", "first\n");
        let mut text = String::new();
        for i in 0..70u64 {
            let id = format!("short-{i}");
            assert_eq!(at(&id, false, 2000 + 10 * i), None);
            text.push_str(&format!("line {i}\n"));
            repo.write("s.txt", &text);
            assert!(at(&id, true, 2005 + 10 * i).is_some());
        }
        assert_eq!(
            repo.changes(at("long", true, 5000)),
            [file("first.txt", "A", &["+first"])]
        );
    }

    #[cfg(unix)]
    #[test]
    fn one_worktree_named_two_ways_is_one() {
        let repo = Repo::new();
        let link = repo.root.with_file_name("link");
        std::os::unix::fs::symlink(&repo.root, &link).unwrap();
        assert_eq!(shell_at(&repo, &link, "a", false, 1000), None);
        assert_eq!(shell_at(&repo, &repo.root, "b", false, 2000), None);
        repo.write("a.txt", "one\n");
        let said = shell_at(&repo, &repo.root, "b", true, 3000);
        assert_eq!(repo.changes(said), [file("a.txt", "A", &["+one"])]);
        assert_eq!(shell_at(&repo, &link, "a", true, 4000), None);
    }

    #[test]
    fn of_two_starts_under_one_name_the_end_is_the_later_ones() {
        let repo = Repo::new();
        let at = |ended: bool, now: u64| shell_at(&repo, &repo.root, "make", ended, now);
        // A start whose end was lost.
        assert_eq!(at(false, 1000), None);
        repo.write("hello.py", "changed between commands\n");
        assert_eq!(at(false, 2000), None);
        repo.write("old.txt", "one\n");
        assert_eq!(
            repo.changes(at(true, 3000)),
            [file("old.txt", "M", &["-two"])]
        );
    }

    #[test]
    fn a_file_changed_in_two_stretches_is_told_as_it_ends() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        assert_eq!(at("x", false, 1000), None);
        repo.write("old.txt", "one\ntwo\nthree\n");
        assert_eq!(at("y", false, 2000), None);
        assert_eq!(at("y", true, 3000), None);
        fs::remove_file(repo.root.join("old.txt")).unwrap();
        assert_eq!(
            repo.changes(at("x", true, 4000)),
            [file("old.txt", "D", &["-one", "-two"])]
        );
    }

    #[test]
    fn a_commit_checked_out_in_one_stretch_leaves_the_others_counted() {
        let repo = Repo::new();
        repo.git(&["branch", "older"]);
        repo.write("hello.py", "def greet():\n    pass\n");
        repo.commit("second");
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        let later = repo.now.get() / 1000 * 1000 + 100_000;
        assert_eq!(at("a", false, later), None);
        repo.write("a.txt", "mine\n");
        assert_eq!(at("b", false, later + 1000), None);
        assert_eq!(at("b", true, later + 2000), None);
        // Another agent checks out a commit made long before, and is still at it.
        assert_eq!(at("c", false, later + 3000), None);
        repo.git(&["checkout", "--quiet", "older"]);
        assert_eq!(
            repo.changes(at("a", true, later + 4000)),
            [file("a.txt", "A", &["+mine"])]
        );
    }

    #[test]
    fn a_commit_checked_out_by_a_command_still_at_work_is_not_the_one_that_ends() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool| shell_at(&repo, &repo.root, id, ended, repo.now.get());
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at("long", false), None);
        later(20 * 60_000);
        repo.git(&["checkout", "--quiet", "-b", "theirs"]);
        repo.write("old.txt", "theirs\n");
        repo.commit("theirs");
        repo.git(&["checkout", "--quiet", "main"]);
        later(30 * 60_000);
        assert_eq!(at("pull", false), None);
        repo.git(&["merge", "--quiet", "--ff-only", "theirs"]);
        later(1000);
        // The long one ends first, while the pull is still at work.
        let said = at("long", true).expect("nothing was said");
        assert_eq!(said["changes_skipped"], "the commit checked out changed");
    }

    #[test]
    fn a_file_tools_edit_long_before_a_command_ends_is_still_its_own() {
        let repo = Repo::new();
        let at = |ended: bool| shell_at(&repo, &repo.root, "make", ended, repo.now.get());
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at(false), None);
        later(1000);
        repo.edit("old.txt", false);
        repo.write("old.txt", "one\n");
        repo.edit("old.txt", true);
        later(11 * 60_000);
        repo.write("hello.py", "made by the command\n");
        let said = at(true);
        assert_eq!(
            repo.changes(said),
            [file(
                "hello.py",
                "M",
                &[
                    "-def greet(name):",
                    "-    return \"hello \" + name",
                    "+made by the command"
                ]
            )]
        );
    }

    #[test]
    fn a_file_made_and_removed_again_is_not_told() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        assert_eq!(at("x", false, 1000), None);
        repo.write("tmp.sh", "echo scratch\n");
        assert_eq!(at("y", false, 2000), None);
        assert_eq!(at("y", true, 3000), None);
        fs::remove_file(repo.root.join("tmp.sh")).unwrap();
        repo.write("old.txt", "one\n");
        assert_eq!(
            repo.changes(at("x", true, 4000)),
            [file("old.txt", "M", &["-two"])]
        );
    }

    #[test]
    fn a_command_is_answered_where_it_began_whatever_its_end_says() {
        let repo = Repo::new();
        let tree = repo.root.with_file_name("tree");
        let name = tree.to_str().unwrap();
        repo.git(&["worktree", "add", "--quiet", name, "-b", "side"]);
        let data = repo.dir.parent().unwrap().parent().unwrap();
        let start = json!({ "hook": "PreToolUse", "session_id": "s1",
            "payload": { "tool_name": "Bash", "tool_use_id": "call-1", "cwd": repo.root,
                         "tool_input": { "command": format!("cd {name} && make") } } });
        assert_eq!(observe(data, &start, Where::Sandbox), None);
        fs::write(tree.join("old.txt"), "one\n").unwrap();
        // The end does not say where it went.
        let end = json!({ "hook": "PostToolUse", "session_id": "s1",
            "payload": { "tool_name": "Bash", "tool_use_id": "call-1", "cwd": repo.root } });
        let said = observe(data, &end, Where::Sandbox).expect("nothing was said");
        let path = said["changes"][0]["path"].as_str().unwrap();
        assert_eq!(
            fs::canonicalize(path).unwrap(),
            fs::canonicalize(tree.join("old.txt")).unwrap()
        );
        assert_eq!(said["changes"][0]["lines"], json!(["-two"]));
    }

    #[test]
    fn starts_never_ended_crowd_out_none_at_work() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool| shell_at(&repo, &repo.root, id, ended, repo.now.get());
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        for i in 0..MOST_OPEN {
            assert_eq!(at(&format!("denied-{i}"), false), None);
        }
        // Long after those, a command begins, and more are denied while it runs.
        later(2 * 60 * 60_000);
        assert_eq!(at("long", false), None);
        for i in 0..MOST_OPEN - 1 {
            assert_eq!(at(&format!("denied-again-{i}"), false), None);
        }
        repo.write("old.txt", "one\n");
        assert_eq!(
            repo.changes(at("long", true)),
            [file("old.txt", "M", &["-two"])]
        );
        let text = fs::read_to_string(repo.dir.join("state.json")).unwrap();
        let state: State = serde_json::from_str(&text).unwrap();
        let look = state.roots.values().next().unwrap();
        assert!(look.open.len() <= MOST_OPEN && look.marks.len() <= MOST_MARKS);
    }

    #[test]
    fn a_text_speaks_only_for_the_stretches_its_command_was_at_work_in() {
        let repo = Repo::new();
        let line = "a line long enough to tell whose it is";
        let late = format!("cat >> p.txt <<'EOF'\n{line}\nEOF\nmake test");
        let at = |id: &str, command: &str, ended: bool| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id,
                command,
                sure: true,
            };
            step(&repo.dir, event, repo.now.get())
        };
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at("x", "make", false), None);
        later(30_000);
        // Typed by hand before the command that spells it out began.
        repo.write("p.txt", &format!("{line}\n"));
        assert_eq!(at("y", "make", false), None);
        later(30_000);
        assert_eq!(at("y", "make", true), None);
        assert_eq!(at("c", &late, false), None);
        later(30_000);
        assert_eq!(at("x", "make", true), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_session_in_a_linked_folder_goes_back_to_the_checkout_it_really_is_in() {
        let top = tempfile::tempdir().unwrap();
        let git_in = |dir: &Path| {
            fs::create_dir_all(dir).unwrap();
            let init = Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(["init", "--quiet"])
                .output();
            assert!(init.unwrap().status.success());
        };
        let app = top.path().join("data/app");
        let notes = app.join("notes");
        git_in(&app);
        git_in(&notes);
        let link = top.path().join("notes-link");
        std::os::unix::fs::symlink(&notes, &link).unwrap();
        assert_eq!(
            root_there(&app, Some(&link), None).map(|root| real(&root)),
            Some(real(&app))
        );
        // And a home directory that is the checkout still has its worktrees.
        let home = top.path().join("home");
        git_in(&home);
        fs::write(home.join("a.txt"), "a\n").unwrap();
        let run = |args: &[&str]| {
            let out = Command::new("git")
                .arg("-C")
                .arg(&home)
                .args(["-c", "user.name=A", "-c", "user.email=a@example.com"])
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{out:?}");
        };
        run(&["add", "a.txt"]);
        run(&["commit", "--quiet", "-m", "a"]);
        let tree = top.path().join("tree");
        run(&["worktree", "add", "--quiet", tree.to_str().unwrap()]);
        assert_eq!(
            root_there(&tree, Some(&home), Some(&home)).map(|root| real(&root)),
            Some(real(&tree))
        );
    }

    #[test]
    fn a_file_tools_edit_is_remembered_while_a_command_from_before_runs() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool| shell_at(&repo, &repo.root, id, ended, repo.now.get());
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at("long", false), None);
        later(1000);
        repo.edit("old.txt", false);
        repo.write("old.txt", "one\n");
        repo.edit("old.txt", true);
        // Much later another file tool is at work, and the command ends after.
        later(11 * 60_000);
        repo.edit("hello.py", false);
        repo.write("hello.py", "by the file tool\n");
        repo.edit("hello.py", true);
        later(1000);
        assert_eq!(at("long", true), None);
    }

    #[test]
    fn a_line_added_and_changed_again_within_a_command_is_told_as_it_ends() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        assert_eq!(at("x", false, 1000), None);
        repo.write("n.txt", "first\n");
        assert_eq!(at("y", false, 2000), None);
        assert_eq!(at("y", true, 3000), None);
        repo.write("n.txt", "second\n");
        assert_eq!(
            repo.changes(at("x", true, 4000)),
            [file("n.txt", "A", &["+second"])]
        );
    }

    #[test]
    fn a_commands_own_commit_is_its_own_whoever_begins_after() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool| shell_at(&repo, &repo.root, id, ended, repo.now.get());
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at("a", false), None);
        later(1000);
        repo.write("x.txt", "committed\n");
        repo.commit("mine");
        repo.write("hello.py", "after the commit\n");
        later(5000);
        assert_eq!(at("b", false), None);
        later(1000);
        let said = at("a", true).expect("nothing was said");
        let paths: Vec<_> = repo.changes(Some(said)).into_iter().map(|f| f.0).collect();
        assert_eq!(paths, ["hello.py", "x.txt"]);
    }

    #[test]
    fn a_command_answers_only_by_its_own_text() {
        let repo = Repo::new();
        let line = "a line long enough to tell whose it is";
        let denied = format!("cat > cfg.py <<'EOF'\n{line}\nEOF");
        let at = |id: &str, command: &str, ended: bool| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id,
                command,
                sure: true,
            };
            step(&repo.dir, event, repo.now.get())
        };
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        // Never run: the person said no, and typed it in themselves.
        assert_eq!(at("denied", &denied, false), None);
        later(1000);
        assert_eq!(at("test", "make test", false), None);
        repo.write("cfg.py", &format!("{line}\n"));
        later(30_000);
        assert_eq!(at("test", "make test", true), None);
    }

    #[test]
    fn a_command_running_for_hours_is_answered_whatever_ends_meanwhile() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool| shell_at(&repo, &repo.root, id, ended, repo.now.get());
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at("long", false), None);
        later(1000);
        assert_eq!(at("s1", false), None);
        later(1000);
        assert_eq!(at("s1", true), None);
        repo.write("old.txt", "one\n");
        later(61 * 60_000);
        assert_eq!(at("s2", false), None);
        later(1000);
        assert_eq!(at("s2", true), None);
        assert_eq!(
            repo.changes(at("long", true)),
            [file("old.txt", "M", &["-two"])]
        );
    }

    #[test]
    fn a_repository_that_holds_the_home_directory_is_not_followed() {
        let top = tempfile::tempdir().unwrap();
        let git_in = |dir: &Path| {
            fs::create_dir_all(dir).unwrap();
            let init = Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(["init", "--quiet"])
                .output();
            assert!(init.unwrap().status.success());
        };
        let outer = top.path().join("outer");
        let home = outer.join("u");
        let app = home.join("app");
        git_in(&outer);
        git_in(&app);
        fs::create_dir_all(outer.join("scratch")).unwrap();
        assert_eq!(
            root_there(&outer.join("scratch"), Some(&app), Some(&home)),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_command_answered_where_it_began_is_told_by_the_name_it_had() {
        let repo = Repo::new();
        let link = repo.root.with_file_name("link");
        std::os::unix::fs::symlink(&repo.root, &link).unwrap();
        let other = repo.root.with_file_name("elsewhere");
        fs::create_dir_all(&other).unwrap();
        assert_eq!(shell_at(&repo, &link, "a", false, 1000), None);
        repo.write("a.txt", "one\n");
        let said = shell_at(&repo, &other, "a", true, 2000).expect("nothing was said");
        assert_eq!(said["changes"][0]["path"], json!(link.join("a.txt")));
    }

    #[test]
    fn a_commit_checked_out_by_a_command_that_ended_is_nobodys() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool| shell_at(&repo, &repo.root, id, ended, repo.now.get());
        let later = |ms: u64| repo.now.set(repo.now.get() + ms);
        later(100_000);
        assert_eq!(at("long", false), None);
        later(20 * 60_000);
        repo.git(&["checkout", "--quiet", "-b", "theirs"]);
        repo.write("old.txt", "theirs\n");
        repo.commit("theirs");
        repo.git(&["checkout", "--quiet", "main"]);
        later(30 * 60_000);
        assert_eq!(at("pull", false), None);
        repo.git(&["merge", "--quiet", "--ff-only", "theirs"]);
        later(1000);
        let said = at("pull", true).expect("nothing was said");
        assert_eq!(said["changes_skipped"], "the commit checked out changed");
        later(1000);
        let said = at("long", true);
        assert!(
            said.as_ref().is_none_or(|said| said["changes"].is_null()),
            "{said:?}"
        );
    }

    #[test]
    fn what_one_told_by_its_text_another_tells_by_its_own() {
        let repo = Repo::new();
        let line = "a line long enough to tell whose it is";
        let early = "the line the command writes first of all";
        let writes = format!("echo '{early}' > z.txt\ncat > a.txt <<'EOF'\n{line}\nEOF\nsleep 3");
        let at = |id: &str, command: &str, ended: bool, now: u64| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id,
                command,
                sure: true,
            };
            step(&repo.dir, event, now)
        };
        let t = repo.now.get() + 100_000;
        assert_eq!(at("a", &writes, false, t), None);
        repo.write("z.txt", &format!("{early}\n"));
        assert_eq!(at("b", "true", false, t + 3000), None);
        repo.write("a.txt", &format!("{line}\n"));
        let mut told = repo.changes(at("a", &writes, true, t + 3100));
        told.sort();
        assert_eq!(
            told,
            [
                file("a.txt", "A", &[&format!("+{line}")]),
                file("z.txt", "A", &[&format!("+{early}")]),
            ]
        );
        // Quick, and alone: but what it would tell was told by the other's text.
        assert_eq!(at("b", "true", true, t + 3200), None);
    }

    #[test]
    fn a_line_removed_and_put_back_within_a_command_is_not_told() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        assert_eq!(at("x", false, 1000), None);
        repo.write("old.txt", "one\n");
        assert_eq!(at("y", false, 2000), None);
        assert_eq!(at("y", true, 3000), None);
        repo.write("old.txt", "one\ntwo\n");
        assert_eq!(at("x", true, 4000), None);
    }

    #[test]
    fn starts_alone_keep_no_more_looks_than_they_may() {
        let repo = Repo::new();
        for i in 0..MOST_MARKS as u64 + 10 {
            assert_eq!(
                shell_at(&repo, &repo.root, &format!("c{i}"), false, 1000 + i),
                None
            );
        }
        let text = fs::read_to_string(repo.dir.join("state.json")).unwrap();
        let state: State = serde_json::from_str(&text).unwrap();
        let look = state.roots.values().next().unwrap();
        assert!(look.marks.len() <= MOST_MARKS, "{}", look.marks.len());
        assert!(look.open.len() <= MOST_OPEN);
    }

    #[test]
    fn the_command_at_work_longest_is_not_the_one_let_go_of() {
        let repo = Repo::new();
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        assert_eq!(at("long", false, 1000), None);
        for i in 0..MOST_OPEN as u64 {
            assert_eq!(at(&format!("denied-{i}"), false, 2000 + i), None);
        }
        repo.write("old.txt", "one\n");
        assert_eq!(
            repo.changes(at("long", true, 5000)),
            [file("old.txt", "M", &["-two"])]
        );
    }

    #[test]
    fn an_end_that_says_nothing_of_where_it_ran_is_answered_where_it_began() {
        let repo = Repo::new();
        let data = repo.dir.parent().unwrap().parent().unwrap();
        let start = json!({ "hook": "PreToolUse", "session_id": "s1",
            "payload": { "tool_name": "Bash", "tool_use_id": "call-1", "cwd": repo.root,
                         "tool_input": { "command": "make" } } });
        assert_eq!(observe(data, &start, Where::Sandbox), None);
        repo.write("old.txt", "one\n");
        let end = json!({ "hook": "PostToolUse", "session_id": "s1",
            "payload": { "tool_name": "Bash", "tool_use_id": "call-1" } });
        let said = observe(data, &end, Where::Sandbox);
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["-two"])]);
    }

    #[test]
    fn a_start_never_ended_leaves_a_quick_command_counted_whole() {
        let repo = Repo::new();
        let at = |id: &str, command: &str, ended: bool, now: u64| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id,
                command,
                sure: true,
            };
            step(&repo.dir, event, now)
        };
        let t = repo.now.get() + 100_000;
        // Turned down: its end never comes.
        assert_eq!(at("denied", "rm -rf build", false, t), None);
        let sed = "sed -i s/two/2/ old.txt";
        assert_eq!(at("sed", sed, false, t + 60_000), None);
        repo.write("old.txt", "one\n2\n");
        assert_eq!(
            repo.changes(at("sed", sed, true, t + 60_500)),
            [file("old.txt", "M", &["-two", "+2"])]
        );
    }

    #[test]
    fn a_commit_that_changes_no_file_says_nothing() {
        let repo = Repo::new();
        repo.git(&["branch", "older"]);
        repo.write("hello.py", "def greet():\n    pass\n");
        repo.commit("second");
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        let t = repo.now.get() / 1000 * 1000 + 100_000;
        assert_eq!(at("a", false, t), None);
        // HEAD moves to a commit made long before, and every file is as it was.
        repo.git(&["reset", "--quiet", "--soft", "older"]);
        assert_eq!(at("a", true, t + 1000), None);
    }

    #[test]
    fn a_file_without_lines_changed_in_two_stretches_is_told() {
        let repo = Repo::new();
        fs::write(repo.root.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        repo.commit("binary");
        let at = |id: &str, ended: bool, now: u64| shell_at(&repo, &repo.root, id, ended, now);
        let t = repo.now.get() + 100_000;
        assert_eq!(at("a", false, t), None);
        fs::write(repo.root.join("bin.dat"), [0u8, 9, 9, 9]).unwrap();
        // Another begins and ends, changing another file; then this one changes again.
        assert_eq!(at("b", false, t + 1000), None);
        repo.write("other.txt", "theirs\n");
        assert!(at("b", true, t + 2000).is_some());
        fs::write(repo.root.join("bin.dat"), [0u8, 7, 7, 7]).unwrap();
        let said = at("a", true, t + 3000).expect("nothing was said");
        let paths: Vec<_> = repo
            .changes(Some(said))
            .into_iter()
            .map(|file| (file.0, file.1))
            .collect();
        assert_eq!(paths, [("bin.dat".to_string(), "M".to_string())]);
    }

    #[test]
    fn a_command_is_known_by_its_text_as_it_ended_too() {
        let repo = Repo::new();
        let line = "a line long enough to tell whose it is";
        let ran = format!("cat > c.txt <<'EOF'\n{line}\nEOF\nsleep 5");
        let at = |command: &str, ended: bool, now: u64| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id: "call-1",
                command,
                sure: true,
            };
            step(&repo.dir, event, now)
        };
        let t = repo.now.get() + 100_000;
        // Another hook put the script in after the start was heard.
        assert_eq!(at("run it", false, t), None);
        repo.write("c.txt", &format!("{line}\n"));
        assert_eq!(
            repo.changes(at(&ran, true, t + 5000)),
            [file("c.txt", "A", &[&format!("+{line}")])]
        );
    }

    /// Git that sleeps for 6s the first time it is run, then is git again.
    /// Dropped at the end of the test, so later tests on this thread run git.
    #[cfg(unix)]
    struct SlowOnce(#[allow(dead_code)] tempfile::TempDir);

    #[cfg(unix)]
    impl SlowOnce {
        fn arm() -> SlowOnce {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("git");
            let flag = dir.path().join("slept");
            let text = format!(
                "#!/usr/bin/env bash\nif [ ! -e {flag:?} ]; then touch {flag:?}; sleep 6; fi\nexec git \"$@\"\n"
            );
            fs::write(&path, text).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            crate::git::run_instead(Some(path));
            SlowOnce(dir)
        }
    }

    #[cfg(unix)]
    impl Drop for SlowOnce {
        fn drop(&mut self) {
            crate::git::run_instead(None);
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_look_that_runs_out_of_time_once_is_tried_again() {
        let repo = Repo::new();
        let _slow = SlowOnce::arm();
        // The opening look is killed at the budget. The try after it reads
        // the tree, so what the command changed is still said.
        let said = repo.command(|| repo.write("old.txt", "one\n"));
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["-two"])]);
        // And the repository is not left alone afterwards.
        let said = repo.command(|| repo.write("old.txt", "one\ntwo\nthree\n"));
        assert_eq!(
            repo.changes(said),
            [file("old.txt", "M", &["+two", "+three"])]
        );
    }

    #[test]
    fn a_repository_too_slow_to_look_at_is_left_alone_and_the_others_are_not() {
        let repo = Repo::new();
        let slow = repo.root.with_file_name("slow");
        let mut state = State {
            too_slow: vec![slow.to_string_lossy().into_owned()],
            ..State::default()
        };
        let began = Instant::now();
        let mut shell = |root: &Path, ended: bool, now: u64| {
            let command = ShellCommand {
                id: "",
                text: "",
                codex: false,
                sure: false,
            };
            shell(&repo.dir, &mut state, root, ended, command, now, began)
        };
        assert_eq!(shell(&slow, false, 1), None);
        fs::create_dir_all(&repo.dir).unwrap();
        assert_eq!(shell(&repo.root, false, 2), None);
        // Nothing is looked at there, and what is known of the other stays.
        assert_eq!(shell(&slow, false, 3), None);
        repo.write("old.txt", "one\n");
        let said = shell(&repo.root, true, 4);
        assert!(!state.roots.contains_key(&*slow.to_string_lossy()));
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["-two"])]);
        assert_eq!(state.too_slow.len(), 1);
    }

    #[test]
    fn a_codex_patch_while_a_command_runs_is_not_the_commands() {
        let repo = Repo::new();
        let data = repo.dir.parent().unwrap().parent().unwrap();
        let observe = |record: &Value| super::observe(data, record, Where::Sandbox);
        let event = |hook: &str, tool: &str, input: Value| {
            json!({ "hook": hook, "session_id": "s1",
                    "payload": { "tool_name": tool, "cwd": repo.root, "tool_input": input } })
        };
        let shell = |hook: &str| event(hook, "Bash", json!({ "command": "make" }));
        // The patch names its files itself, by where the session is or in full.
        let patch = format!(
            "*** Begin Patch\n*** Update File: hello.py\n@@\n-old\n+new\n\
             *** Add File: {}\n+made\n*** End Patch\n",
            repo.root.join("made.txt").display()
        );
        let patching = |hook: &str| event(hook, "apply_patch", json!({ "command": patch }));

        assert_eq!(observe(&shell("PreToolUse")), None);
        assert_eq!(observe(&patching("PreToolUse")), None);
        repo.write("hello.py", "def greet(name):\n    return name\n");
        repo.write("made.txt", "made\n");
        assert_eq!(observe(&patching("PostToolUse")), None);
        repo.write("old.txt", "one\n");
        let said = observe(&shell("PostToolUse"));
        // The patch's two files are the patch's: Codex's own files say so.
        assert_eq!(repo.changes(said), [file("old.txt", "M", &["-two"])]);

        assert_eq!(
            patched(
                "*** Update File: a.txt\n*** Move to: b/c.txt\n*** Delete File: /x/d.txt\n",
                None
            ),
            [PathBuf::from("/x/d.txt")]
        );
    }

    #[test]
    fn what_a_capture_saw_is_put_with_the_same_command_from_elsewhere() {
        let dir = tempfile::tempdir().unwrap();
        let capture = dir.path().join("capture.jsonl");
        let changes = json!([{ "path": "/repo/a.txt", "status": "M", "lines": ["+one"] }]);
        let lines = [
            json!({ "hook": "PreToolUse", "payload": { "tool_use_id": "c1", "tool_name": "Bash" } }),
            json!({ "hook": "PostToolUse", "payload": { "tool_use_id": "c1", "tool_name": "Bash" },
                    "changes": changes }),
            json!({ "hook": "PostToolUse", "payload": { "tool_use_id": "c2", "tool_name": "Bash" },
                    "changes_skipped": "too large" }),
            json!({ "hook": "PostToolUse", "payload": { "tool_use_id": "c3", "tool_name": "Bash" } }),
            json!({ "hook": "PostToolUse", "payload": { "tool_use_id": "c4", "tool_name": "Bash" },
                    "changes": changes }),
        ];
        let text: Vec<String> = lines.iter().map(Value::to_string).collect();
        fs::write(&capture, text.join("\n") + "\nnot json\n").unwrap();
        let missing = dir.path().join("none.jsonl");
        let seen = seen_in([&capture, &missing].into_iter()).changes;
        assert_eq!(seen.len(), 3);

        let ended = |id: &str, tool: &str| json!({ "hook": "PostToolUse", "payload": { "tool_use_id": id, "tool_name": tool } });
        let mut events = vec![
            json!({ "hook": "PreToolUse", "payload": { "tool_use_id": "c1", "tool_name": "Bash" } }),
            ended("c1", "Bash"),
            ended("c2", "Bash"),
            ended("c3", "Bash"),
            // A patch run through the shell is written down as an edit, with
            // its lines from the patch: the capture's are not added to them.
            ended("c4", "Edit"),
            ended("c9", "Bash"),
        ];
        add_seen(&mut events, &seen);
        assert_eq!(events[0].get("changes"), None);
        assert_eq!(events[1]["changes"], changes);
        assert_eq!(events[2]["changes_skipped"], "too large");
        for untouched in &events[3..] {
            assert_eq!(untouched.as_object().unwrap().len(), 2, "{untouched}");
        }
    }

    #[test]
    fn a_home_directory_kept_in_git_is_not_looked_at_on_a_persons_machine() {
        let Some(home) = crate::paths::home_dir() else {
            return;
        };
        // Only where the home directory really is one: nothing is made there.
        if !home.join(".git").exists() {
            assert_eq!(real(&home), real(&home.join(".")));
            return;
        }
        let data = tempfile::tempdir().unwrap();
        let event = json!({ "hook": "PreToolUse", "session_id": "s1",
            "payload": { "tool_name": "Bash", "cwd": home, "tool_input": { "command": "ls" } } });
        observe(data.path(), &event, Where::Machine { sure: true });
        assert!(!data.path().join("snapshots").exists());
    }

    fn codex_event(repo: &Repo, hook: &str, id: &str, command: &str) -> Value {
        json!({"source":"codex","session_id":"s1","hook":hook,
          "received_at":chrono::Utc::now().to_rfc3339(),
          "payload":{"session_id":"s1","turn_id":"turn","tool_name":"Bash","tool_use_id":id,
          "cwd":repo.root,"tool_input":{"command":command}}})
    }

    /// Git that, the first time it is to `add`, has the lock on our index
    /// and outlasts the look: killed there, the lock is all it leaves.
    #[cfg(unix)]
    struct StuckOnce(#[allow(dead_code)] tempfile::TempDir);

    #[cfg(unix)]
    impl StuckOnce {
        fn arm() -> StuckOnce {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("git");
            let flag = dir.path().join("stuck");
            let text = format!(
                "#!/usr/bin/env bash\nfor word in \"$@\"; do\n  if [ \"$word\" = add ] && [ ! -e {flag:?} ]; then\n    \
                 touch {flag:?} \"$GIT_INDEX_FILE.lock\"; sleep 4\n  fi\ndone\nexec git \"$@\"\n"
            );
            fs::write(&path, text).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            crate::git::run_instead(Some(path));
            StuckOnce(dir)
        }
    }

    #[cfg(unix)]
    impl Drop for StuckOnce {
        fn drop(&mut self) {
            crate::git::run_instead(None);
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_look_at_a_turns_end_that_runs_out_of_time_holds_up_no_look_after_it() {
        let repo = Repo::new();
        let home = repo._home.path();
        let at = Where::Machine { sure: true };
        let first = "cat > new.txt <<'EOF'\nsomething unique to the command\nEOF\nmake test";
        super::observe(home, &codex_event(&repo, "PreToolUse", "a", first), at);
        repo.write("new.txt", "something unique to the command\n");
        let stop =
            json!({"source":"codex","session_id":"s1","hook":"Stop","payload":{"session_id":"s1"}});
        let began = Instant::now();
        {
            let _stuck = StuckOnce::arm();
            assert_eq!(super::observe(home, &stop, at), None);
        }
        // No hook that waits for the session's lock gives up meanwhile.
        assert!(began.elapsed() < LOCK_WAIT);
        let locks = fs::read_dir(&repo.dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".lock"))
            .count();
        assert_eq!(locks, 0);
        // The next look is still the one after the command's start.
        let next = "cat > b.txt <<'EOF'\nanother line unique to the next\nEOF";
        let said = super::observe(home, &codex_event(&repo, "PreToolUse", "b", next), at).unwrap();
        let path = said["recovered"]["a"]["changes"][0]["path"]
            .as_str()
            .unwrap();
        assert!(path.ends_with("new.txt"));
        repo.write("b.txt", "another line unique to the next\n");
        let said = super::observe(home, &codex_event(&repo, "PostToolUse", "b", next), at);
        assert_eq!(
            repo.changes(said),
            [file("b.txt", "A", &["+another line unique to the next"])]
        );
    }

    #[test]
    fn codex_end_with_nothing_left_of_a_recovered_edit_says_so() {
        let repo = Repo::new();
        let home = repo._home.path();
        let at = Where::Machine { sure: true };
        let command = "cat > tmp_check.py <<'EOF'\nprint('a sufficiently long unique line')\nEOF\n\
                       python tmp_check.py; rm tmp_check.py";
        let start = codex_event(&repo, "PreToolUse", "a", command);
        super::observe(home, &start, at);
        repo.write("tmp_check.py", "print('a sufficiently long unique line')\n");
        let mut beside = codex_event(&repo, "PreToolUse", "b", "git status");
        let said = super::observe(home, &beside, at).unwrap();
        assert!(said["recovered"]["a"]["changes"].is_array());
        beside["recovered"] = said["recovered"].clone();
        fs::remove_file(repo.root.join("tmp_check.py")).unwrap();
        let mut end = codex_event(&repo, "PostToolUse", "a", command);
        let said = super::observe(home, &end, at).unwrap();
        assert_eq!(said, json!({ "changes": [] }));
        end["changes"] = said["changes"].clone();
        let path = home.join("raw/codex/s1.jsonl");
        crate::capture::append(&path, format!("{start}\n{beside}\n{end}\n").as_bytes()).unwrap();
        let captured = seen_in([&path].into_iter());
        assert!(captured.fallback_starts.is_empty());
        assert_eq!(captured.changes["a"], json!({ "changes": [] }));
        let mut events = vec![start, end];
        add_seen(&mut events, &captured.changes);
        let lines = crate::rewrite::added_lines_by_model(&events, &HashMap::new());
        assert_eq!(
            lines
                .iter()
                .map(|file| file.hashes().count())
                .sum::<usize>(),
            0
        );
    }

    #[test]
    fn what_was_recovered_for_a_command_is_not_told_whole_by_one_beside_it() {
        let repo = Repo::new();
        let writes = "cat > f.txt <<'EOF'\na line only this command spells out\nEOF\nnpm test";
        let t = repo.now.get() + 100_000;
        // Where all that changes is counted: the one at work longest would tell it all.
        let at = |id: &str, command: &str, ended: bool, now: u64| {
            let event = Event::Shell {
                root: &repo.root,
                ended,
                id,
                command,
                sure: false,
            };
            super::step(&repo.dir, event, now, Instant::now(), true)
        };
        assert_eq!(at("long", "npm run build", false, t), None);
        assert_eq!(at("writes", writes, false, t + 1000), None);
        repo.write("f.txt", "a line only this command spells out\n");
        let said = at("next", "git status", false, t + 4000).unwrap();
        assert!(said["recovered"]["writes"]["changes"].is_array());
        assert_eq!(at("next", "git status", true, t + 5000), None);
        assert_eq!(at("long", "npm run build", true, t + 9000), None);
        // Its own end, should it come after all, still tells them.
        assert_eq!(
            repo.changes(at("writes", writes, true, t + 10_000)),
            [file(
                "f.txt",
                "A",
                &["+a line only this command spells out"]
            )]
        );
    }

    #[test]
    fn only_a_command_that_writes_a_file_is_taken_to_have_changed_it() {
        let line = "total = compute(items)";
        let told = |command: &str| {
            let file =
                json!({ "path": "/r/src/a.py", "status": "M", "lines": [format!("+{line}")] });
            recovery::formatted(&file, command, &recovery::compact(command)).is_some()
        };
        // A read, whatever it is given and wherever it sends what it finds.
        assert!(!told(&format!("grep -i \"{line}\" src/a.py | tee out.log")));
        assert!(!told(&format!("rg -i '{line}' src/a.py > found.txt")));
        assert!(!told(&format!("rg -F '{line} > src/a.py' src/a.py")));
        // A write to another file of the same name.
        assert!(!told(&format!("echo '{line}' > docs/a.py")));
        assert!(told(&format!("echo '{line}' > src/a.py")));
        assert!(told(&format!(
            "cd \"$ROOT\" && echo '{line}' >> $ROOT/src/a.py"
        )));
        assert!(told(&format!("echo '{line}' | tee -a a.py")));
        assert!(told(&format!("sed -i.bak 's/x/{line}/' ./src/a.py")));
        assert!(told(&format!(
            "sed -n -e 's/x/{line}/' --in-place src/a.py"
        )));
        // A quote holds what would end the command.
        assert!(told(&format!("perl -pi -e 's/x;y|z/{line}/' src/a.py")));
        assert!(!told(&format!("perl -ne 'print if /{line}/' src/a.py")));
    }

    #[test]
    fn codex_old_snapshots_are_asked_only_of_the_look_right_after_a_start() {
        let repo = Repo::new();
        let data = repo._home.path();
        let at = Where::Machine { sure: true };
        let command = "cat > new.py <<'EOF'\ndef unique_formatting_example():\n    return 42\nEOF";
        let start = codex_event(&repo, "PreToolUse", "old", command);
        let path = data.join("raw/codex/s1.jsonl");
        crate::capture::append(&path, format!("{start}\n").as_bytes()).unwrap();
        super::observe(data, &start, at);
        // A command begins and ends, and only then is the file there.
        super::observe(data, &codex_event(&repo, "PreToolUse", "later", "ls"), at);
        super::observe(data, &codex_event(&repo, "PostToolUse", "later", "ls"), at);
        repo.write(
            "new.py",
            "def unique_formatting_example():\n    return 42\n",
        );
        super::observe(data, &codex_event(&repo, "PreToolUse", "last", "ls"), at);
        // The looks in between are gone, as in a session of many commands.
        let kept = repo.dir.join("state.json");
        let mut state: Value = serde_json::from_slice(&fs::read(&kept).unwrap()).unwrap();
        for look in state["roots"].as_object_mut().unwrap().values_mut() {
            let marks = look["marks"].as_array_mut().unwrap();
            assert_eq!(marks.len(), 4);
            marks.drain(..3);
        }
        fs::write(&kept, state.to_string()).unwrap();
        assert!(seen_in([&path].into_iter()).changes.is_empty());
        // That there is nothing to find is kept, and not worked out again.
        let cache = data.join("raw/codex/recovered/s1.jsonl");
        let rows = fs::read_to_string(&cache).unwrap();
        assert_eq!(rows.lines().count(), 1, "{rows}");
        assert!(rows.contains(r#""evidence":null"#), "{rows}");
        fs::remove_file(&kept).unwrap();
        assert!(seen_in([&path].into_iter()).changes.is_empty());
        assert_eq!(fs::read_to_string(&cache).unwrap(), rows);
    }

    #[test]
    fn codex_old_snapshots_leave_a_file_the_capture_saw_patched_to_the_patch() {
        let repo = Repo::new();
        let data = repo._home.path();
        let at = Where::Machine { sure: true };
        let command = "cat > new.py <<'EOF'\ndef unique_formatting_example():\n    return 42\nEOF";
        let start = codex_event(&repo, "PreToolUse", "old", command);
        super::observe(data, &start, at);
        repo.write(
            "new.py",
            "def unique_formatting_example():\n    return 42\n",
        );
        // The session no longer remembers the patch: the capture has it.
        let mut patch = codex_event(&repo, "PostToolUse", "patch", "");
        patch["payload"]["tool_name"] = json!("apply_patch");
        patch["payload"]["tool_input"]["command"] =
            json!("*** Begin Patch\n*** Add File: new.py\n+def unique_formatting_example():\n*** End Patch\n");
        super::observe(data, &codex_event(&repo, "PreToolUse", "later", "ls"), at);
        let path = data.join("raw/codex/s1.jsonl");
        crate::capture::append(&path, format!("{start}\n").as_bytes()).unwrap();
        let other = data.join("raw/codex/s2.jsonl");
        fs::copy(&path, &other).unwrap();
        crate::capture::append(&path, format!("{patch}\n").as_bytes()).unwrap();
        assert!(seen_in([&path].into_iter()).changes.is_empty());
        // A finished earlier patch and an unrelated later patch do not overlap.
        for (hook, id, offset) in [
            ("PreToolUse", "earlier", -6),
            ("PostToolUse", "earlier", -5),
            ("PostToolUse", "later-patch", 10),
        ] {
            patch["hook"] = json!(hook);
            patch["payload"]["tool_use_id"] = json!(id);
            patch["received_at"] =
                json!((chrono::Utc::now() + chrono::Duration::seconds(offset)).to_rfc3339());
            crate::capture::append(&other, format!("{patch}\n").as_bytes()).unwrap();
        }
        fs::rename(data.join("snapshots/s1"), data.join("snapshots/s2")).unwrap();
        assert!(seen_in([&other].into_iter()).changes["old"]["changes"].is_array());
    }
    #[test]
    fn replay_uses_the_raw_completion_time_for_a_missing_end() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("calls.jsonl");
        let event = |id: &str, hook: &str, second: u8| json!({"hook":hook,"received_at":format!("2026-11-10T00:00:0{second}Z"),"payload":{"tool_name":"Bash","tool_use_id":id}});
        let mut start = event("a", "PreToolUse", 1);
        start["payload"]["session_id"] = json!("s");
        let mut remove = event("b", "PostToolUse", 2);
        remove["changes"] =
            json!([{"path":"file","status":"M","lines":["-a substantial piece of text"]}]);
        let mut add = event("a", "PostToolUse", 3);
        add["changes"] =
            json!([{"path":"file","status":"M","lines":["+a substantial piece of text"]}]);
        fs::write(&path, format!("{start}\n{remove}\n{add}\n")).unwrap();
        let captured = seen_in([&path].into_iter());
        let rollout = dir.path().join("import.jsonl");
        fs::write(&rollout, start.to_string()).unwrap();
        let built = crate::normalize::build_with(&rollout, dir.path(), "codex", &captured)
            .unwrap()
            .unwrap();
        let call = &built.session.tool_calls[0];
        assert_eq!(call.duration_ms, Some(2_000));
        assert_eq!(call.status, crate::session::ToolStatus::NoResult);
        assert_eq!(call.lines_added, 1);
        let mut events = vec![start, remove];
        add_seen(&mut events, &captured.changes);
        captured.order_for_rewrite(&mut events);
        let lines = crate::rewrite::added_lines_by_model(&events, &HashMap::new());
        assert_eq!(lines[0].hashes().count(), 1);
    }

    #[test]
    fn an_inconclusive_stop_allows_a_write_before_session_end() {
        let repo = Repo::new();
        let d = repo._home.path();
        let at = Where::Machine { sure: true };
        let start = codex_event(
            &repo,
            "PreToolUse",
            "a",
            "echo 'a substantial piece of text' > f.txt",
        );
        observe(d, &start, at);
        let stop = json!({"source":"codex","session_id":"s1","hook":"Stop"});
        assert!(observe(d, &stop, at).is_none());
        repo.write("unrelated.txt", "not the pending command\n");
        assert!(observe(d, &stop, at).is_none());
        repo.write("f.txt", "a substantial piece of text\n");
        let end = json!({"source":"codex","session_id":"s1","hook":"SessionEnd"});
        assert!(observe(d, &end, at).is_some(), "lost write after Stop");
    }
    #[test]
    fn a_completed_command_owns_its_interval_on_replay() {
        let repo = Repo::new();
        let d = repo._home.path();
        let at = Where::Machine { sure: false };
        let a = codex_event(&repo, "PreToolUse", "a", "npm test");
        let b = codex_event(
            &repo,
            "PreToolUse",
            "b",
            "echo 'a substantial piece of text' > f.txt",
        );
        observe(d, &a, at);
        observe(d, &b, at);
        repo.write("f.txt", "a substantial piece of text\n");
        let mut end = codex_event(&repo, "PostToolUse", "a", "npm test");
        end["changes"] = observe(d, &end, at).unwrap()["changes"].clone();
        let path = d.join("raw/codex/s1.jsonl");
        crate::capture::append(&path, format!("{a}\n{b}\n{end}\n").as_bytes()).unwrap();
        let c = seen_in([&path].into_iter());
        assert_eq!(c.changes.len(), 1, "{c:?}", c = c.changes);
    }
    #[test]
    fn an_empty_late_completion_preserves_cached_changes() {
        let repo = Repo::new();
        let d = repo._home.path();
        let at = Where::Machine { sure: true };
        let a = codex_event(
            &repo,
            "PreToolUse",
            "a",
            "echo 'a substantial piece of text' > f.txt",
        );
        observe(d, &a, at);
        repo.write("f.txt", "a substantial piece of text\n");
        let b = codex_event(&repo, "PreToolUse", "b", "git status");
        observe(d, &b, at);
        let path = d.join("raw/codex/s1.jsonl");
        crate::capture::append(&path, format!("{a}\n{b}\n").as_bytes()).unwrap();
        assert!(seen_in([&path].into_iter()).changes.contains_key("a"));
        let mut end = a.clone();
        end["hook"] = json!("PostToolUse");
        end["received_at"] = json!("2026-11-10T00:00:04Z");
        crate::capture::append(&path, format!("{end}\n").as_bytes()).unwrap();
        let seen = seen_in([&path].into_iter());
        assert!(seen.changes.contains_key("a"), "lost sidecar");
        assert_eq!(seen.completed_at["a"], event_time(&end).unwrap());
    }
    #[test]
    fn a_script_writing_a_different_path_does_not_match() {
        let file =
            json!({"path":"/repo/right/status.txt","lines":["+a substantial piece of text"]});
        let cmd="python -c \"from pathlib import Path; Path('left/status.txt').write_text('a substantial piece of text')\"";
        assert!(recovery::formatted(&file, cmd, &recovery::compact(cmd)).is_none());
        for command in [
            cmd.replace("left/", "right/"),
            cmd.replace("Path('left/status.txt')", "p=Path('right/status.txt'); p"),
            "node -e \"fs.writeFileSync('right/status.txt','a substantial piece of text')\""
                .to_string(),
        ] {
            assert!(
                recovery::formatted(&file, &command, &recovery::compact(&command)).is_some(),
                "{command}"
            );
        }
    }
    #[test]
    fn a_partial_checkpoint_does_not_limit_the_actual_completion_in_all_mode() {
        let repo = Repo::new();
        let d = repo._home.path();
        let at = Where::Machine { sure: false };
        let cmd = "echo 'a substantial piece of text' > f.txt; echo ok > b.txt; make test";
        let a = codex_event(&repo, "PreToolUse", "a", cmd);
        observe(d, &a, at);
        repo.write("f.txt", "a substantial piece of text\n");
        repo.write("b.txt", "ok\n");
        let b = codex_event(&repo, "PreToolUse", "b", "git status");
        assert!(observe(d, &b, at).is_some());
        let end = codex_event(&repo, "PostToolUse", "a", cmd);
        let result = observe(d, &end, at).unwrap();
        assert_eq!(result["changes"].as_array().unwrap().len(), 2, "{result:?}");
    }
    #[test]
    fn a_search_for_a_write_call_is_not_a_write() {
        let file = json!({"path":"/repo/src/a.py","lines":["+stream.write(payload)"]});
        let cmd = "rg -F 'stream.write(payload)' src/a.py";
        assert!(recovery::formatted(&file, cmd, &recovery::compact(cmd)).is_none());
    }

    #[test]
    fn a_write_is_known_wherever_in_a_command_it_is() {
        let line = "total = compute(items)";
        let told = |command: &str| {
            let file =
                json!({ "path": "/r/src/a.py", "status": "M", "lines": [format!("+{line}")] });
            recovery::formatted(&file, command, &recovery::compact(command)).is_some()
        };
        let script = format!("from pathlib import Path\np=Path('a.py');s=p.read_text().replace('x','{line}')\np.write_text(s)");
        // A script run after going somewhere, or with something set for it.
        assert!(told(&format!("cd src; python3 - <<'PY'\n{script}\nPY")));
        assert!(told(&format!(
            "cd src && uv run python - <<'PY'\n{script}\nPY"
        )));
        assert!(told(&format!(
            "PYTHONPATH=. python3 -c \"open('src/a.py','w').write('{line}')\""
        )));
        assert!(told(&format!(
            "python3 - <<'PY'\nf = open('src/a.py', 'w', encoding='utf-8')\nf.write('{line}')\nPY"
        )));
        assert!(told(&format!("python3 - <<'PY'\nwith open('src/a.py', 'w', encoding='utf-8') as f:\n    f.write('{line}')\nPY")));
        assert!(told(&format!(
            "node -e \"require('fs').writeFileSync('src/a.py', '{line}')\""
        )));
        // One that only reads it, or writes another.
        assert!(!told(&format!(
            "cd src; python3 - <<'PY'\nprint(open('a.py').read().count('{line}'))\nPY"
        )));
        assert!(!told(&format!(
            "cd src; python3 - <<'PY'\nopen('b.py', 'w').write('{line}')\nPY"
        )));
        // A heredoc's text is not shell: its apostrophe opens no quote,
        assert!(told(&format!(
            "cat > notes.txt <<'EOF'\nit's the first\nEOF\ncat > src/a.py <<'EOF'\n{line}\nEOF"
        )));
        // and what it says of a file writes nothing to it.
        assert!(!told(&format!(
            "cat > notes.txt <<'EOF'\n{line} > src/a.py\nsed -i s/x/y/ src/a.py\nEOF"
        )));
        // A write has to be executed and name this destination.
        for command in [
            "cd docs && python3 -c \"open('a.py','w').write('total = compute(items)')\"",
            "cd src && python3 -c 'pass'\ncat > notes <<'EOF'\nopen('a.py','w').write('total = compute(items)')\nEOF",
            "node -e \"// fs.writeFileSync('src/a.py', 'total = compute(items)')\"",
            "node -e 'console.log(`Example; fs.writeFileSync(\"src/a.py\", \"total = compute(items)\")`)'",
            "node -e \"/* fs.writeFileSync('src/a.py', 'total = compute(items)') */\"",
            "cat > notes <<'EOF'\n  EOF\ntotal = compute(items) > src/a.py\nEOF",
            "printf '%s' tee src/a.py 'total = compute(items)'",
            "printf '%s' 'total = compute(items)' # > src/a.py",
        ] {
            assert!(!told(command), "{command}");
        }
        assert!(told(
            "(( n = 1 << 2 ))\necho 'total = compute(items)' > src/a.py"
        ));
        assert!(told(
            "# use <<EOF\necho 'total = compute(items)' > src/a.py"
        ));
        assert!(told(
            "cat <<-EOF\n\tEOF\necho 'total = compute(items)' > src/a.py"
        ));
        assert!(told(&format!(
            "grep -c x <<< \"$text\"\necho '{line}' > src/a.py"
        )));
    }
}
