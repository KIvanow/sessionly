//! Which other worktrees of its repository a session's paths are in.
//!
//! An agent given a worktree of its own (in its scratch directory, in the
//! checkout's `.claude/worktrees/<name>`, anywhere) edits the repository's
//! files there, and a pull request names them by their paths in the
//! repository. Which repository a worktree belongs to can only be read
//! while it is there, so it is read when it surely is: as each hook event
//! is captured (`capture`). What is found is kept beside the capture, in
//! `worktrees/<agent>/<session>.jsonl` under the data directory, and the
//! ledger is built from it as from the capture: a rebuilt ledger has it.
//! Upload reads it from the ledger and nothing on the disk, so what is sent
//! of a session does not change once a worktree is removed.
//!
//! A session captured before this was kept, or a path no hook event named
//! (one a shell command changed), is looked for once, when a sync first
//! builds the session (`tops`), and that it was is kept in the same file.
//! One whose checkout is not there then is looked for when it is next
//! rebuilt. A worktree removed before either is not known, and its files
//! keep their paths.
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
/// directory: a line for each worktree, `{"top", "repo"}`, and `{"looked":
/// true}` once a sync has looked at the session's paths itself.
pub fn file(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.jsonl"))
}

/// What a session's file says: the worktrees, and whether a sync looked.
#[derive(Debug, Default, PartialEq)]
pub struct Kept {
    pub tops: BTreeSet<Top>,
    pub looked: bool,
}

/// Read a session's file. One that is not there keeps nothing.
pub fn kept(file: &Path) -> Kept {
    let mut kept = Kept::default();
    let _ = crate::jsonl::for_each(file, |line| {
        if line["looked"] == true {
            kept.looked = true;
        }
        if let (Some(top), Some(repo)) = (line["top"].as_str(), line["repo"].as_str()) {
            kept.tops.insert((top.to_string(), repo.to_string()));
        }
    });
    kept
}

/// Add to a session's file the worktrees not in it yet, and with `looked`
/// that a sync looked.
pub fn keep(file: &Path, tops: &BTreeSet<Top>, looked: bool) -> anyhow::Result<()> {
    let had = kept(file);
    let mut lines = String::new();
    for (top, repo) in tops.difference(&had.tops) {
        lines.push_str(&json!({ "top": top, "repo": repo }).to_string());
        lines.push('\n');
    }
    if looked && !had.looked {
        lines.push_str("{\"looked\":true}\n");
    }
    if lines.is_empty() {
        return Ok(());
    }
    crate::capture::append(file, lines.as_bytes())
}

/// As a hook event is captured: the worktrees of the repository it runs in
/// that it runs in and that the files its tool names are in (as `changes`
/// reads them, for every agent), kept where one of them is a worktree
/// other than the repository's own checkout: the agent was given one.
/// `record` is the stored envelope.
pub fn capture(data_dir: &Path, record: &Value) {
    let (cwd, named) = crate::changes::named_in(&record["payload"]);
    let Some(cwd) = cwd.and_then(|cwd| absolute(&cwd.to_string_lossy())) else {
        return;
    };
    if named.is_empty() {
        return;
    }
    let mut look = Looker::default();
    let Some((here, mine)) = look.worktree_of(&cwd) else {
        return;
    };
    let tops: BTreeSet<(PathBuf, PathBuf)> = named
        .iter()
        .map(|path| crate::outcomes::lexical(path))
        .filter_map(|path| look.worktree_of(&path))
        .chain([(here, mine.clone())])
        .filter(|(_, repo)| *repo == mine)
        .collect();
    // A linked worktree's `.git` is a file; the checkout's is a directory.
    if !tops.iter().any(|(top, _)| top.join(".git").is_file()) {
        return;
    }
    let (Some(source), Some(id)) = (record["source"].as_str(), record["session_id"].as_str())
    else {
        return;
    };
    let tops = tops
        .iter()
        .map(|(top, repo)| (name(top), name(repo)))
        .collect();
    let dir = data_dir.join("worktrees").join(source);
    let _ = keep(
        &file(&dir, &crate::capture::file_stem(Some(id))),
        &tops,
        false,
    );
}

/// The worktrees of the session's repository its paths are in as the disk
/// is now, its own checkout among them. None when where it ran on this
/// machine is not there now (a drive away, a worktree removed): nothing can
/// be said yet.
pub fn tops(session: &Session) -> Option<BTreeSet<Top>> {
    // A cloud session's paths are the cloud's.
    if session.runtime.is_some() {
        return Some(BTreeSet::new());
    }
    let ran_in = session
        .repo
        .as_ref()
        .and_then(|r| absolute(&r.root))
        .or_else(|| session.cwd.as_deref().and_then(absolute));
    if ran_in.as_ref().is_some_and(|dir| !dir.exists()) {
        return None;
    }
    let mut look = Looker::default();
    // Its repository: the one it ran in. In none, there is nothing to keep.
    let Some((_, mine)) = ran_in.as_deref().and_then(|dir| look.worktree_of(dir)) else {
        return Some(BTreeSet::new());
    };
    // Each once: a file is read and edited many times over.
    let paths: BTreeSet<PathBuf> = session
        .files
        .iter()
        .map(|f| f.path.as_str())
        .chain(
            session
                .tool_calls
                .iter()
                .filter_map(|c| c.file_path.as_deref()),
        )
        .chain(session.instruction_files.iter().map(String::as_str))
        .filter_map(absolute)
        .chain(ran_in)
        .collect();
    Some(
        paths
            .iter()
            .filter_map(|path| look.worktree_of(path))
            .filter(|(_, repo)| *repo == mine)
            .map(|(top, repo)| (name(&top), name(&repo)))
            .collect(),
    )
}

