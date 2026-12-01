//! The version of an agent's CLI as it is installed on this machine, for an
//! agent that says it neither in its session files nor to its hooks. Only
//! Grok is one: the others name their version themselves.
//!
//! Nothing is run. Of Grok's folder two things are looked at, and no other
//! path in it is named here: the few bytes of `.metadata_version`, and where
//! `bin/grok` points.
//!
//! The hooks note the version as a session starts, in a file of the
//! session's own (`note`), and a session is built with what its file says
//! (`noted`). Grok's hooks are not told anything a version could be kept in.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// Longer than any version; what is longer is not one.
const MOST: usize = 64;

/// How the part of a version after its numbers begins, where it has one
/// (`alpha.2`). What follows the numbers in a file's name and begins some
/// other way is not of the version: what it was built for, as a rule.
const BEFORE_RELEASE: &[&str] = &[
    "alpha", "beta", "rc", "pre", "preview", "dev", "nightly", "canary",
];

/// What the link to the Grok in use is called in its `bin`: `agent` is the
/// one Grok's own docs say an update moves.
const LINKS: &[&str] = &["grok", "grok.exe", "agent", "agent.exe"];

/// The version of the Grok CLI installed with `grok_home` as its folder
/// (`$GROK_HOME`, else `~/.grok`), or none where it cannot be told.
///
/// Grok writes the version it runs as to `.metadata_version` as it starts,
/// beside the docs it unpacks, however it was installed: that is all there
/// is to go by when it is a system package. Without that file, its own
/// installer and npm keep the binary under a name with its version and point
/// a link in `bin` at the one to start next (see `linked`).
///
/// Neither says which Grok calls the hook. Every Grok with this folder
/// writes the one file, and a link is moved by an update: a Grok left open
/// while a newer one is installed and started is taken for the newer one by
/// a session it starts after that. Only asking the Grok that runs would
/// tell, and nothing is run here.
pub fn grok_version(grok_home: &Path) -> Option<String> {
    let bin = grok_home.join("bin");
    written(&grok_home.join(".metadata_version"))
        .or_else(|| LINKS.iter().find_map(|name| linked(&bin.join(name))))
}

/// The version in where `link` leads, through however many links: in the
/// file's name (`grok-0.1.203-linux-x86_64`, `grok-1.0.97`) or else its
/// folder's (`versions/1.0.77/grok`). One that leads to no file is of an
/// install that is gone. No further up is looked: a folder above may be
/// named for the version of something else.
fn linked(link: &Path) -> Option<String> {
    fs::read_link(link).ok()?;
    let file = fs::canonicalize(link).ok()?;
    let named = |path: &Path| version_in_name(&path.file_name()?.to_string_lossy());
    named(&file).or_else(|| named(file.parent()?))
}

/// The version a file holds and nothing else, as `.metadata_version` does.
fn written(path: &Path) -> Option<String> {
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(MOST as u64 + 1)
        .read_to_string(&mut text)
        .ok()?;
    version(text.trim())
}

