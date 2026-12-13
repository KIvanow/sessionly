//! The OpenCode plugin: a file OpenCode loads on its own, which notes that a
//! session happened. The database is the record. The file is not.
//!
//! OpenCode 1.19.6 scans `{plugin,plugins}/*.{js,ts}` under its config
//! directory and loads each as the plugin shape of that version. The config
//! file is left alone.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

/// What `sessionly install` writes, with the binary's path for `SESSIONLY`.
/// One line per session, and nothing the person typed: the word for a typed
/// message is kept out of the file so a test can say so. When a session goes
/// idle, `sessionly capture` hears of it as of any agent's turn ending, and
/// starts the sync that follows one.
const PLUGIN: &str = r#"// Written by `sessionly install`; `sessionly uninstall` removes it.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SESSIONLY = "__SESSIONLY__";

function directory() {
  if (process.env.SESSIONLY_HOME) return process.env.SESSIONLY_HOME;
  const home = homedir();
  return home ? join(home, ".sessionly") : "";
}

function note(id) {
  try {
    if (typeof id !== "string" || id === "") return;
    const safe = id.replace(/[^A-Za-z0-9_-]/g, "");
    if (safe === "") return;
    const root = directory();
    if (root === "") return;
    const dir = join(root, "raw", "opencode");
    const file = join(dir, safe + ".jsonl");
    if (existsSync(file)) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({
      v: 1,
      source: "opencode",
      origin: "hook",
      hook: "SessionStart",
      session_id: safe,
      payload: {
        session_id: safe,
        hook_event_name: "SessionStart",
        source: "startup",
      },
    });
    writeFileSync(file, line + "\n", { flag: "wx", mode: 0o600 });
  } catch {
    // A marker is a convenience. OpenCode should not hear about a failure.
  }
}

function stopped(id) {
  try {
    if (typeof id !== "string" || id === "") return;
    const child = spawn(SESSIONLY, ["capture"], {
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
      windowsHide: true,
    });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    child.stdin.end(
      JSON.stringify({ session_id: id, hook_event_name: "Stop", opencode_plugin: 1 }),
    );
    child.unref();
  } catch {
    // Without the binary there is no sync to start; the marker is still there.
  }
}

export default async () => ({
  event: async ({ event }) => {
    if (!event || typeof event !== "object") return;
    const props = event.properties || {};
    if (event.type === "session.created") {
      const info = props.info || {};
      note(info.id);
      note(info.parentID);
    } else if (event.type === "session.idle") {
      note(props.sessionID);
      stopped(props.sessionID);
    }
  },
});
"#;

/// The plugin for the binary at `exe`. The path is written as a JSON string,
/// which is a JavaScript one too.
fn plugin(exe: &Path) -> String {
    let quoted = serde_json::to_string(&exe.to_string_lossy()).unwrap_or_default();
    PLUGIN.replace("\"__SESSIONLY__\"", &quoted)
}

fn plugin_path(config: &Path) -> PathBuf {
    config.join("plugins").join("sessionly.js")
}

/// `$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode`.
pub(crate) fn config_dir() -> Option<PathBuf> {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::paths::home_dir().map(|home| home.join(".config")))
        .map(|dir| dir.join("opencode"))
}

fn write_plugin(path: &Path, text: &str) -> Result<()> {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o644);
    }
    let mut file = options
        .open(path)
        .with_context(|| format!("writing {}", path.display()))?;
    file.write_all(text.as_bytes())?;
    Ok(())
}

