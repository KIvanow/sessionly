//! Which worktrees of a session's repository its paths are in.
//!
//! An agent given a worktree of its own (in its scratch directory, in the
//! checkout's `.claude/worktrees/<name>`, anywhere) edits the repository's
//! files there, and a pull request names them by their paths in the
//! repository. Which worktree a path is in, and whose, is only to be read
//! while the worktree is there: it is read when a session is synced, and
//! kept in the ledger (`session_worktrees`) for good, so what is sent of a
//! session does not change once the worktree is removed. Upload reads what
//! was kept and nothing on the disk.
//!
//! What is looked at is where outcomes reads a session's files (`read_in`):
//! the nearest directory with a `.git` above a path, or a worktree in the
//! checkout's `.claude/worktrees` removed since. A worktree is the
//! session's repository's where its `.git` leads to the same common git
//! directory as the session's checkout does. The checkout is kept too: its
//! paths are relative to it as they always were, and a session rebuilt once
//! its checkout is gone (a worktree removed, so no repository is found for
//! it) has them so all the same.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::Result;

use crate::ledger::Ledger;
use crate::session::Session;

/// How long one sync looks at worktrees: the sessions it rebuilds, then
/// those synced before worktrees were kept. What is not looked at in it is
/// looked at on the next.
pub const LOOKING: Duration = Duration::from_secs(3);

/// A session whose checkout has not been there for this long after it ended
/// is taken to be in no worktree: it is not looked for on every sync for good.
const GIVEN_UP_AFTER: chrono::Duration = chrono::Duration::days(30);

/// What a session's paths were found in: the tops of the worktrees of its
/// repository (its own checkout's among them) and that repository's
/// common git directory. Empty for a session in no repository.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Found {
    pub repo: String,
    pub tops: BTreeSet<String>,
}

/// The worktrees of the session's repository that its paths are in as the
/// disk is now, and its own checkout. None when it has a checkout that is
/// not there now (a drive away, a worktree removed): nothing can be said.
pub fn of(session: &Session) -> Option<Found> {
    let Some(root) = session
        .repo
        .as_ref()
        .map(|r| crate::outcomes::lexical(Path::new(&r.root)))
        .filter(|root| root.is_absolute())
    else {
        return Some(Found::default());
    };
    let common = crate::git::named_common_dir(&root)?;
    let mut found = Found {
        repo: common.to_string_lossy().into_owned(),
        tops: BTreeSet::from([root.to_string_lossy().into_owned()]),
    };
    // Each once: a file is read and edited many times over.
    let paths: BTreeSet<&str> = session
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
        .collect();
    // What each directory looked at is in, and each repository's top's common git directory.
    let mut read: HashMap<PathBuf, Option<(PathBuf, PathBuf)>> = HashMap::new();
    let mut commons: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
    for path in paths {
        let path = Path::new(path);
        if !path.is_absolute() {
            continue;
        }
        let path = crate::outcomes::lexical(path);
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
            .or_insert_with(|| crate::outcomes::read_in(&dir))
            .clone()
        else {
            continue;
        };
        let same = commons
            .entry(of.clone())
            .or_insert_with(|| crate::git::named_common_dir(&of))
            .as_ref()
            == Some(&common);
        if same {
            found.tops.insert(top.to_string_lossy().into_owned());
        }
    }
    Some(found)
}

