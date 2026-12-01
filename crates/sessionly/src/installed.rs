//! The version of an agent's CLI as it is installed on this machine, for an
//! agent that says it neither in its session files nor to its hooks. Only
//! Grok is one: the others name their version themselves.
//!
//! Nothing is run, and of Grok's folder one file is read: `.metadata_version`.
//!
//! The hooks keep the version as a session starts, in a file of the
//! session's own (`note`), and a session is built with what its file says
//! (`noted`). Grok's hooks are not told anything a version could be kept in.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

/// Longer than any version; what is longer is not one.
const MOST: usize = 64;

/// No file that holds a version and nothing else is as long as this.
const MOST_READ: u64 = 256;

/// The version of the Grok CLI last started with `grok_home` as its folder
/// (`$GROK_HOME`, else `~/.grok`), or none where it cannot be told.
///
/// As it starts, before anyone is signed in and so before any session, Grok
/// sees to it that `.metadata_version` there is its own version: it writes
/// the file where there is none, and over one that says another version,
/// older or newer (seen with Grok 1.0.77; the file is Grok's own doing, not
/// an installer's, so it is there however Grok was installed). So a hook
/// that reads it is called by a Grok that has written it.
///
/// It is still the last Grok started, not surely the one that calls the
/// hook: every Grok with this folder writes the one file. A Grok left open
/// while a newer one is installed and started goes on as the older, and is
/// taken for the newer by what it starts after that. Only asking the Grok
/// that runs would tell, and nothing is run here.
pub fn grok_version(grok_home: &Path) -> Option<String> {
    written(&grok_home.join(".metadata_version"))
}

/// The version a file holds and nothing else, as `.metadata_version` does:
/// none for a file that holds more, or cannot be read.
fn written(path: &Path) -> Option<String> {
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(MOST_READ)
        .read_to_string(&mut text)
        .ok()?;
    // All of it was read, or it is no version: part of one may read as another.
    (text.len() < MOST_READ as usize)
        .then(|| version(text.trim()))
        .flatten()
}