/// True for a plugin Sessionly wrote: this version's, which says so on its
/// first line, or an earlier one, which writes under `~/.sessionly`. A file
/// of the same name that is someone else's is left alone.
fn ours(text: &str) -> bool {
    text.starts_with("// Written by `sessionly install`")
        || (text.contains(r#"join(home, ".sessionly")"#) && text.contains(r#""raw", "opencode""#))
}

/// What is at the plugin's path.
enum There {
    Nothing,
    /// A plugin Sessionly wrote, and its text.
    Ours(String),
    /// Someone else's file, or one that cannot be read: either way, not one
    /// to replace or remove.
    Other,
}

fn there(path: &Path) -> There {
    match fs::read_to_string(path) {
        Ok(text) if ours(&text) => There::Ours(text),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => There::Nothing,
        _ => There::Other,
    }
}

/// Write the plugin for the binary at `exe` under `config` (`…/opencode`).
/// True when the file was written or replaced. A file there that Sessionly
/// did not write is an error, and is not touched.
pub(crate) fn install_into(config: &Path, exe: &Path) -> Result<bool> {
    let path = plugin_path(config);
    let text = plugin(exe);
    match there(&path) {
        There::Ours(found) if found == text => return Ok(false),
        There::Other => anyhow::bail!(
            "{} is not Sessionly's; move it away to install the plugin",
            path.display()
        ),
        There::Nothing | There::Ours(_) => {}
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let tmp = path.with_extension(format!("js.{}.tmp", std::process::id()));
    // A file half written, or not moved into place, does not stay behind in
    // OpenCode's plugins folder.
    let written = write_plugin(&tmp, &text).and_then(|()| {
        fs::rename(&tmp, &path).with_context(|| format!("installing {}", path.display()))
    });
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written?;
    Ok(true)
}

/// Remove only the plugin file, and only when Sessionly wrote it. True when
/// it was there and was removed.
pub(crate) fn uninstall_from(config: &Path) -> Result<bool> {
    let path = plugin_path(config);
    if !matches!(there(&path), There::Ours(_)) {
        return Ok(false);
    }
    match fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err).with_context(|| format!("removing {}", path.display())),
    }
}

/// Install the plugin for the binary at `exe` when OpenCode's config
/// directory exists. Prints nothing and changes nothing when it does not.
pub fn install(exe: &Path) -> Result<()> {
    let Some(dir) = config_dir().filter(|dir| dir.is_dir()) else {
        return Ok(());
    };
    let path = plugin_path(&dir);
    if install_into(&dir, exe)? {
        println!("Installed the OpenCode plugin in {}", path.display());
    } else {
        println!("OpenCode plugin already installed in {}", path.display());
    }
    Ok(())
}

/// Remove the plugin file. Prints only when one was removed.
pub fn uninstall() -> Result<()> {
    let Some(dir) = config_dir() else {
        return Ok(());
    };
    if uninstall_from(&dir)? {
        println!(
            "Removed the OpenCode plugin from {}",
            plugin_path(&dir).display()
        );
    }
    Ok(())
}

/// What `sessionly status` prints after `OpenCode:`, when the config
/// directory exists.
pub fn status() -> Option<String> {
    let dir = config_dir().filter(|dir| dir.is_dir())?;
    let path = plugin_path(&dir);
    let current = std::env::current_exe().ok().map(|exe| plugin(&exe));
    let line = if current.is_some() && fs::read_to_string(&path).ok() == current {
        format!("plugin in {}", path.display())
    } else {
        "plugin missing or out of date (run: sessionly install)".to_string()
    };
    Some(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_plugin_is_installed_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("opencode");
        fs::create_dir(&root).unwrap();
        let exe = Path::new("/home/it's \"me\"/bin/sessionly");
        assert!(install_into(&root, exe).unwrap());
        let path = root.join("plugins/sessionly.js");
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains("export default"));
        assert!(text.contains("session.created"));
        assert!(!text.contains("\"prompt\""));
        assert!(text.contains(r#"const SESSIONLY = "/home/it's \"me\"/bin/sessionly";"#));
        assert!(!text.contains("__SESSIONLY__"));
        assert!(!install_into(&root, exe).unwrap());
        // Another binary is another plugin.
        assert!(install_into(&root, Path::new("/usr/bin/sessionly")).unwrap());
        fs::write(root.join("plugins/other.js"), "keep").unwrap();
        assert!(uninstall_from(&root).unwrap());
        assert!(!path.exists());
        assert_eq!(
            fs::read_to_string(root.join("plugins/other.js")).unwrap(),
            "keep"
        );
        assert!(!uninstall_from(&root).unwrap());

        // Someone else's file of that name is left as it is.
        fs::write(&path, "export default async () => ({})\n").unwrap();
        assert!(install_into(&root, exe).is_err());
        assert!(!uninstall_from(&root).unwrap());
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "export default async () => ({})\n"
        );
        // So is a file that cannot be read as text.
        fs::write(&path, [0xff, 0xfe, b'x']).unwrap();
        assert!(install_into(&root, exe).is_err());
        assert!(!uninstall_from(&root).unwrap());
        assert_eq!(fs::read(&path).unwrap(), [0xff, 0xfe, b'x']);
        // An earlier version's is Sessionly's.
        let earlier = PLUGIN.replacen("// Written by `sessionly install`", "//", 1);
        fs::write(&path, earlier).unwrap();
        assert!(install_into(&root, exe).unwrap());
    }
}
