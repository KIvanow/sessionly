//! Local settings in `~/.sessionly/config.json`: this installation's id, the
//! server to upload to (if any), and what uploads may contain.

use std::fs;
use std::path::Path;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::session::Content;

/// A token sent over plain http can be read by anyone on the network, so
/// http is accepted only for a server on this machine.
pub fn check_server_url(url: &str) -> Result<()> {
    let local = ["http://localhost", "http://127.0.0.1", "http://[::1]"]
        .iter()
        .any(|prefix| {
            url.strip_prefix(prefix)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with([':', '/']))
        });
    if url.starts_with("https://") || local {
        Ok(())
    } else {
        bail!(
            "the server address must start with https:// (http:// is accepted only for localhost)"
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    /// Random id for this installation, created on first use. It tells a
    /// server which machine a session came from; it is not derived from
    /// anything about the machine. In a cloud session's sandbox it is the
    /// word "cloud": a sandbox is new each time, and a session that moves
    /// to another one must stay the same session.
    pub machine_id: String,
    /// Where to upload sessions. Nothing is uploaded while this is unset.
    pub server: Option<Server>,
    /// How much content uploaded records carry.
    pub upload_content: Content,
    /// Bring the ledger up to date (and upload, if a server is set) in the
    /// background when a turn or a session ends.
    pub auto_sync: bool,
    /// Upload hashes of the lines agents added, so the server can tell which
    /// lines of a pull request an agent wrote. Off unless switched on.
    pub upload_line_hashes: bool,
    /// How much of what changes in the working tree while an agent's shell
    /// command runs is counted as the agent's, on this machine (see `changes`).
    pub shell_edits: ShellEdits,
    /// Ask once a day, during a background upload, whether a newer release
    /// is out, and say so in `status`. The capture hooks never ask.
    pub update_check: bool,
    /// Read the repositories' history for what later commits did to the
    /// agents' lines (see `outcomes`), and upload the counts.
    pub outcomes: bool,
    /// The words that make a commit subject a fix, in place of the defaults.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcomes_fix_words: Option<Vec<String>>,
    /// For a session in the cloud, send each shell command whole to a server
    /// that names its activity (see `activity`). The server does not keep
    /// the command. Off unless switched on, and only by the environment
    /// (`SESSIONLY_COMMANDS`): never read from or written to the file. A
    /// session on a person's own machine never sends them.
    #[serde(skip)]
    pub upload_commands: bool,
}

/// How much of what changes in a repository while an agent's shell command
/// runs is counted as the agent's, on a person's own machine.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum ShellEdits {
    /// What is sure to be the command's: lines its own text spells out, and
    /// everything when it ran briefly with no other session at work there
    #[default]
    Sure,
    /// Everything that changed while it ran, which may include a file you
    /// saved or another session changed meanwhile
    #[value(alias = "on")]
    All,
    /// Nothing: only what agents change with their file tools is counted
    Off,
}

impl<'de> Deserialize<'de> for ShellEdits {
    /// By name. A version from before there were three wrote `true` for
    /// everything and `false` for what was then the default.
    fn deserialize<D: serde::Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        Ok(match serde_json::Value::deserialize(from)? {
            serde_json::Value::Bool(true) => ShellEdits::All,
            serde_json::Value::String(name) if name == "all" => ShellEdits::All,
            serde_json::Value::String(name) if name == "off" => ShellEdits::Off,
            _ => ShellEdits::Sure,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Server {
    pub url: String,
    pub token: String,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            machine_id: String::new(),
            server: None,
            upload_content: Content::Metadata,
            auto_sync: true,
            upload_line_hashes: false,
            shell_edits: ShellEdits::default(),
            update_check: true,
            outcomes: true,
            outcomes_fix_words: None,
            upload_commands: false,
        }
    }
}

/// The `shell_edits` setting in the config at `path`. For the capture hook,
/// which runs for every event: it reads the one setting and never creates
/// the file.
pub fn shell_edits(path: &Path) -> ShellEdits {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|config| ShellEdits::deserialize(&config["shell_edits"]).ok())
        .unwrap_or_default()
}

impl Config {
    /// Whether whole shell commands are kept and sent, for a server that
    /// names them: asked for (`SESSIONLY_COMMANDS`, from the environment),
    /// in a cloud session's sandbox (`in_cloud`, what the platform says now),
    /// and by an installation that began as one. Every place that keeps,
    /// shows, exports or sends them asks this.
    pub fn whole_commands(&self, in_cloud: bool) -> bool {
        self.upload_commands && in_cloud && self.machine_id == crate::runtime::CLOUD_MACHINE_ID
    }

    /// Read the config, creating it with a new machine id on first use.
    pub fn load(path: &Path) -> Result<Config> {
        Self::load_with(path, || {
            if crate::runtime::in_cloud() {
                crate::runtime::CLOUD_MACHINE_ID.to_string()
            } else {
                uuid::Uuid::new_v4().to_string()
            }
        })
    }

