//! Which worktrees of its repository a session's paths are in.
//!
//! An agent given a worktree of its own (in its scratch directory, in the
//! checkout's `.claude/worktrees/<name>`, anywhere) edits the repository's
//! files there, and a pull request names them by their paths in the
//! repository. Which repository a worktree belongs to can only be read
//! while it is there, so it is read when it surely is: as each tool's hook
//! event is captured (`capture`), from the files the tool names and those a
//! shell command changed (as `changes` saw them), but for a tool that only
//! reads. That look is in the hook, and has no time of its own: a file on a
//! mount that does not answer holds up the tool that wrote it. Where one of the
//! worktrees involved is not the repository's own checkout, they are kept
//! with that checkout beside the capture, in `worktrees/<agent>/<session>.jsonl`
//! under the data directory, and the ledger is built from it as from the
//! capture: a rebuilt ledger has it. Upload reads it from the ledger and
//! nothing on the disk, so what is sent of a session does not change once a
//! worktree is removed.
//!
//! A sync looks too, each time it builds a session (`tops`), at every
//! folder its paths are in, for one captured before this was kept, for an
//! agent whose capture names no files (OpenCode, whose plugin sends no tool
//! events) and for what read-only tools were given: what it finds is kept
//! in the same file. One whose checkout is not there then is looked at when
//! it is next rebuilt. A worktree removed before either is not known, and
//! its files keep their paths. Nothing bounds that look in time but that
//! each folder is looked at once: a path on a mount that does not answer
//! holds up the sync.
//!
//! What a worktree is is what outcomes takes it to be (`read_in`): the
//! nearest directory with a `.git` above a path, or a worktree in a
//! checkout's `.claude/worktrees` removed since. Its repository is the
//! common git directory its `.git` leads to.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::session::Session;

/// A worktree's top, as paths name it, and its repository's common git directory.
pub type Top = (String, String);

/// The file a session's worktrees are kept in, in a source's `worktrees`
/// directory: a line for each, `{"top", "repo"}`.
pub fn file(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.jsonl"))
}

/// The worktrees a session's file keeps. One that is not there keeps none.
pub fn kept(file: &Path) -> BTreeSet<Top> {
    let mut kept = BTreeSet::new();
    let _ = crate::jsonl::for_each(file, |line| {
        if let (Some(top), Some(repo)) = (line["top"].as_str(), line["repo"].as_str()) {
            kept.insert((top.to_string(), repo.to_string()));
        }
    });
    kept
}

/// Add to a session's file the worktrees not in it yet.
pub fn keep(file: &Path, tops: &BTreeSet<Top>) -> anyhow::Result<()> {
    let had = kept(file);
    let mut lines = String::new();
    for (top, repo) in tops.difference(&had) {
        lines.push_str(&json!({ "top": top, "repo": repo }).to_string());
        lines.push('\n');
    }
    if lines.is_empty() {
        return Ok(());
    }
    crate::capture::append(file, lines.as_bytes())
}

/// As a hook event is captured, once its tool is done: the worktrees that
/// it runs in and that the files its tool names (as `changes` reads them,
/// for every agent) or a shell command changed are in, as `involved` keeps
/// them. `record` is the stored envelope, with what `changes` saw.
pub fn capture(data_dir: &Path, record: &Value) {
    let done = ["posttooluse", "posttoolusefailure", "afterfileedit"];
    let hook = record["hook"].as_str().unwrap_or_default().to_lowercase();
    if !done.contains(&hook.as_str()) {
        return;
    }
    // A tool that only reads changes nothing, and is not looked at in the
    // hook, which a path on a mount that does not answer would hold up.
    let tool = record["payload"]["tool_name"].as_str().unwrap_or_default();
    if crate::changes::READ_ONLY.contains(&tool) {
        return;
    }
    let (Some(source), Some(id)) = (record["source"].as_str(), record["session_id"].as_str())
    else {
        return;
    };
    let (cwd, named) = crate::changes::named_in(&record["payload"]);
    let Some(cwd) = cwd.and_then(|cwd| absolute(&cwd.to_string_lossy())) else {
        return;
    };
    // Files, each looked for in its folder.
    let changed = crate::changes::of(record).filter_map(|(path, _, _)| absolute(path));
    let dirs: Vec<PathBuf> = named
        .iter()
        .map(|path| crate::outcomes::lexical(path))
        .chain(changed)
        .filter_map(|path| path.parent().map(Path::to_path_buf))
        .collect();
    if dirs.is_empty() {
        return;
    }
    let tops = involved(&mut Looker::default(), &cwd, dirs);
    if tops.is_empty() {
        return;
    }
    let dir = data_dir.join("worktrees").join(source);
    let at = file(&dir, &crate::capture::file_stem(Some(id)));
    if let Err(err) = keep(&at, &tops) {
        // As a capture that failed is: this is all that says whose it was.
        let line = format!("{} worktrees: {err:#}\n", chrono::Utc::now().to_rfc3339());
        let _ = crate::capture::append(&data_dir.join("raw").join("_errors.log"), line.as_bytes());
    }
}

