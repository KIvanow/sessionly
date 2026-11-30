//! Which repository each worktree a session's paths are in is of.
//!
//! An agent given a worktree of its own (in its scratch directory, in the
//! checkout's `.claude/worktrees/<name>`, anywhere) edits the repository's
//! files there, and a pull request names them by their paths in the
//! repository. Which repository a worktree is of can only be read while it
//! is there: whenever a session is synced, the worktrees its paths are in
//! are read and noted in the ledger (`outcome_repos`, which outcomes notes
//! worktrees in too), by their tops, for good. Upload reads what was noted
//! and nothing on the disk, so what is sent of a session does not change
//! once a worktree is removed.
//!
//! What a worktree is is what outcomes takes it to be (`read_in`): the
//! nearest directory with a `.git` above a path, or a worktree in a
//! checkout's `.claude/worktrees` removed since. Its repository is the
//! common git directory its `.git` leads to.
//!
//! Each session is looked at once it is rebuilt, in a small part of a
//! sync's time: one not looked at then, or whose checkout is not there (a
//! drive away), is looked at on a later sync (`worktrees_read`).

use std::cell::Cell;
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::Result;

use crate::ledger::Ledger;
use crate::session::Session;

/// How long one sync's rebuilds, and then its looking at the sessions not
/// looked at yet, each look at the disk: the rest are looked at on the next.
pub const LOOKING: Duration = Duration::from_secs(3);

/// The time left for looking, spent only while looking.
pub struct Looking {
    left: Cell<Duration>,
}

impl Looking {
    pub fn new() -> Self {
        Looking {
            left: Cell::new(LOOKING),
        }
    }

    pub fn left(&self) -> bool {
        !self.left.get().is_zero()
    }

    /// What `look` returns, with its time spent.
    pub fn spend<T>(&self, look: impl FnOnce() -> T) -> T {
        let started = Instant::now();
        let found = look();
        self.left
            .set(self.left.get().saturating_sub(started.elapsed()));
        found
    }
}

