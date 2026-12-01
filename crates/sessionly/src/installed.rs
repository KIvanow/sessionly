//! The version of an agent's CLI as it is installed on this machine, for an
//! agent that says it neither in its session files nor to its hooks. Only
//! Grok is one: the others name their version themselves.
//!
//! Nothing is run. Of Grok's folder two things are looked at, and no other
//! path in it is named here: where `bin/grok` points, and the few bytes of
//! `.metadata_version`.

use std::fs;
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;
use std::time::SystemTime;

/// Longer than any version; what is longer is not one.
const MOST: usize = 64;

/// What a binary's name says it was built for, after its version: a system
/// or a processor, whichever comes first (`linux-x86_64`, `aarch64-apple-darwin`).
const PLATFORMS: &[&str] = &[
    "linux", "darwin", "macos", "apple", "windows", "win32", "pc", "unknown", "freebsd", "x86_64",
    "amd64", "x64", "aarch64", "arm64", "armv7", "i686",
];

/// How the part of a version after its numbers begins, where it has one. A
/// name whose platform is none of `PLATFORMS` is told from a version by this.
const BEFORE_RELEASE: &[&str] = &[
    "alpha", "beta", "rc", "pre", "preview", "dev", "nightly", "canary",
];

/// The version of the Grok CLI installed with `grok_home` as its folder
/// (`$GROK_HOME`, else `~/.grok`), or none where it cannot be told.
///
/// Its own installer and npm keep the binary under a name with its version
/// (`grok-<version>-<platform>`, `grok-<version>`) and point `bin/grok` at
/// the one in use. Grok itself writes the version it last started as to
/// `.metadata_version`, beside the docs it unpacks, which is all there is to
/// go by when it is a system package. Where the two differ, the one written
/// last is right: a link left behind by an install no longer used is older
/// than what the Grok in use wrote, and a link just moved to a new version is
/// newer than what the one before it wrote.
pub fn grok_version(grok_home: &Path) -> Option<String> {
    let bin = grok_home.join("bin");
    let linked = ["grok", "grok.exe"]
        .iter()
        .find_map(|name| linked(&bin.join(name)));
    let written = written(&grok_home.join(".metadata_version"));
    match (linked, written) {
        (Some((link, moved)), Some((file, wrote))) => Some(if wrote > moved { file } else { link }),
        (one, other) => one.or(other).map(|(version, _)| version),
    }
}

/// The version in the name of the file `link` points at, and when the link
/// was made. A link to a name with no version in it (`grok-latest`) is
/// followed once more. One that leads to no file is of an install that is gone.
fn linked(link: &Path) -> Option<(String, SystemTime)> {
    let target = fs::read_link(link).ok()?;
    fs::metadata(link).ok()?;
    let named = |path: &Path| version_from_binary_name(&path.file_name()?.to_string_lossy());
    let version = named(&target).or_else(|| {
        let alias = link.parent()?.join(&target);
        named(&fs::read_link(alias).ok()?)
    })?;
    Some((version, fs::symlink_metadata(link).ok()?.modified().ok()?))
}

/// The version a file holds and nothing else, as `.metadata_version` does,
/// and when it was written.
fn written(path: &Path) -> Option<(String, SystemTime)> {
    let file = fs::File::open(path).ok()?;
    let at = file.metadata().ok()?.modified().ok()?;
    let mut text = String::new();
    file.take(MOST as u64 + 1).read_to_string(&mut text).ok()?;
    Some((version(text.trim())?, at))
}