    /// Settings given through the environment, for a sandbox where nobody
    /// can run `sessionly connect`:
    ///
    /// - `SESSIONLY_URL` and `SESSIONLY_TOKEN` name the server, unless one is
    ///   already saved;
    /// - `SESSIONLY_CONTENT` (`metadata` or `previews`) and
    ///   `SESSIONLY_LINE_HASHES`, `SESSIONLY_OUTCOMES` and
    ///   `SESSIONLY_COMMANDS` (`on` or `off`) override what is saved.
    ///
    /// The result is for use, not for saving: a token from the environment
    /// is never written to disk.
    pub fn with_environment(self) -> Config {
        self.with_env(&|name| std::env::var(name).ok())
    }

    fn with_env(mut self, env: &dyn Fn(&str) -> Option<String>) -> Config {
        let var = |name: &str| {
            env(name)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        if self.server.is_none() {
            if let (Some(url), Some(token)) = (var("SESSIONLY_URL"), var("SESSIONLY_TOKEN")) {
                let url = url.trim_end_matches('/').to_string();
                if check_server_url(&url).is_ok() {
                    self.server = Some(Server { url, token });
                }
            }
        }
        match var("SESSIONLY_CONTENT").as_deref() {
            Some("previews") => self.upload_content = Content::Previews,
            Some("metadata") => self.upload_content = Content::Metadata,
            _ => {}
        }
        match var("SESSIONLY_LINE_HASHES").as_deref() {
            Some("on" | "true" | "1") => self.upload_line_hashes = true,
            Some("off" | "false" | "0") => self.upload_line_hashes = false,
            _ => {}
        }
        match var("SESSIONLY_OUTCOMES").as_deref() {
            Some("on" | "true" | "1") => self.outcomes = true,
            Some("off" | "false" | "0") => self.outcomes = false,
            _ => {}
        }
        match var("SESSIONLY_COMMANDS").as_deref() {
            Some("on" | "true" | "1") => self.upload_commands = true,
            Some("off" | "false" | "0") => self.upload_commands = false,
            _ => {}
        }
        self
    }

    fn load_with(path: &Path, new_machine_id: impl Fn() -> String) -> Result<Config> {
        // Two tries: if another process creates the file while we do, the
        // second read picks up its machine id instead of inventing our own.
        for _ in 0..2 {
            let existing = fs::read_to_string(path).ok();
            let mut config: Config = match &existing {
                Some(text) => serde_json::from_str(text).with_context(|| {
                    format!("{} is not valid; fix or delete it", path.display())
                })?,
                None => Config::default(),
            };
            // Content::Local means "not for upload"; it is never a valid setting.
            if config.upload_content == Content::Local {
                config.upload_content = Content::Metadata;
            }
            if !config.machine_id.is_empty() {
                return Ok(config);
            }
            config.machine_id = new_machine_id();
            if existing.is_some() {
                config.save(path)?;
                return Ok(config);
            }
            if config.create(path)? {
                return Ok(config);
            }
        }
        anyhow::bail!("could not create {}", path.display())
    }

    /// The config as it is written: readable only by the owner where it is
    /// (it can hold a token).
    fn text(&self) -> Result<String> {
        Ok(serde_json::to_string_pretty(self)? + "\n")
    }

    /// Create the config file if it does not exist yet. Returns false if
    /// another process created it first.
    fn create(&self, path: &Path) -> Result<bool> {
        crate::paths::create_private(path, self.text()?.as_bytes())
            .with_context(|| format!("creating {}", path.display()))
    }

    /// Write the config, replacing the file in one step.
    pub fn save(&self, path: &Path) -> Result<()> {
        crate::paths::replace_private(path, self.text()?.as_bytes())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn random_id() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    #[test]
    fn every_sandbox_shares_one_machine_id() {
        let dir = tempfile::tempdir().unwrap();
        let cloud = || crate::runtime::CLOUD_MACHINE_ID.to_string();
        let first = Config::load_with(&dir.path().join("a/config.json"), cloud).unwrap();
        let second = Config::load_with(&dir.path().join("b/config.json"), cloud).unwrap();
        assert_eq!(first.machine_id, "cloud");
        assert_eq!(second.machine_id, first.machine_id);
    }

    #[test]
    fn the_environment_names_a_server_and_what_to_send() {
        let given = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| value.to_string())
            }
        };
        let base = Config::default();
        assert_eq!(base.clone().with_env(&given(&[])), base);

        let set = base.clone().with_env(&given(&[
            ("SESSIONLY_URL", " https://sessionly.example.com/ "),
            ("SESSIONLY_TOKEN", "sly_abc\n"),
            ("SESSIONLY_CONTENT", "previews"),
            ("SESSIONLY_LINE_HASHES", "on"),
            ("SESSIONLY_COMMANDS", "on"),
        ]));
        assert!(!base.upload_commands);
        assert!(set.upload_commands);
        let server = Server {
            url: "https://sessionly.example.com".into(),
            token: "sly_abc".into(),
        };
        assert_eq!(set.server, Some(server.clone()));
        assert_eq!(set.upload_content, Content::Previews);
        assert!(set.upload_line_hashes);