/// What a sync that looks at a session itself finds, each time it builds
/// it (see the module's doc): as `involved` keeps them, for where it
/// ran and every path it names. None when where it ran on this machine is
/// not there now (a drive away, a worktree removed): nothing can be said yet.
pub fn tops(session: &Session, kept: &BTreeSet<Top>) -> Option<BTreeSet<Top>> {
    let Some(ran_in) = session
        .repo
        .as_ref()
        .and_then(|r| absolute(&r.root))
        .or_else(|| session.cwd.as_deref().and_then(absolute))
    else {
        return Some(BTreeSet::new());
    };
    if !ran_in.exists() {
        return None;
    }
    // Each looked for in its folder, but what a search was given, which
    // may be a folder, a worktree's top among them.
    let in_folder = |path: PathBuf| path.parent().map(Path::to_path_buf);
    let searched = |tool: &str| SEARCHES.contains(&tool);
    let dirs = session
        .files
        .iter()
        .map(|f| f.path.as_str())
        .chain(session.instruction_files.iter().map(String::as_str))
        .filter_map(absolute)
        .filter_map(in_folder)
        .chain(session.tool_calls.iter().filter_map(|c| {
            let path = absolute(c.file_path.as_deref()?)?;
            if searched(&c.tool) {
                Some(path)
            } else {
                in_folder(path)
            }
        }));
    // What is in a worktree kept already, other than a checkout (which
    // others may be inside of), says nothing new.
    let known: Vec<PathBuf> = kept
        .iter()
        .filter_map(|(top, _)| absolute(top))
        .filter(|top| linked(top))
        .collect();
    let dirs = dirs.filter(|dir| !known.iter().any(|top| dir.starts_with(top)));
    Some(involved(&mut Looker::default(), &ran_in, dirs))
}

/// The tools whose path may be a folder: what they search.
const SEARCHES: &[&str] = &["Grep", "Glob", "LS"];

/// The worktrees of the repository `at` is in that `at` and the folders
/// `dirs` are in,
/// with the repository's own checkout, where one of them is a worktree
/// other than that checkout: an agent was given one. Empty otherwise: a
/// session's paths are as they always were.
fn involved(
    look: &mut Looker,
    at: &Path,
    dirs: impl IntoIterator<Item = PathBuf>,
) -> BTreeSet<Top> {
    let Some((here, mine)) = look.worktree_of(at) else {
        return BTreeSet::new();
    };
    // Each once: many files are in one folder.
    let dirs: BTreeSet<PathBuf> = dirs.into_iter().collect();
    let mut tops: BTreeSet<PathBuf> = dirs
        .iter()
        .filter_map(|dir| look.worktree_of(dir))
        .filter(|(_, repo)| *repo == mine)
        .map(|(top, _)| top)
        .collect();
    tops.insert(here.clone());
    if !tops.iter().any(|top| linked(top)) {
        return BTreeSet::new();
    }
    // The checkout is where a session that began there ran: named as the
    // paths name it, which may be through a link.
    tops.extend(checkout_of(&mine).map(|checkout| as_written(&checkout, &here)));
    tops.iter().map(|top| (name(top), name(&mine))).collect()
}

/// Whether `top` is a worktree other than its repository's own checkout:
/// its `.git` a file naming `<repository>/worktrees/<name>` (a submodule's
/// names `<repository>/modules/<name>`), or gone since, as a worktree in a
/// checkout's `.claude/worktrees` is that outcomes knows by its place.
fn linked(top: &Path) -> bool {
    if !top.exists() {
        return true;
    }
    crate::git::named_git_dir(top)
        .is_some_and(|named| named.parent().and_then(Path::file_name) == Some("worktrees".as_ref()))
}

