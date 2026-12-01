//! The version of an agent's CLI as it is installed on this machine, for an
//! agent that says it neither in its session files nor to its hooks. Only
//! Grok is one: the others name their version themselves.
//!
//! Nothing is run, and of Grok's folder only two things are looked at: where
//! `bin/grok` points, and the few bytes of `.metadata_version`. Its sign-in
//! files are never opened.

use std::fs;
use std::io::Read;
use std::path::Path;

/// Longer than any version; what is longer is not one.
const MOST: usize = 64;

/// What Grok's installer calls the systems it builds for. A file's name is
/// `grok-<version>-<system>-<processor>`, and a version may have `-` in it.
const SYSTEMS: &[&str] = &[
    "linux", "darwin", "macos", "apple", "windows", "win32", "pc", "unknown",
];

/// The version of the Grok CLI installed with `grok_home` as its folder
/// (`$GROK_HOME`, else `~/.grok`), or none where it cannot be told.
///
/// Its own installer keeps each version as `downloads/grok-<version>-<platform>`
/// and points `bin/grok` at the one in use: the name says it. Installed some
/// other way (a system package), there is no such link, and the version is
/// what Grok itself last wrote to `.metadata_version` beside its bundled docs.
pub fn grok_version(grok_home: &Path) -> Option<String> {
    linked(&grok_home.join("bin").join("grok"))
        .or_else(|| written(&grok_home.join(".metadata_version")))
}

/// The version in the name of the file `link` points at. A link to a name
/// with no version in it (`grok-latest`) is followed once more.
fn linked(link: &Path) -> Option<String> {
    let target = fs::read_link(link).ok()?;
    let named = |path: &Path| version_from_binary_name(&path.file_name()?.to_string_lossy());
    named(&target).or_else(|| {
        let alias = link.parent()?.join(&target);
        named(&fs::read_link(alias).ok()?)
    })
}

/// The version a file holds and nothing else, as `.metadata_version` does.
fn written(file: &Path) -> Option<String> {
    let mut text = String::new();
    fs::File::open(file)
        .ok()?
        .take(MOST as u64 + 1)
        .read_to_string(&mut text)
        .ok()?;
    version(text.trim())
}

/// `grok-0.1.203-linux-x86_64` is `0.1.203`, and `grok-0.1.220-alpha.2-darwin-arm64`
/// is `0.1.220-alpha.2`. A system not known is taken to be the last two parts.
fn version_from_binary_name(name: &str) -> Option<String> {
    let rest = name.strip_prefix("grok-")?;
    let rest = rest.strip_suffix(".exe").unwrap_or(rest);
    let parts: Vec<&str> = rest.split('-').collect();
    let system = parts
        .iter()
        .skip(1)
        .position(|part| SYSTEMS.contains(part))
        .map_or(parts.len().checked_sub(2)?, |at| at + 1);
    version(&parts[..system].join("-"))
}

/// `text` if it reads as a version: it starts with a digit, and has no more
/// than letters, digits and `.`, `-`, `+` in it.
fn version(text: &str) -> Option<String> {
    let reads = text.len() <= MOST
        && text.starts_with(|c: char| c.is_ascii_digit())
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    reads.then(|| text.to_string())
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
            // a system this does not know of: the last two parts
            ("grok-2.0.0-rc.1-freebsd-aarch64", Some("2.0.0-rc.1")),
            ("grok-latest", None),
            ("grok-latest-linux-x86_64", None),
            ("grok-", None),
            ("grok", None),
            ("", None),
            ("claude-1.0.0-linux-x86_64", None),
            ("grok-1.0 7-linux-x86_64", None),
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

    #[cfg(unix)]
    #[test]
    fn groks_version_is_where_its_link_points() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        assert_eq!(grok_version(home), None);
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("downloads")).unwrap();
        let link = home.join("bin/grok");

        // as the installer leaves it; the file itself need not be there
        symlink("../downloads/grok-0.1.203-linux-x86_64", &link).unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("0.1.203"));

        fs::remove_file(&link).unwrap();
        symlink(home.join("downloads/grok-1.0.77-darwin-arm64"), &link).unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.0.77"));

        // a name with no version in it, pointing at one that has
        fs::remove_file(&link).unwrap();
        symlink("grok-latest", &link).unwrap();
        assert_eq!(grok_version(home), None);
        symlink(
            "../downloads/grok-0.2.5-linux-x86_64",
            home.join("bin/grok-latest"),
        )
        .unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("0.2.5"));

        // not a link: nothing is run to ask it
        fs::remove_file(&link).unwrap();
        fs::write(&link, "#!/bin/sh\n").unwrap();
        assert_eq!(grok_version(home), None);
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
        for not_one in [
            "",
            "latest",
            "1.0 (abc)",
            &"1".repeat(MOST + 1),
            "{\"v\":1}",
        ] {
            fs::write(&file, not_one).unwrap();
            assert_eq!(grok_version(home), None, "{not_one}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_link_is_gone_by_before_the_file_and_sign_in_is_never_read() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::write(home.join(".metadata_version"), "1.0.77").unwrap();
        symlink(
            "../downloads/grok-1.0.80-linux-x86_64",
            home.join("bin/grok"),
        )
        .unwrap();
        // What cannot be opened is no trouble: it is not opened.
        let auth = home.join("auth.json");
        fs::write(&auth, "{}").unwrap();
        fs::set_permissions(&auth, fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.0.80"));
        fs::remove_file(home.join("bin/grok")).unwrap();
        assert_eq!(grok_version(home).as_deref(), Some("1.0.77"));
    }
}