/// The first version in a name: `0.1.203` in `grok-0.1.203-linux-x86_64`,
/// `0.1.220-alpha.2` in `grok-0.1.220-alpha.2-darwin-arm64`, `1.0.97` in
/// `grok-1.0.97`. Its numbers stand apart from what is before them, and what
/// follows them is the version's only where it begins as such a part does.
fn version_in_name(name: &str) -> Option<String> {
    let name = name.strip_suffix(".exe").unwrap_or(name);
    let bytes = name.as_bytes();
    let joined =
        |at: usize| at > 0 && (bytes[at - 1].is_ascii_alphanumeric() || bytes[at - 1] == b'.');
    // Apart from what is before them, but for a `v` that is.
    let apart = |at: usize| !joined(at) || (bytes[at - 1] == b'v' && !joined(at - 1));
    let start = (0..bytes.len()).find(|&at| bytes[at].is_ascii_digit() && apart(at))?;
    // Numbers with dots between, to the last dot that has a number after it.
    let mut end = start;
    while end < bytes.len()
        && (bytes[end].is_ascii_digit()
            || (bytes[end] == b'.' && bytes.get(end + 1).is_some_and(u8::is_ascii_digit)))
    {
        end += 1;
    }
    let numbers = &name[start..end];
    let rest = &name[end..];
    // Then nothing, another part, or the file's ending.
    let ending = |rest: &str| {
        rest.strip_prefix('.')
            .is_some_and(|ending| ending.bytes().all(|b| b.is_ascii_alphabetic()))
    };
    if !(rest.is_empty() || rest.starts_with(['-', '_', '+']) || ending(rest)) {
        return None;
    }
    let before_release = rest.strip_prefix('-').and_then(|after| {
        let part = after.split('-').next().unwrap_or_default();
        let first = part.split('.').next().unwrap_or_default();
        let word = first.trim_end_matches(|c: char| c.is_ascii_digit());
        BEFORE_RELEASE
            .contains(&word.to_ascii_lowercase().as_str())
            .then_some(part)
    });
    match before_release {
        Some(part) => version(&format!("{numbers}-{part}")),
        None => version(numbers),
    }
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
/// directory of them (`dir`): the version and nothing else.
pub fn file(dir: &Path, stem: &str) -> PathBuf {
    dir.join(stem)
}

/// Keep `version` as the one a session started on, unless one is kept: a
/// session starts once, and what is noted of it later is of a later Grok.
pub fn note(file: &Path, version: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        crate::paths::create_private_dir(dir)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(file) {
        Ok(mut kept) => kept.write_all(version.as_bytes()),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(err) => Err(err),
    }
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
    fn a_name_says_its_version() {
        let cases = [
            ("grok-0.1.203-linux-x86_64", Some("0.1.203")),
            ("grok-1.0.77-darwin-arm64", Some("1.0.77")),
            ("grok-0.1.220-alpha.2-linux-x86_64", Some("0.1.220-alpha.2")),
            ("grok-1.0.77-linux-x86_64-musl", Some("1.0.77")),
            ("grok-1.0.77-windows-x86_64.exe", Some("1.0.77")),
            // as npm names it: nothing after the version
            ("grok-1.0.97", Some("1.0.97")),
            ("grok-0.1.220-alpha.4", Some("0.1.220-alpha.4")),
            ("grok-2.0.0-rc.1", Some("2.0.0-rc.1")),
            ("grok-2.0.0-rc1.exe", Some("2.0.0-rc1")),
            ("grok-2.0.0-Beta.3-win-x64", Some("2.0.0-Beta.3")),
            // What it was built for is not of the version, known or not, in any order.
            ("grok-1.0.77-aarch64-apple-darwin", Some("1.0.77")),
            (
                "grok-2.0.0-rc.1-x86_64-unknown-linux-gnu",
                Some("2.0.0-rc.1"),
            ),
            ("grok-2.0.0-386-linux", Some("2.0.0")),
            ("grok-2.0.0-plan9-riscv64", Some("2.0.0")),
            ("grok-2.0.0-rc.1-plan9-riscv64", Some("2.0.0-rc.1")),
            ("grok-1.0.77-linux-x86_64.bak", Some("1.0.77")),
            ("grok_v1.0.77", Some("1.0.77")),
            // a folder named for it
            ("1.0.77", Some("1.0.77")),
            ("v1.0.77", Some("1.0.77")),
            ("rev1.0.77", None),
            ("grok-latest", None),
            ("grok-linux-x86_64", None),
            ("grok", None),
            ("", None),
            ("grok-1.0 7-linux-x86_64", None),
            ("grok-1.0.77.tar.gz", None),
            ("grok-1-linux-x86_64", None),
            ("grok-1.0.x-linux-x86_64", None),
            ("grok-1.0.77beta-linux", None),
            ("grok-1.2.3.4.5-linux", None),
            ("node18.2", None),
        ];
        for (name, expected) in cases {
            assert_eq!(version_in_name(name).as_deref(), expected, "{name}");
        }
        let long = format!("grok-1.{}-linux-x86_64", "0".repeat(MOST));
        assert_eq!(version_in_name(&long), None);
    }

    /// `home/bin/<name>` pointing at `target`, which is there, as an install in use is.
    #[cfg(unix)]
    fn link(home: &Path, name: &str, target: &str) {
        let link = home.join("bin").join(name);
        let _ = fs::remove_file(&link);
        std::os::unix::fs::symlink(target, &link).unwrap();
        let file = home.join("bin").join(target);
        if fs::symlink_metadata(&file).is_err() {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "").unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn without_what_grok_wrote_its_version_is_where_its_link_points() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        assert_eq!(grok_version(home), None);
        fs::create_dir_all(home.join("bin")).unwrap();

        // as the installer leaves it
        link(home, "grok", "../downloads/grok-0.1.203-linux-x86_64");
        assert_eq!(grok_version(home).as_deref(), Some("0.1.203"));
        // and as npm does
        link(home, "grok", "grok-1.0.97");
        assert_eq!(grok_version(home).as_deref(), Some("1.0.97"));
        let elsewhere = home.join("downloads/grok-1.0.77-darwin-arm64");
        link(home, "grok", elsewhere.to_str().unwrap());
        assert_eq!(grok_version(home).as_deref(), Some("1.0.77"));

        // a name with no version in it, pointing at one that has
        link(home, "grok", "grok-latest");
        assert_eq!(grok_version(home), None);
        link(home, "grok-latest", "../downloads/grok-0.2.5-linux-x86_64");
        assert_eq!(grok_version(home).as_deref(), Some("0.2.5"));

        // through more links than one, to a folder named for it, by the
        // name Grok's docs give the link
        link(home, "grok-stable", "../versions/0.2.6/grok");
        link(home, "grok-latest", "grok-stable");
        assert_eq!(grok_version(home).as_deref(), Some("0.2.6"));
        fs::remove_file(home.join("bin/grok")).unwrap();
        assert_eq!(grok_version(home), None);
        link(home, "agent", "grok-latest");
        assert_eq!(grok_version(home).as_deref(), Some("0.2.6"));
        fs::remove_file(home.join("bin/agent")).unwrap();

        // The install it was of is gone: the link says nothing of what runs now.
        link(home, "grok", "../downloads/grok-0.3.0-linux-x86_64");
        fs::remove_file(home.join("downloads/grok-0.3.0-linux-x86_64")).unwrap();
        assert_eq!(grok_version(home), None);

        // not a link: nothing is run to ask it
        let _ = fs::remove_file(home.join("bin/grok"));
        fs::write(home.join("bin/grok"), "#!/bin/sh\n").unwrap();
        assert_eq!(grok_version(home), None);

        // where the name has the system's ending
        link(
            home,
            "grok.exe",
            "../downloads/grok-1.0.80-windows-x86_64.exe",
        );
        assert_eq!(grok_version(home).as_deref(), Some("1.0.80"));

        // What the Grok in use wrote of itself is gone by before any link:
        // one left by an install no longer used, or moved by an update
        // while the version before still runs.
        fs::write(home.join(".metadata_version"), "1.0.77").unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.0.77"));
        // What is no version does not stand in the link's way.
        fs::write(home.join(".metadata_version"), "latest").unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.0.80"));
    }

    #[test]
    fn it_is_what_grok_wrote_of_itself() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let file = home.join(".metadata_version");
        fs::write(&file, "1.0.77").unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.0.77"));
        fs::write(&file, " 1.0.78\n").unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.0.78"));
        fs::write(&file, "1.1.0-nightly.3+abc").unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.1.0-nightly.3+abc"));
        for not_one in [
            "",
            "latest",
            "1",
            "1.0 (abc)",
            "1.0.",
            "1.0.0-",
            &"1.".repeat(MOST),
            "{\"v\":1}",
        ] {
            fs::write(&file, not_one).unwrap();
            assert_eq!(grok_version(home), None, "{not_one}");
        }
    }

    #[test]
    fn the_version_a_session_started_on_is_kept_once() {
        let dir = tempfile::tempdir().unwrap();
        let kept = file(&dir.path().join("versions/grok"), "g1");
        assert_eq!(noted(&kept), None);
        note(&kept, "1.0.77").unwrap();
        assert_eq!(noted(&kept).as_deref(), Some("1.0.77"));
        // Gone on with after an update: it did not start on that one.
        note(&kept, "1.0.90").unwrap();
        assert_eq!(noted(&kept).as_deref(), Some("1.0.77"));
        // Whatever else the file comes to hold is no version.
        fs::write(&kept, "{}").unwrap();
        assert_eq!(noted(&kept), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!((mode(&kept), mode(kept.parent().unwrap())), (0o600, 0o700));
        }
    }
}