/// `path` as it is written out, where it is absolute.
fn absolute(path: &str) -> Option<PathBuf> {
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
    /// The top of the worktree `path` is in, and its repository's common
    /// git directory. A path that is a worktree's top (a search in it) is in it.
    fn worktree_of(&mut self, path: &Path) -> Option<(PathBuf, PathBuf)> {
        let dir = if path.is_dir() {
            path.to_path_buf()
        } else {
            path.parent()?.to_path_buf()
        };
        let (top, of) = self
            .read
            .entry(dir.clone())
            .or_insert_with(|| in_worktree(&dir))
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
        assert_eq!(tops(&from_main), Some(want.clone()));
        // From one of Claude Code's, the same.
        assert_eq!(tops(&session(&w, &all)), Some(want.clone()));
        // Where it ran not there: nothing can be said yet.
        assert_eq!(tops(&session(&dir.path().join("none"), &all)), None);
        let away = Session {
            repo: None,
            cwd: Some(name(&dir.path().join("none"))),
            ..session(&main, &all)
        };
        assert_eq!(tops(&away), None);
        // There, and in no repository: none.
        let nowhere = Session {
            repo: None,
            cwd: Some(name(&loose)),
            ..session(&main, &all)
        };
        assert_eq!(tops(&nowhere), Some(BTreeSet::new()));
        // In the cloud: none of this machine's.
        let cloud = Session {
            runtime: Some(Default::default()),
            ..session(&dir.path().join("none"), &all)
        };
        assert_eq!(tops(&cloud), Some(BTreeSet::new()));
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
        let only_wt: BTreeSet<Top> = [(name(&wt), mine.clone())].into();
        let at = |data: &Path| file(&data.join("worktrees").join("codex"), "s1");
        // Each as a payload of its own, kept in a data directory of its own.
        let captured = |payload: Value| {
            let data = tempfile::tempdir_in(dir.path()).unwrap().keep();
            let record = json!({ "source": "codex", "session_id": "s/1", "payload": payload });
            capture(&data, &record);
            kept(&at(&data))
        };
        let edit = |cwd: &Path, path: &Path| json!({ "cwd": name(cwd), "tool_name": "Edit", "tool_input": { "file_path": name(path) } });
        let a_rs = |root: &Path| root.join("src").join("a.rs");
        // In the checkout, or in another repository: nothing to keep.
        assert_eq!(captured(edit(&main, &a_rs(&main))), Kept::default());
        assert_eq!(captured(edit(&main, &a_rs(&other))), Kept::default());
        // In a worktree of its own: that one, and the one it runs in.
        assert_eq!(captured(edit(&main, &a_rs(&wt))).tops, both);
        // Running in the worktree it was given, at work there.
        assert_eq!(captured(edit(&wt, &a_rs(&wt))).tops, only_wt);
        // A search of one from the other side.
        let searched = json!({ "cwd": name(&wt), "tool_name": "Grep",
                               "tool_input": { "pattern": "x", "path": name(&main) } });
        assert_eq!(captured(searched).tops, both);
        // Codex's patch, its files relative to where it runs.
        let patch = "*** Begin Patch\n*** Update File: ../wt/src/a.rs\n*** End Patch";
        let patched = json!({ "cwd": name(&main), "tool_name": "apply_patch",
                              "tool_input": { "command": patch } });
        assert_eq!(captured(patched).tops, both);
        // A patch written into a file is no patch applied.
        let written = json!({ "cwd": name(&main), "tool_name": "Write",
                              "tool_input": { "file_path": name(&a_rs(&main)), "content": patch } });
        assert_eq!(captured(written), Kept::default());
        // Cursor's: the file and where it runs named its own way.
        let cursor = json!({ "workspace_roots": [name(&main)], "file_path": name(&a_rs(&wt)) });
        assert_eq!(captured(cursor).tops, both);
        // Again: kept once.
        let data = dir.path().join("again");
        for _ in 0..2 {
            let record = json!({ "source": "codex", "session_id": "s/1", "payload": edit(&main, &a_rs(&wt)) });
            capture(&data, &record);
        }
        let lines = std::fs::read_to_string(at(&data)).unwrap();
        assert_eq!(lines.lines().count(), 2);
    }

    #[test]
    fn a_sessions_file_keeps_each_worktree_once_and_that_a_sync_looked() {
        let dir = tempfile::tempdir().unwrap();
        let at = file(dir.path(), "s");
        assert_eq!(kept(&at), Kept::default());
        let one: BTreeSet<Top> = [("/r/wt".to_string(), "/r/main/.git".to_string())].into();
        keep(&at, &one, false).unwrap();
        keep(&at, &one, true).unwrap();
        keep(&at, &one, true).unwrap();
        assert_eq!(
            kept(&at),
            Kept {
                tops: one,
                looked: true
            }
        );
        assert_eq!(std::fs::read_to_string(&at).unwrap().lines().count(), 2);
    }
}