/// `resolved`, a path with every link followed, as paths that name `top`
/// as written name it: where what `top` is written as and what it resolves
/// to differ at the start, the start as written. On a Mac a temporary
/// directory is `/var/…`, and resolved `/private/var/…`.
fn as_written(resolved: &Path, top: &Path) -> PathBuf {
    // From the nearest of it that is there: a worktree removed since is not.
    let Some((written, real)) = top
        .ancestors()
        .find_map(|up| Some((up, up.canonicalize().ok()?)))
    else {
        return resolved.to_path_buf();
    };
    // What the two share at the end is the same; before it, the start of each.
    let (mut written, mut real) = (written.to_path_buf(), real);
    while written.file_name().is_some() && written.file_name() == real.file_name() {
        written.pop();
        real.pop();
    }
    // Only where that names the same directory: a top that is itself a
    // link says nothing of where the checkout is named from.
    resolved
        .strip_prefix(&real)
        .map(|rest| written.join(rest))
        .ok()
        .filter(|named| named.canonicalize().ok().as_deref() == Some(resolved))
        .unwrap_or_else(|| resolved.to_path_buf())
}

/// Of `tops`, those nearest at or above `path`, each with what it comes
/// with: a worktree inside another's directory is its own. More than one
/// only where one top comes more than once.
pub fn nearest<'t, T>(
    tops: impl IntoIterator<Item = (&'t Path, T)>,
    path: &Path,
) -> Vec<(&'t Path, T)> {
    let above: Vec<(&Path, T)> = tops
        .into_iter()
        .filter(|(top, _)| path.starts_with(top))
        .collect();
    let deepest = above.iter().map(|(top, _)| top.components().count()).max();
    above
        .into_iter()
        .filter(|(top, _)| Some(top.components().count()) == deepest)
        .collect()
}

/// A repository's own checkout, by its common git directory: the directory
/// that directory is the `.git` of. None for a bare one.
fn checkout_of(common: &Path) -> Option<PathBuf> {
    (common.file_name()? == ".git").then(|| common.parent().map(Path::to_path_buf))?
}

/// `path` as it is written out, where it is absolute.
pub(crate) fn absolute(path: &str) -> Option<PathBuf> {
    Some(Path::new(path))
        .filter(|p| p.is_absolute())
        .map(crate::outcomes::lexical)
}