/// Look at the sessions not looked at yet, those synced before worktrees
/// were kept, until `until`: what their worktrees were is read as the disk
/// is now. One whose checkout is not there now (a drive away, a worktree
/// removed) is left for a sync that finds it, until `GIVEN_UP_AFTER`, as is
/// one whose record can not be read: neither is taken to be in no worktree.
pub fn look_at_the_rest(ledger: &mut Ledger, until: Instant) -> Result<()> {
    let now = chrono::Utc::now();
    for (id, root, ended) in ledger.worktrees_unread()? {
        if Instant::now() >= until {
            break;
        }
        let there =
            root.is_none_or(|root| crate::git::named_common_dir(Path::new(&root)).is_some());
        if !there {
            if ended.is_some_and(|ended| now - ended > GIVEN_UP_AFTER) {
                ledger.keep_worktrees(&id, &Found::default())?;
            }
            continue;
        }
        let Ok(Some(session)) = ledger.get(&id) else {
            continue;
        };
        if let Some(found) = of(&session) {
            ledger.keep_worktrees(&id, &found)?;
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

    #[test]
    fn the_worktrees_of_the_sessions_repository_are_the_ones_found() {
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
        // Another repository's, and one in no repository.
        let other = dir.path().join("other");
        std::fs::create_dir_all(other.join("src")).unwrap();
        git(&other, &["init", "--quiet"]);
        let loose = dir.path().join("loose");
        std::fs::create_dir_all(loose.join("src")).unwrap();
        let all = [&main, &scratch, &nested, &w, &w2, &other, &loose].map(|p| p.to_path_buf());
        let name = |p: &PathBuf| p.to_string_lossy().into_owned();

        let mut from_main = session(&main, &all);
        // A search of a worktree's top, and a path into one and out of it again.
        from_main.tool_calls = vec![
            ToolCall {
                file_path: Some(name(&scratch)),
                ..Default::default()
            },
            ToolCall {
                file_path: Some(format!("{}/../../loose/x.md", name(&scratch))),
                ..Default::default()
            },
        ];
        let common = main.join(".git").canonicalize().unwrap();
        let want = Some(Found {
            repo: common.to_string_lossy().into_owned(),
            tops: [&main, &scratch, &nested, &w, &w2].map(name).into(),
        });
        assert_eq!(of(&from_main), want);
        // From one of Claude Code's: the checkout is one of the others.
        assert_eq!(of(&session(&w, &all)), want);
        // A checkout that is not there says nothing; no repository, that there is none.
        assert_eq!(of(&session(&dir.path().join("none"), &all)), None);
        let nowhere = Session {
            repo: None,
            ..session(&main, &all)
        };
        assert_eq!(of(&nowhere), Some(Found::default()));
    }

    #[test]
    fn what_was_found_is_kept_and_each_session_is_looked_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        std::fs::create_dir(&main).unwrap();
        git(&main, &["init", "--quiet"]);
        git(&main, &["commit", "--quiet", "--allow-empty", "-m", "x"]);
        let (wt, wt2) = (dir.path().join("wt"), dir.path().join("wt2"));
        for one in [&wt, &wt2] {
            git(
                &main,
                &["worktree", "add", "--quiet", one.to_str().unwrap()],
            );
            std::fs::create_dir_all(one.join("src")).unwrap();
        }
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
        let names = |paths: &[&PathBuf]| -> Vec<String> {
            let mut names: Vec<String> = paths
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        };
        let one = |id: &str, root: &Path, at: &PathBuf| Session {
            session_id: id.into(),
            ..session(root, std::slice::from_ref(at))
        };
        for s in [
            one("s", &main, &wt),
            one("u", &main, &wt2),
            // its checkout away (a drive not there): left for when it is
            one("t", &away, &wt),
            // the same, long over: given up
            Session {
                ended_at: Some(chrono::Utc::now() - chrono::Duration::days(60)),
                ..one("old", &away, &wt)
            },
            // in no repository: nothing to look for
            Session {
                repo: None,
                ..one("v", &main, &wt)
            },
        ] {
            ledger.upsert(&s, &built_from, &[]).unwrap();
        }
        assert_eq!(unread(&ledger), ["old", "s", "t", "u", "v"]);
        look_at_the_rest(&mut ledger, Instant::now() + LOOKING).unwrap();
        assert_eq!(unread(&ledger), ["t"]);
        assert_eq!(ledger.worktrees_of("s").unwrap(), names(&[&main, &wt]));
        assert!(ledger.worktrees_of("old").unwrap().is_empty());
        // Out of time: none looked at; then the drive is back.
        std::fs::create_dir(&away).unwrap();
        git(&away, &["init", "--quiet"]);
        look_at_the_rest(&mut ledger, Instant::now()).unwrap();
        assert_eq!(unread(&ledger), ["t"]);
        look_at_the_rest(&mut ledger, Instant::now() + LOOKING).unwrap();
        assert!(unread(&ledger).is_empty());
        assert_eq!(ledger.worktrees_of("t").unwrap(), names(&[&away]));

        // Rebuilt where its checkout is not there now: looked at again later.
        let gone = one("x", &dir.path().join("gone"), &wt);
        ledger
            .upsert_with(&gone, &built_from, &[], of(&gone).as_ref())
            .unwrap();
        assert_eq!(unread(&ledger), ["x"]);

        // Removed, and the session synced again: what was found stays.
        git(&main, &["worktree", "remove", wt.to_str().unwrap()]);
        let again = one("s", &main, &wt);
        ledger
            .upsert_with(&again, &built_from, &[], of(&again).as_ref())
            .unwrap();
        assert_eq!(ledger.worktrees_of("s").unwrap(), names(&[&main, &wt]));

        // A fold into a session not looked at yet waits for it.
        ledger.fold_worktrees("u", "x").unwrap();
        assert_eq!(ledger.worktrees_of("u").unwrap(), names(&[&main, &wt2]));
        // Into one of its repository: its worktrees are that one's.
        assert!(ledger.remove("u", "s").unwrap());
        assert!(ledger.worktrees_of("u").unwrap().is_empty());
        assert_eq!(
            ledger.worktrees_of("s").unwrap(),
            names(&[&main, &wt, &wt2])
        );
        // Into one of another repository: they are none of its.
        assert!(ledger.remove("s", "t").unwrap());
        assert!(ledger.worktrees_of("s").unwrap().is_empty());
        assert_eq!(ledger.worktrees_of("t").unwrap(), names(&[&away]));
        // A rebuild that leaves a session out keeps what it can not read again.
        ledger.retain(&[]).unwrap();
        assert_eq!(ledger.worktrees_of("t").unwrap(), names(&[&away]));
    }
}