/// `grok-0.1.203-linux-x86_64` is `0.1.203`, `grok-0.1.220-alpha.2-darwin-arm64`
/// is `0.1.220-alpha.2`, and `grok-1.0.97`, as npm names it, is `1.0.97`: the
/// version is what comes before the platform, or all of it where there is
/// none. What is left of a platform this does not know is no version.
fn version_from_binary_name(name: &str) -> Option<String> {
    let rest = name.strip_prefix("grok-")?;
    let rest = rest.strip_suffix(".exe").unwrap_or(rest);
    let parts: Vec<&str> = rest.split('-').collect();
    let platform = parts
        .iter()
        .position(|part| PLATFORMS.contains(part))
        .unwrap_or(parts.len());
    // Its numbers, and at most what it is before: more is of a platform not known.
    let known = match parts[..platform] {
        [_] => true,
        [_, before_release] => {
            let first = before_release.split('.').next().unwrap_or_default();
            let word = first.trim_end_matches(|c: char| c.is_ascii_digit());
            word.is_empty() || BEFORE_RELEASE.contains(&word.to_ascii_lowercase().as_str())
        }
        _ => false,
    };
    version(&parts[..platform].join("-")).filter(|_| known)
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

/// The version the hooks noted with the first event of a session's capture
/// (see `capture`): the one it started on. A capture whose first event has
/// none, as one begun by a Sessionly from before it was noted, says nothing
/// of the version, whatever a later event has: a session gone on with after
/// Grok was updated did not start on that one.
///
/// Only the first line is read. A capture that cannot be read is an error,
/// so that the session is built again when it can.
pub fn noted(capture: &Path) -> io::Result<Option<String>> {
    let mut first = Vec::new();
    BufReader::new(crate::jsonl::open(capture)?).read_until(b'\n', &mut first)?;
    let record: serde_json::Value = serde_json::from_slice(&first).unwrap_or_default();
    Ok(record["agent_version"].as_str().and_then(version))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_binary_s_name_says_its_version() {
        let cases = [
            ("grok-0.1.203-linux-x86_64", Some("0.1.203")),
            ("grok-1.0.77-darwin-arm64", Some("1.0.77")),
            ("grok-0.1.220-alpha.2-linux-x86_64", Some("0.1.220-alpha.2")),
            ("grok-1.0.77-linux-x86_64-musl", Some("1.0.77")),
            ("grok-1.0.77-windows-x86_64.exe", Some("1.0.77")),
            // as npm names it: no platform
            ("grok-1.0.97", Some("1.0.97")),
            ("grok-0.1.220-alpha.4", Some("0.1.220-alpha.4")),
            ("grok-2.0.0-rc.1", Some("2.0.0-rc.1")),
            ("grok-2.0.0-rc1", Some("2.0.0-rc1")),
            ("grok-2.0.0-20261201", Some("2.0.0-20261201")),
            // the processor before the system
            ("grok-1.0.77-aarch64-apple-darwin", Some("1.0.77")),
            ("grok-1.0.77-arm64-darwin", Some("1.0.77")),
            ("grok-1.0.77-amd64-linux", Some("1.0.77")),
            (
                "grok-2.0.0-rc.1-x86_64-unknown-linux-gnu",
                Some("2.0.0-rc.1"),
            ),
            ("grok-2.0.0-freebsd-aarch64-musl", Some("2.0.0")),
            // A platform this knows no part of is not taken for the version's end.
            ("grok-2.0.0-plan9-riscv64", None),
            ("grok-2.0.0-rc.1-plan9-riscv64", None),
            ("grok-latest", None),
            ("grok-latest-linux-x86_64", None),
            ("grok-linux-x86_64", None),
            ("grok-", None),
            ("grok", None),
            ("", None),
            ("claude-1.0.0-linux-x86_64", None),
            ("grok-1.0 7-linux-x86_64", None),
            ("grok-1-linux-x86_64", None),
            ("grok-1.0.x-linux-x86_64", None),
        ];
        for (name, expected) in cases {
            assert_eq!(
                version_from_binary_name(name).as_deref(),
                expected,
                "{name}"
            );
        }
        let long = format!("grok-1.{}-linux-x86_64", "0".repeat(MOST));
        assert_eq!(version_from_binary_name(&long), None);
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
    fn groks_version_is_where_its_link_points() {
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

        // The install it was of is gone: the link says nothing of what runs now.
        link(home, "grok", "../downloads/grok-0.3.0-linux-x86_64");
        fs::remove_file(home.join("downloads/grok-0.3.0-linux-x86_64")).unwrap();
        assert_eq!(grok_version(home), None);

        // not a link: nothing is run to ask it
        fs::remove_file(home.join("bin/grok")).unwrap();
        fs::write(home.join("bin/grok"), "#!/bin/sh\n").unwrap();
        assert_eq!(grok_version(home), None);

        // where the name has the system's ending
        link(
            home,
            "grok.exe",
            "../downloads/grok-1.0.80-windows-x86_64.exe",
        );
        assert_eq!(grok_version(home).as_deref(), Some("1.0.80"));
    }

    #[test]
    fn without_a_link_it_is_what_grok_wrote_of_itself() {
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

    #[cfg(unix)]
    #[test]
    fn of_a_link_and_what_grok_wrote_the_later_is_right() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        fs::create_dir_all(home.join("bin")).unwrap();
        let file = home.join(".metadata_version");
        let write_at = |version: &str, at: SystemTime| {
            fs::write(&file, version).unwrap();
            fs::File::options()
                .write(true)
                .open(&file)
                .unwrap()
                .set_modified(at)
                .unwrap();
        };
        link(home, "grok", "../downloads/grok-0.1.203-linux-x86_64");
        let moved = fs::symlink_metadata(home.join("bin/grok"))
            .unwrap()
            .modified()
            .unwrap();
        let hour = std::time::Duration::from_secs(3600);

        // Left by an install no longer used: Grok as a package has started since.
        write_at("1.0.77", moved + hour);
        assert_eq!(grok_version(home).as_deref(), Some("1.0.77"));
        // Just moved to a new version, which has not started yet.
        write_at("0.1.100", moved - hour);
        assert_eq!(grok_version(home).as_deref(), Some("0.1.203"));
        // What is no version does not stand in the link's way, whenever it was written.
        write_at("latest", moved + hour);
        assert_eq!(grok_version(home).as_deref(), Some("0.1.203"));
    }

    #[test]
    fn a_capture_s_first_event_says_what_the_session_started_on() {
        let dir = tempfile::tempdir().unwrap();
        let capture = dir.path().join("g1.jsonl");
        let event = |noted: Option<&str>| {
            let mut record = serde_json::json!({ "v": 1, "source": "grok", "hook": "Stop",
                                                 "session_id": "g1", "payload": {} });
            if let Some(version) = noted {
                record["agent_version"] = version.into();
            }
            record.to_string() + "\n"
        };
        assert!(noted(&capture).is_err());

        fs::write(&capture, event(Some("1.0.77")) + &event(None)).unwrap();
        assert_eq!(noted(&capture).unwrap().as_deref(), Some("1.0.77"));
        // Begun before versions were noted, and gone on with after an update.
        fs::write(&capture, event(None) + &event(Some("1.0.90"))).unwrap();
        assert_eq!(noted(&capture).unwrap(), None);
        for first in [
            "\n",
            "not json\n",
            "{\"agent_version\":\"latest\"}\n",
            "{\"agent_version\":7}\n",
        ] {
            fs::write(&capture, first.to_string() + &event(Some("1.0.90"))).unwrap();
            assert_eq!(noted(&capture).unwrap(), None, "{first}");
        }
    }
}