fn name(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// What each directory looked at is in, and each repository's common git directory.
#[derive(Default)]
struct Looker {
    read: HashMap<PathBuf, Option<(PathBuf, PathBuf)>>,
    commons: HashMap<PathBuf, Option<PathBuf>>,
}

impl Looker {
    /// The top of the worktree the folder `dir` is in, and its repository's
    /// common git directory: a worktree's top is in itself, and a folder
    /// gone since is looked for as itself, for a worktree gone with it.
    fn worktree_of(&mut self, dir: &Path) -> Option<(PathBuf, PathBuf)> {
        let (top, of) = self
            .read
            .entry(dir.to_path_buf())
            .or_insert_with(|| in_worktree(dir))
            .clone()?;
        let common = self
            .commons
            .entry(of.clone())
            .or_insert_with(|| crate::git::named_common_dir(&of))
            .clone()?;
        Some((top, common))
    }
}

/// The worktree `dir` is in, and where its repository is read: as outcomes
/// reads it, or for a directory removed since in a worktree that is there
/// (a folder of generated files), as its nearest directory that is.
fn in_worktree(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    crate::outcomes::read_in(dir).or_else(|| {
        let there = dir.ancestors().find(|up| up.exists())?;
        (there != dir)
            .then(|| crate::outcomes::read_in(there))
            .flatten()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{FileTouched, Repo, ToolCall};

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}");
    }

    /// A repository at `<dir>/main`, with worktrees at each of `at`, each with a `src`.
    fn repository(dir: &Path, at: &[&PathBuf]) -> PathBuf {
        let main = dir.join("main");
        std::fs::create_dir_all(main.join("src")).unwrap();
        git(&main, &["init", "--quiet"]);
        git(&main, &["commit", "--quiet", "--allow-empty", "-m", "x"]);
        for wt in at {
            git(&main, &["worktree", "add", "--quiet", wt.to_str().unwrap()]);
            std::fs::create_dir_all(wt.join("src")).unwrap();
        }
        main
    }

    fn session(root: &Path, paths: &[PathBuf]) -> Session {
        Session {
            session_id: "s".into(),
            repo: Some(Repo {
                root: root.to_string_lossy().into_owned(),
                ..Default::default()
            }),
            files: paths
                .iter()
                .map(|p| FileTouched {
                    path: name(&p.join("src").join("a.rs")),
                    writes: 1,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    fn repo(dir: &Path) -> String {
        name(&dir.join(".git").canonicalize().unwrap())
    }

    #[test]
    fn a_sync_finds_the_worktrees_of_the_sessions_repository_its_paths_are_in() {
        let dir = tempfile::tempdir().unwrap();
        // In a scratch directory, in the checkout where its own layout puts
        // one, and where Claude Code does: one there, one removed since.
        let scratch = dir.path().join("scratch").join("wt");
        let main = dir.path().join("main");
        let nested = main.join(".worktrees").join("feat");
        let claude = main.join(".claude").join("worktrees");
        let (w, w2) = (claude.join("w"), claude.join("w2"));
        repository(dir.path(), &[&scratch, &nested, &w, &w2]);
        git(&main, &["worktree", "remove", w2.to_str().unwrap()]);
        // Another repository, and a directory in none.
        let other = dir.path().join("other");
        std::fs::create_dir_all(other.join("src")).unwrap();
        git(&other, &["init", "--quiet"]);
        let loose = dir.path().join("loose");
        std::fs::create_dir_all(loose.join("src")).unwrap();
        let all = [&main, &scratch, &nested, &w, &w2, &other, &loose].map(|p| p.to_path_buf());

        let mut from_main = session(&main, &all);
        from_main.tool_calls = [
            // a search of a worktree's top, a path into one and out of it
            // again, and a file in a folder removed since
            name(&scratch),
            format!("{}/../../loose/x.md", name(&scratch)),
            name(&scratch.join("generated").join("b.rs")),
        ]
        .map(|path| ToolCall {
            file_path: Some(path),
            ..Default::default()
        })
        .to_vec();
        let mine = repo(&main);
        let want: BTreeSet<Top> = [&main, &scratch, &nested, &w, &w2]
            .map(|top| (name(top), mine.clone()))
            .into();
        assert_eq!(tops(&from_main, &BTreeSet::new()), Some(want.clone()));
        // From one of Claude Code's, the same.
        assert_eq!(
            tops(&session(&w, &all), &BTreeSet::new()),
            Some(want.clone())
        );
        // Where it ran not there: nothing can be said yet.
        assert_eq!(
            tops(&session(&dir.path().join("none"), &all), &BTreeSet::new()),
            None
        );
        let away = Session {
            repo: None,
            cwd: Some(name(&dir.path().join("none"))),
            ..session(&main, &all)
        };
        assert_eq!(tops(&away, &BTreeSet::new()), None);
        // There, and in no repository: none.
        let nowhere = Session {
            repo: None,
            cwd: Some(name(&loose)),
            ..session(&main, &all)
        };
        assert_eq!(tops(&nowhere, &BTreeSet::new()), Some(BTreeSet::new()));
        // Only one of Claude Code's removed since: known by its place.
        let removed_only = session(&main, &[main.clone(), w2.clone()]);
        let both: BTreeSet<Top> = [(name(&main), mine.clone()), (name(&w2), mine.clone())].into();
        assert_eq!(tops(&removed_only, &BTreeSet::new()), Some(both));
        // A search's path is a folder, a worktree's top among them; any
        // other tool's is a file, looked for in its folder.
        let call = |tool: &str, path: &Path| ToolCall {
            tool: tool.into(),
            file_path: Some(name(path)),
            ..Default::default()
        };
        let searched = Session {
            tool_calls: vec![call("Grep", &scratch)],
            ..session(&main, &[])
        };
        let main_and_scratch: BTreeSet<Top> =
            [(name(&main), mine.clone()), (name(&scratch), mine.clone())].into();
        assert_eq!(
            tops(&searched, &BTreeSet::new()),
            Some(main_and_scratch.clone())
        );
        let read = Session {
            tool_calls: vec![call("Read", &scratch.join("src").join("a.rs"))],
            ..session(&main, &[])
        };
        assert_eq!(tops(&read, &BTreeSet::new()), Some(main_and_scratch));
        let edited_top = Session {
            tool_calls: vec![call("Edit", &scratch)],
            ..session(&main, &[])
        };
        assert_eq!(tops(&edited_top, &BTreeSet::new()), Some(BTreeSet::new()));
        // What is in a worktree kept already says nothing new.
        let in_wt = session(&main, std::slice::from_ref(&scratch));
        let kept_wt: BTreeSet<Top> = [(name(&scratch), mine.clone())].into();
        assert_eq!(tops(&in_wt, &kept_wt), Some(BTreeSet::new()));
        // Run in one of Claude Code's removed since: that one.
        let mut look = Looker::default();
        let found = involved(&mut look, &w2, [scratch.join("src").join("a.rs")]);
        let want_w2: BTreeSet<Top> = [&main, &scratch, &w2]
            .map(|top| (name(top), mine.clone()))
            .into();
        assert_eq!(found, want_w2);
        // In the checkout only, with no worktree of its own: nothing kept.
        assert_eq!(
            tops(
                &session(&main, &[main.clone(), other.clone()]),
                &BTreeSet::new()
            ),
            Some(BTreeSet::new())
        );
    }

    #[test]
    fn a_capture_keeps_the_worktrees_its_tools_paths_are_in() {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().join("wt");
        let main = repository(dir.path(), &[&wt]);
        let other = dir.path().join("other");
        std::fs::create_dir_all(other.join("src")).unwrap();
        git(&other, &["init", "--quiet"]);
        let mine = repo(&main);
        let both: BTreeSet<Top> = [(name(&main), mine.clone()), (name(&wt), mine.clone())].into();
        let at = |data: &Path| file(&data.join("worktrees").join("codex"), "s1");
        // Each as a payload of its own, kept in a data directory of its own.
        let captured = |payload: Value| {
            let data = tempfile::tempdir_in(dir.path()).unwrap().keep();
            let record = json!({ "source": "codex", "session_id": "s/1", "hook": "PostToolUse", "payload": payload });
            capture(&data, &record);
            kept(&at(&data))
        };
        let edit = |cwd: &Path, path: &Path| json!({ "cwd": name(cwd), "tool_name": "Edit", "tool_input": { "file_path": name(path) } });
        let a_rs = |root: &Path| root.join("src").join("a.rs");
        // In the checkout, or in another repository: nothing to keep.
        assert_eq!(captured(edit(&main, &a_rs(&main))), BTreeSet::new());
        assert_eq!(captured(edit(&main, &a_rs(&other))), BTreeSet::new());
        // In a worktree of its own: that one, and the one it runs in.
        assert_eq!(captured(edit(&main, &a_rs(&wt))), both);
        // Running in the worktree it was given, at work there: that one, and
        // the checkout, where a session that began there ran.
        assert_eq!(captured(edit(&wt, &a_rs(&wt))), both);
        // Before its tool ran: nothing yet.
        let data = dir.path().join("before");
        let record = json!({ "source": "codex", "session_id": "s/1", "hook": "PreToolUse",
                             "payload": edit(&main, &a_rs(&wt)) });
        capture(&data, &record);
        assert_eq!(kept(&at(&data)), BTreeSet::new());
        // What a shell command changed there, as `changes` saw it.
        let data = dir.path().join("shell");
        let record = json!({ "source": "codex", "session_id": "s/1", "hook": "PostToolUse",
                             "payload": { "cwd": name(&main), "tool_name": "Bash",
                                          "tool_input": { "command": "cd ../wt && sed -i s/a/b/ src/a.rs" } },
                             "changes": [{ "path": name(&a_rs(&wt)), "status": "M", "lines": [] }] });
        capture(&data, &record);
        assert_eq!(kept(&at(&data)), both);
        // A tool that only reads is not looked at in the hook: a sync's look
        // has its paths.
        let searched = json!({ "cwd": name(&wt), "tool_name": "Grep",
                               "tool_input": { "pattern": "x", "path": name(&main) } });
        assert_eq!(captured(searched), BTreeSet::new());
        // Codex's patch, its files relative to where it runs.
        let patch = "*** Begin Patch\n*** Update File: ../wt/src/a.rs\n*** End Patch";
        let patched = json!({ "cwd": name(&main), "tool_name": "apply_patch",
                              "tool_input": { "command": patch } });
        assert_eq!(captured(patched), both);
        // A patch written into a file is no patch applied.
        let written = json!({ "cwd": name(&main), "tool_name": "Write",
                              "tool_input": { "file_path": name(&a_rs(&main)), "content": patch } });
        assert_eq!(captured(written), BTreeSet::new());
        // Cursor's: the file and where it runs named its own way.
        let cursor = json!({ "workspace_roots": [name(&main)], "file_path": name(&a_rs(&wt)) });
        assert_eq!(captured(cursor), both);
        // Again: kept once.
        let data = dir.path().join("again");
        for _ in 0..2 {
            let record = json!({ "source": "codex", "session_id": "s/1", "hook": "PostToolUse",
                                 "payload": edit(&main, &a_rs(&wt)) });
            capture(&data, &record);
        }
        let lines = std::fs::read_to_string(at(&data)).unwrap();
        assert_eq!(lines.lines().count(), 2);
    }

    #[test]
    fn a_sessions_file_keeps_each_worktree_once() {
        let dir = tempfile::tempdir().unwrap();
        let at = file(dir.path(), "s");
        assert_eq!(kept(&at), BTreeSet::new());
        let one: BTreeSet<Top> = [("/r/wt".to_string(), "/r/main/.git".to_string())].into();
        keep(&at, &one).unwrap();
        keep(&at, &one).unwrap();
        assert_eq!(kept(&at), one);
        assert_eq!(std::fs::read_to_string(&at).unwrap().lines().count(), 1);
    }

    #[test]
    fn a_linked_worktree_is_told_from_a_checkout_and_a_submodule() {
        let dir = tempfile::tempdir().unwrap();
        let with = |name: &str, git: Option<&str>| {
            let top = dir.path().join(name);
            std::fs::create_dir(&top).unwrap();
            match git {
                Some(text) => std::fs::write(top.join(".git"), text).unwrap(),
                None => std::fs::create_dir(top.join(".git")).unwrap(),
            }
            top
        };
        assert!(linked(&with(
            "wt",
            Some("gitdir: /r/main/.git/worktrees/wt\n")
        )));
        assert!(!linked(&with(
            "sub",
            Some("gitdir: ../main/.git/modules/sub\n")
        )));
        assert!(!linked(&with("main", None)));
        // Gone since: one outcomes knows by its place.
        assert!(linked(&dir.path().join("removed")));
    }

    #[test]
    #[cfg(unix)]
    fn a_checkout_reached_through_a_link_is_named_as_its_paths_name_it() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir(&real).unwrap();
        repository(&real, &[&real.join("wt")]);
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let (main, wt) = (link.join("main"), link.join("wt"));
        let data = dir.path().join("data");
        let payload = json!({ "cwd": name(&main), "tool_name": "Edit",
                              "tool_input": { "file_path": name(&wt.join("src").join("a.rs")) } });
        let record = json!({ "source": "codex", "session_id": "s", "hook": "PostToolUse", "payload": payload });
        capture(&data, &record);
        let tops: Vec<String> = kept(&file(&data.join("worktrees").join("codex"), "s"))
            .into_iter()
            .map(|(top, _)| top)
            .collect();
        assert_eq!(tops, [name(&main), name(&wt)]);
        // Run in a worktree of Claude Code's removed since: the same.
        let removed = main.join(".claude").join("worktrees").join("gone");
        let payload = json!({ "cwd": name(&removed), "tool_name": "Edit",
                              "tool_input": { "file_path": name(&wt.join("src").join("b.rs")) } });
        let record = json!({ "source": "codex", "session_id": "r", "hook": "PostToolUse", "payload": payload });
        capture(&data, &record);
        let tops: BTreeSet<String> = kept(&file(&data.join("worktrees").join("codex"), "r"))
            .into_iter()
            .map(|(top, _)| top)
            .collect();
        assert_eq!(tops, [name(&main), name(&removed), name(&wt)].into());
        // A worktree's top that is itself a link, of the same name, says
        // nothing of where the checkout is named from (`elsewhere/main` is
        // no checkout): it is named as its repository has it.
        std::fs::create_dir(dir.path().join("elsewhere")).unwrap();
        let linked_wt = dir.path().join("elsewhere").join("wt");
        std::os::unix::fs::symlink(real.join("wt"), &linked_wt).unwrap();
        let payload = json!({ "cwd": name(&linked_wt), "tool_name": "Edit",
                              "tool_input": { "file_path": name(&linked_wt.join("src").join("a.rs")) } });
        let record = json!({ "source": "codex", "session_id": "t", "hook": "PostToolUse", "payload": payload });
        capture(&data, &record);
        let tops: BTreeSet<String> = kept(&file(&data.join("worktrees").join("codex"), "t"))
            .into_iter()
            .map(|(top, _)| top)
            .collect();
        let checkout = real.join("main").canonicalize().unwrap();
        assert_eq!(tops, [name(&linked_wt), name(&checkout)].into());
    }
}