        // Half an address is none, and a token is not sent over plain http.
        let url_only = given(&[("SESSIONLY_URL", "https://sessionly.example.com")]);
        assert_eq!(base.clone().with_env(&url_only).server, None);
        let plain = given(&[
            ("SESSIONLY_URL", "http://sessionly.example.com"),
            ("SESSIONLY_TOKEN", "sly_abc"),
        ]);
        assert_eq!(base.clone().with_env(&plain).server, None);

        // A saved server stays; the other two settings can be switched back.
        let saved = Config {
            server: Some(Server {
                url: "https://saved.example.com".into(),
                token: "sly_saved".into(),
            }),
            upload_content: Content::Previews,
            upload_line_hashes: true,
            ..Config::default()
        };
        let changed = saved.clone().with_env(&given(&[
            ("SESSIONLY_URL", "https://sessionly.example.com"),
            ("SESSIONLY_TOKEN", "sly_abc"),
            ("SESSIONLY_CONTENT", "metadata"),
            ("SESSIONLY_LINE_HASHES", "off"),
        ]));
        assert_eq!(changed.server, saved.server);
        assert_eq!(changed.upload_content, Content::Metadata);
        assert!(!changed.upload_line_hashes);
        let nonsense = given(&[
            ("SESSIONLY_CONTENT", "everything"),
            ("SESSIONLY_LINE_HASHES", "maybe"),
        ]);
        assert_eq!(saved.clone().with_env(&nonsense), saved);
    }

    #[test]
    fn creates_a_stable_machine_id() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data/config.json");
        let first = Config::load_with(&path, random_id).unwrap();
        assert_eq!(first.machine_id.len(), 36);
        assert_eq!(first.upload_content, Content::Metadata);
        assert!(first.auto_sync);
        assert!(first.server.is_none());
        assert_eq!(Config::load_with(&path, random_id).unwrap(), first);
    }

    #[test]
    fn keeps_settings_and_fills_in_missing_ones() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        fs::write(
            &path,
            r#"{"machine_id":"m-1","upload_content":"previews","future_key":true}"#,
        )
        .unwrap();
        let config = Config::load(&path).unwrap();
        assert_eq!(config.machine_id, "m-1");
        assert_eq!(config.upload_content, Content::Previews);
        assert!(config.auto_sync);

        fs::write(&path, r#"{"machine_id":"m-1","upload_content":"local"}"#).unwrap();
        assert_eq!(
            Config::load(&path).unwrap().upload_content,
            Content::Metadata
        );
        fs::write(&path, "{ broken").unwrap();
        assert!(Config::load(&path).is_err());
    }

    #[test]
    fn an_empty_server_object_is_not_a_server() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        fs::write(&path, r#"{"machine_id":"m","server":{}}"#).unwrap();
        assert!(Config::load(&path).is_err());
        fs::write(&path, r#"{"machine_id":"m","server":null}"#).unwrap();
        assert!(Config::load(&path).unwrap().server.is_none());
        fs::write(
            &path,
            r#"{"machine_id":"m","server":{"url":"http://127.0.0.1:9","token":"t"}}"#,
        )
        .unwrap();
        assert!(Config::load(&path).unwrap().server.is_some());
    }

    #[test]
    fn shell_edits_count_what_is_sure_unless_said_otherwise() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        // No config yet, and one from before the setting.
        assert_eq!(shell_edits(&path), ShellEdits::Sure);
        for (saved, means) in [
            (r#"{"machine_id":"m-1"}"#, ShellEdits::Sure),
            (
                r#"{"machine_id":"m-1","shell_edits":"sure"}"#,
                ShellEdits::Sure,
            ),
            (
                r#"{"machine_id":"m-1","shell_edits":"all"}"#,
                ShellEdits::All,
            ),
            (
                r#"{"machine_id":"m-1","shell_edits":"off"}"#,
                ShellEdits::Off,
            ),
            // As a version from before there were three wrote it.
            (
                r#"{"machine_id":"m-1","shell_edits":true}"#,
                ShellEdits::All,
            ),
            (
                r#"{"machine_id":"m-1","shell_edits":false}"#,
                ShellEdits::Sure,
            ),
        ] {
            fs::write(&path, saved).unwrap();
            assert_eq!(shell_edits(&path), means, "{saved}");
            assert_eq!(Config::load(&path).unwrap().shell_edits, means, "{saved}");
        }
        let mut config = Config::load(&path).unwrap();
        config.shell_edits = ShellEdits::Off;
        config.save(&path).unwrap();
        assert!(fs::read_to_string(&path)
            .unwrap()
            .contains(r#""shell_edits": "off""#));
    }

    #[test]
    fn concurrent_first_use_agrees_on_one_machine_id() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data/config.json");
        let ids: Vec<String> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..16)
                .map(|_| scope.spawn(|| Config::load(&path).unwrap().machine_id))
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert!(ids.iter().all(|id| *id == ids[0]), "{ids:?}");
        // no temporary files are left behind
        assert_eq!(fs::read_dir(dir.path().join("data")).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn config_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        Config::load(&path).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