/// The worktrees the session's paths are in as the disk is now, of any
/// repository, its own checkout among them: each top, and its repository's
/// common git directory. None when where it ran on this machine is not
/// there now (a drive away, a worktree removed): nothing can be said.
pub fn tops(session: &Session) -> Option<Vec<(String, String)>> {
    // A cloud session's paths are the cloud's.
    if session.runtime.is_some() {
        return Some(Vec::new());
    }
    let absolute = |path: &str| {
        Some(Path::new(path))
            .filter(|p| p.is_absolute())
            .map(crate::outcomes::lexical)
    };
    let ran_in = session
        .repo
        .as_ref()
        .and_then(|r| absolute(&r.root))
        .or_else(|| session.cwd.as_deref().and_then(absolute));
    if ran_in.as_ref().is_some_and(|dir| !dir.exists()) {
        return None;
    }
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
    // What each directory looked at is in, and each repository's top's common git directory.
    let mut read: HashMap<PathBuf, Option<(PathBuf, PathBuf)>> = HashMap::new();
    let mut commons: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
    let mut found = BTreeSet::new();
    for path in paths {
        // A path that is a worktree's top (a search in it) is in it.
        let dir = if path.is_dir() {
            path
        } else {
            match path.parent() {
                Some(dir) => dir.to_path_buf(),
                None => continue,
            }
        };
        let Some((top, of)) = read
            .entry(dir.clone())
            .or_insert_with(|| in_worktree(&dir))
            .clone()
        else {
            continue;
        };
        let common = commons
            .entry(of.clone())
            .or_insert_with(|| crate::git::named_common_dir(&of))
            .clone();
        if let Some(common) = common {
            found.insert((
                top.to_string_lossy().into_owned(),
                common.to_string_lossy().into_owned(),
            ));
        }
    }
    Some(found.into_iter().collect())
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

/// Look at the sessions not looked at since they were last rebuilt, while
/// `looking` has time: those synced before worktrees were noted, and those
/// a sync had no time for. One whose checkout is not there now (a drive
/// away, a worktree removed) is left for a sync that finds it, as is one
/// whose record can not be read.
pub fn look_at_the_rest(ledger: &mut Ledger, looking: &Looking) -> Result<()> {
    for (id, root, cwd) in ledger.worktrees_unread()? {
        if !looking.left() {
            break;
        }
        let ran_in = root.or(cwd).filter(|dir| Path::new(dir).is_absolute());
        if looking.spend(|| ran_in.is_some_and(|dir| !Path::new(&dir).exists())) {
            continue;
        }
        let Ok(Some(session)) = ledger.get_exact(&id) else {
            continue;
        };
        if let Some(tops) = looking.spend(|| tops(&session)) {
            ledger.note_worktrees(&id, &tops)?;
        }
    }
    Ok(())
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
                    path: p.join("src").join("a.rs").to_string_lossy().into_owned(),
                    writes: 1,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    fn name(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    fn repo(dir: &Path) -> String {
        name(&dir.join(".git").canonicalize().unwrap())
    }

    #[test]
    fn the_worktrees_the_paths_are_in_are_found_with_their_repositories() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        std::fs::create_dir(&main).unwrap();
        git(&main, &["init", "--quiet"]);
        git(&main, &["commit", "--quiet", "--allow-empty", "-m", "x"]);
        let add = |wt: &Path| {
            git(&main, &["worktree", "add", "--quiet", wt.to_str().unwrap()]);
            std::fs::create_dir_all(wt.join("src")).unwrap();
        };
        // In a scratch directory, in the checkout where its own layout puts
        // one, and where Claude Code does: one there, one removed since.
        let scratch = dir.path().join("scratch").join("wt");
        let nested = main.join(".worktrees").join("feat");
        let claude = main.join(".claude").join("worktrees");
        let (w, w2) = (claude.join("w"), claude.join("w2"));
        for one in [&scratch, &nested, &w, &w2] {
            add(one);
        }
        std::fs::create_dir_all(main.join("src")).unwrap();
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
        let mut want: Vec<(String, String)> = [&main, &scratch, &nested, &w, &w2]
            .map(|top| (name(top), mine.clone()))
            .into_iter()
            .chain([(name(&other), repo(&other))])
            .collect();
        want.sort();
        assert_eq!(tops(&from_main), Some(want.clone()));
        // Known only by a file in a folder removed since: the worktree it was in.
        let generated = Session {
            tool_calls: vec![ToolCall {
                file_path: Some(name(&scratch.join("generated").join("b.rs"))),
                ..Default::default()
            }],
            ..session(&main, &[])
        };
        let only = vec![(name(&main), mine.clone()), (name(&scratch), mine.clone())];
        assert_eq!(tops(&generated), Some(only));
        // From one of Claude Code's, the same.
        assert_eq!(tops(&session(&w, &all)), Some(want.clone()));
        // Where it ran not there: nothing can be said.
        assert_eq!(tops(&session(&dir.path().join("none"), &all)), None);
        let rebuilt_away = Session {
            repo: None,
            cwd: Some(name(&dir.path().join("none"))),
            ..session(&main, &all)
        };
        assert_eq!(tops(&rebuilt_away), None);
        // There, and in no repository: what its paths are in.
        let nowhere = Session {
            repo: None,
            cwd: Some(name(&loose)),
            ..session(&main, &all)
        };
        assert_eq!(tops(&nowhere), Some(want));
        // In the cloud: none of this machine's.
        let cloud = Session {
            runtime: Some(Default::default()),
            ..session(&dir.path().join("none"), &all)
        };
        assert_eq!(tops(&cloud), Some(Vec::new()));
    }

    #[test]
    fn what_is_found_is_noted_and_each_session_is_looked_at_once_rebuilt() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        std::fs::create_dir(&main).unwrap();
        git(&main, &["init", "--quiet"]);
        git(&main, &["commit", "--quiet", "--allow-empty", "-m", "x"]);
        let wt = dir.path().join("wt");
        git(&main, &["worktree", "add", "--quiet", wt.to_str().unwrap()]);
        std::fs::create_dir_all(wt.join("src")).unwrap();
        let mut ledger = Ledger::open(&dir.path().join("ledger.db")).unwrap();
        let built_from = crate::ledger::Fingerprint {
            built_with: "test".into(),
            raw_bytes: 1,
            transcript_path: None,
            transcript_bytes: 0,
        };
        let away = dir.path().join("away");
        let unread = |ledger: &Ledger| -> Vec<String> {
            let ids = ledger.worktrees_unread().unwrap();
            ids.into_iter().map(|(id, _, _)| id).collect()
        };
        let noted = |ledger: &Ledger| -> Vec<(String, String)> {
            let mut noted: Vec<_> = ledger
                .outcome_repos()
                .unwrap()
                .into_iter()
                .filter_map(|(top, n)| Some((top, n.common_dir?)))
                .collect();
            noted.sort();
            noted
        };
        let one = |id: &str, root: &Path| Session {
            session_id: id.into(),
            ..session(root, std::slice::from_ref(&wt))
        };
        ledger.upsert(&one("s", &main), &built_from, &[]).unwrap();
        // Its checkout away (a drive not there): left for when it is.
        ledger.upsert(&one("t", &away), &built_from, &[]).unwrap();
        assert_eq!(unread(&ledger), ["s", "t"]);
        look_at_the_rest(&mut ledger, &Looking::new()).unwrap();
        assert_eq!(unread(&ledger), ["t"]);
        let mine = repo(&main);
        let want = vec![(name(&main), mine.clone()), (name(&wt), mine.clone())];
        assert_eq!(noted(&ledger), want);
        // No time left: none looked at; then the drive is back.
        std::fs::create_dir(&away).unwrap();
        git(&away, &["init", "--quiet"]);
        let spent = Looking::new();
        spent.spend(|| std::thread::sleep(LOOKING));
        look_at_the_rest(&mut ledger, &spent).unwrap();
        assert_eq!(unread(&ledger), ["t"]);
        look_at_the_rest(&mut ledger, &Looking::new()).unwrap();
        assert!(unread(&ledger).is_empty());
        assert!(noted(&ledger).contains(&(name(&away), repo(&away))));

        // Rebuilt without looking (no time, or not there): looked at again later.
        ledger
            .upsert_with(&one("s", &main), &built_from, &[], None)
            .unwrap();
        assert_eq!(unread(&ledger), ["s"]);
        // Removed, and the session rebuilt: what was noted stays.
        git(&main, &["worktree", "remove", wt.to_str().unwrap()]);
        let again = one("s", &main);
        ledger
            .upsert_with(&again, &built_from, &[], tops(&again).as_deref())
            .unwrap();
        assert!(unread(&ledger).is_empty());
        assert!(noted(&ledger).contains(&(name(&wt), mine.clone())));

        // A full rebuild that leaves out a session whose rebuild failed keeps
        // it (`sync` keeps those), and what its files were in.
        ledger.retain(&["s".to_string()]).unwrap();
        assert!(noted(&ledger).contains(&(name(&wt), mine)));
        // A worktree no session held ran or wrote in is noted no more.
        assert!(!noted(&ledger).iter().any(|(top, _)| *top == name(&away)));
        ledger.retain(&[]).unwrap();
        assert!(noted(&ledger).is_empty());
    }
}
