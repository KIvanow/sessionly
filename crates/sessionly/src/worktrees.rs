//! Which other worktrees of a session's repository its paths are in.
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
//! directory as the session's checkout does. The checkout itself is not
//! kept: its paths are relative to it as they always were.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use anyhow::Result;

use crate::ledger::Ledger;
use crate::session::Session;

/// The tops of the worktrees of the session's repository, other than its
/// own checkout, that its paths are in as the disk is now.
pub fn of(session: &Session) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    let Some(root) = session
        .repo
        .as_ref()
        .map(|r| crate::outcomes::lexical(Path::new(&r.root)))
        .filter(|root| root.is_absolute())
    else {
        return found;
    };
    let Some(common) = crate::git::named_common_dir(&root) else {
        return found;
    };
    let paths = session
        .files
        .iter()
        .map(|f| f.path.as_str())
        .chain(
            session
                .tool_calls
                .iter()
                .filter_map(|c| c.file_path.as_deref()),
        )
        .chain(session.instruction_files.iter().map(String::as_str));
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
        if top == root {
            continue;
        }
        let same = commons
            .entry(of.clone())
            .or_insert_with(|| crate::git::named_common_dir(&of))
            .as_ref()
            == Some(&common);
        if same {
            found.insert(top.to_string_lossy().into_owned());
        }
    }
    found
}

/// Look at every session not looked at yet: those synced before worktrees
/// were kept. What their worktrees were is read as the disk is now.
pub fn look_at_the_rest(ledger: &mut Ledger) -> Result<()> {
    for id in ledger.worktrees_unread()? {
        let Some(session) = ledger.get(&id)? else {
            continue;
        };
        ledger.keep_worktrees(&id, &of(&session))?;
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
        let want: BTreeSet<String> = [&scratch, &nested, &w, &w2].map(name).into();
        assert_eq!(of(&from_main), want);
        // From one of Claude Code's: the checkout is one of the others.
        let want: BTreeSet<String> = [&main, &scratch, &nested, &w2].map(name).into();
        assert_eq!(of(&session(&w, &all)), want);
        // A session in no repository that is there has none.
        assert!(of(&session(&dir.path().join("none"), &all)).is_empty());
    }

    #[test]
    fn what_was_found_is_kept_and_each_session_is_looked_at_once() {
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
        ledger
            .upsert(&session(&main, std::slice::from_ref(&wt)), &built_from, &[])
            .unwrap();
        assert_eq!(ledger.worktrees_unread().unwrap(), ["s"]);
        look_at_the_rest(&mut ledger).unwrap();
        assert!(ledger.worktrees_unread().unwrap().is_empty());
        let kept = vec![wt.to_string_lossy().into_owned()];
        assert_eq!(ledger.worktrees_of("s").unwrap(), kept);
        // Removed, and the session synced again: what was found stays.
        git(&main, &["worktree", "remove", wt.to_str().unwrap()]);
        let again = session(&main, std::slice::from_ref(&wt));
        ledger.upsert(&again, &built_from, &[]).unwrap();
        ledger.keep_worktrees("s", &of(&again)).unwrap();
        assert_eq!(ledger.worktrees_of("s").unwrap(), kept);
    }
}