/// `text` if it reads as a version: two to four numbers with dots between,
/// then, if anything, `-` and what it is before (`alpha.2`), and `+` and a build.
fn version(text: &str) -> Option<String> {
    let (rest, build) = text.split_once('+').unwrap_or((text, "0"));
    let (numbers, before_release) = rest.split_once('-').unwrap_or((rest, "0"));
    let all = |text: &str, of: fn(&str) -> bool| text.split('.').all(of);
    let number = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let word = |part: &str| {
        !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    let reads = text.len() <= MOST
        && (2..=4).contains(&numbers.split('.').count())
        && all(numbers, number)
        && all(before_release, word)
        && all(build, word);
    reads.then(|| text.to_string())
}

/// Where the versions sessions of `source` started on are kept, in Sessionly's folder.
pub fn dir(data_dir: &Path, source: &str) -> PathBuf {
    data_dir.join("agent-versions").join(source)
}

/// The file the version a session started on is kept in, in a source's
/// directory of them (`dir`): the version and nothing else. `stem` is the
/// session's, as its capture is named (`capture::file_stem`).
pub fn file(dir: &Path, stem: &str) -> PathBuf {
    dir.join(stem)
}

/// Keep `version` as the one a session started on, unless one is kept: a
/// session starts once, and what is noted of it later is of a later Grok.
///
/// The file is there whole or not at all: it is written beside itself and
/// then given its name, so a hook stopped halfway leaves no file that keeps
/// a later one from being written. One that is there and holds no version
/// (from a Sessionly that wrote it otherwise, or a disk that filled) is
/// written over.
pub fn note(file: &Path, version: &str) -> io::Result<()> {
    if noted(file).is_some() {
        return Ok(());
    }
    let Some((dir, name)) = file.parent().zip(file.file_name()) else {
        return Err(io::Error::other("a version is kept in a file in a folder"));
    };
    crate::paths::create_private_dir(dir)?;
    // A stem has no `.` in it (`capture::file_stem`), so this is no session's file.
    let mut beside = name.to_os_string();
    beside.push(format!(".{}.tmp", std::process::id()));
    let beside = dir.join(beside);
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let named = options
        .open(&beside)
        .and_then(|mut kept| kept.write_all(version.as_bytes()))
        // A link is made only where nothing has the name: two hooks of one
        // session at once keep the first's.
        .and_then(|()| match fs::hard_link(&beside, file) {
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists && noted(file).is_none() => {
                fs::rename(&beside, file)
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            // Where no link can be made (not every file system has them),
            // the name is given outright if nothing has it.
            Err(_) if fs::symlink_metadata(file).is_err() => fs::rename(&beside, file),
            linked => linked,
        });
    let _ = fs::remove_file(&beside);
    named
}

/// The version kept for a session, if one is and it reads as one. It is not
/// in the session's capture, and stays when that is deleted.
pub fn noted(file: &Path) -> Option<String> {
    written(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groks_version_is_what_it_wrote_of_itself() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        assert_eq!(grok_version(home), None);
        let file = home.join(".metadata_version");
        // as Grok 1.0.77 writes it: the version, and no line's end
        for (wrote, version) in [
            ("1.0.77", "1.0.77"),
            (" 1.0.78\n", "1.0.78"),
            ("0.1.220-alpha.2", "0.1.220-alpha.2"),
            ("1.1.0-nightly.3+abc", "1.1.0-nightly.3+abc"),
            ("3.27", "3.27"),
        ] {
            fs::write(&file, wrote).unwrap();
            assert_eq!(grok_version(home).as_deref(), Some(version), "{wrote}");
        }
        // Leading blanks are not read past into part of a version.
        fs::write(&file, " ".repeat(60) + "1.0.77").unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.0.77"));
        fs::write(&file, " ".repeat(MOST_READ as usize - 3) + "1.0.77").unwrap();
        assert_eq!(grok_version(home), None);
        for not_one in [
            "",
            "latest",
            "1",
            "v1.0.77",
            "1.0 (abc)",
            "1.0.",
            "1.0.0-",
            "1.2.3.4.5",
            &"1.".repeat(MOST),
            "{\"v\":1}",
        ] {
            fs::write(&file, not_one).unwrap();
            assert_eq!(grok_version(home), None, "{not_one}");
        }
        // No link in its `bin` is gone by: a hook is called by a Grok that
        // wrote the file, and a link says what starts next.
        fs::remove_file(&file).unwrap();
        #[cfg(unix)]
        {
            fs::create_dir_all(home.join("bin")).unwrap();
            let target = "../downloads/grok-1.0.77-linux-x86_64";
            std::os::unix::fs::symlink(target, home.join("bin/grok")).unwrap();
            assert_eq!(grok_version(home), None);
        }
    }

    #[test]
    fn the_version_a_session_started_on_is_kept_once() {
        let dir = tempfile::tempdir().unwrap();
        let versions = dir.path().join("versions/grok");
        let kept = file(&versions, "g1");
        assert_eq!(noted(&kept), None);
        note(&kept, "1.0.77").unwrap();
        assert_eq!(noted(&kept).as_deref(), Some("1.0.77"));
        // Gone on with after an update: it did not start on that one.
        note(&kept, "1.0.90").unwrap();
        assert_eq!(noted(&kept).as_deref(), Some("1.0.77"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!((mode(&kept), mode(&versions)), (0o600, 0o700));
        }

        // A file that holds no version, as a hook stopped halfway left them
        // once, does not keep one from being written.
        for left in ["", "{}"] {
            fs::write(&kept, left).unwrap();
            assert_eq!(noted(&kept), None);
            note(&kept, "1.0.90").unwrap();
            assert_eq!(noted(&kept).as_deref(), Some("1.0.90"), "{left}");
        }
        // Nothing but the sessions' files is left behind.
        let left: Vec<_> = fs::read_dir(&versions)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["g1"]);

        // What cannot be written is an error, for the hook to note.
        let folder = file(&versions, "g2");
        fs::create_dir(&folder).unwrap();
        assert!(note(&folder, "1.0.77").is_err());
        assert_eq!(noted(&folder), None);
        fs::write(dir.path().join("in-the-way"), "").unwrap();
        assert!(note(&dir.path().join("in-the-way/grok/g3"), "1.0.77").is_err());
    }
}
