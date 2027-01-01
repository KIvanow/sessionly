//! What each shell command of a session was doing: `explore`, `edit`, `test`
//! and so on, as a small model reads the command.
//!
//! On a person's own machine the model is a folder `sessionly model install`
//! fills (`activity` in the data directory): the model, and a worker that
//! runs it, started when a sync has a command to ask about. The command
//! never leaves the machine; its activity is kept in the record. Without the
//! folder no command is looked at, and everything else is as it was.
//!
//! A sandbox in the cloud is new each time, and the model is large to fetch
//! into each. There, when the environment asks for it
//! (`SESSIONLY_COMMANDS=on`), the record keeps each command whole, for a
//! server that names the activity itself (see `upload`).
//!
//! An answer is a model's and can be wrong. The model leaves about one
//! command in eight without one.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use anyhow::{anyhow, ensure, Context, Result};
use serde_json::Value;

use crate::session::{Activity, Session};

/// The tools a shell command is run with: every agent's as it is named
/// here, and Cursor's own where its hooks saw the call.
pub const SHELL: [&str; 2] = ["Bash", "Shell"];

/// The longest command the worker reads (crates/sessionly-activity, as its
/// own `MOST_BYTES`): a longer one is neither asked about nor sent whole.
const MOST_BYTES: usize = 64 * 1024;

/// How long a sync may spend asking the model: one a command waits for, and
/// one nobody waits for. What is left over is asked the next time the
/// session is built, which is when it next changes; `sessionly sync --force`
/// builds every session, and asks about everything.
const WAITED_FOR: Duration = Duration::from_secs(3);
const PATIENT: Duration = Duration::from_secs(30);
/// A sync that asks about everything waits this long for one answer.
const STALLED: Duration = Duration::from_secs(120);

/// What the worker is called in the folder.
const WORKER: &str = if cfg!(windows) {
    "sessionly-activity.exe"
} else {
    "sessionly-activity"
};

/// What the ONNX Runtime library is called on this system.
const LIBRARY: &str = if cfg!(target_os = "macos") {
    "libonnxruntime.dylib"
} else if cfg!(windows) {
    "onnxruntime.dll"
} else {
    "libonnxruntime.so"
};

/// Everything the folder holds.
const FILES: [&str; 5] = [
    "policy.json",
    "tokenizer.json",
    "model.onnx",
    LIBRARY,
    WORKER,
];

/// The published model: its files at one revision of its repository on
/// Hugging Face, so that what a name downloads never changes. A newer model
/// is a newer revision named here, in a newer release.
const MODEL_BASE: &str = "https://huggingface.co/sessionly/sessionly-command-activity-v1/resolve/efef535b33317c8483f434cce95ad3c5174f5a58";

/// The model's own files, and the SHA-256 of each at that revision. Kept
/// here, not read from where the files are: a mirror (`SESSIONLY_MODEL_BASE`)
/// can serve these files or fail, never others.
const MODEL_FILES: [(&str, &str); 3] = [
    (
        "policy.json",
        "d911f0136e2020e101e00cbdb4d7fd48bb6914c8208337e8265234a5d4f3ace8",
    ),
    (
        "tokenizer.json",
        "b01c78a902aa4facb2f47f95449f48e2f7bbfea5d2472ee2f6ce92323c6f86e5",
    ),
    (
        "model.onnx",
        "02a9054c90827a61f566f55fdaa04a24ee380493640a004d2bd86d0be5a76d26",
    ),
];

/// The SHA-256 of each worker archive of this release, as its build wrote
/// them in (`SESSIONLY_RUNTIME_SHA256`, lines as a `SHA256SUMS` has them):
/// the release workflow builds the archives first. A build without them
/// (from source, `cargo install`) takes the release's own `SHA256SUMS`, as
/// `sessionly update` does.
const RUNTIME_SUMS: Option<&str> = option_env!("SESSIONLY_RUNTIME_SHA256");

/// The notices that come with the worker and the ONNX Runtime library, kept
/// beside them where an archive or a folder has them.
const NOTICES: [&str; 4] = [
    "LICENSE",
    "NOTICE",
    "ONNXRUNTIME-LICENSE",
    "ONNXRUNTIME-ThirdPartyNotices.txt",
];

/// The most a download may be: the model is 161 MB, the runtime less.
const MOST_DOWNLOAD: u64 = 512 * 1024 * 1024;

/// The archive a release has with the worker and the ONNX Runtime library
/// for this kind of machine, if it has one. ONNX Runtime is published for
/// Linux on x86-64 and ARM, against glibc (2.34 or later for the worker),
/// and for Apple silicon; not for Intel Macs, nor for Linux without glibc
/// (Alpine).
pub fn runtime_archive() -> Option<String> {
    let target = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", arch @ ("x86_64" | "aarch64")) if !musl() => {
            format!("{arch}-unknown-linux-gnu")
        }
        ("macos", "aarch64") => "aarch64-apple-darwin".to_string(),
        _ => return None,
    };
    Some(format!("sessionly-activity-{target}.tar.gz"))
}

/// Whether this Linux has musl's loader and no glibc's (Alpine): the worker
/// and ONNX Runtime are glibc programs.
fn musl() -> bool {
    let has = |path: &str| Path::new(path).exists();
    let loader = format!("/lib/ld-musl-{}.so.1", std::env::consts::ARCH);
    has(&loader) && !has("/lib64/ld-linux-x86-64.so.2") && !has("/lib/ld-linux-aarch64.so.1")
}

/// Where `download` gets what it installs, and what each must be.
struct Sources<'a> {
    /// Where releases are, as `sessionly update` has it.
    release: String,
    /// Where the model's files are.
    model: String,
    /// The model's files and their SHA-256.
    model_files: &'a [(&'a str, &'a str)],
    /// The worker archives' SHA-256, if this build has them; else the release's.
    runtime_sums: Option<&'a str>,
}

/// What `download` did.
#[derive(Debug)]
pub enum Downloaded {
    /// Installed this model; `kept` when its files were the ones installed
    /// already (only the worker is new), so what it said of commands stands.
    Installed { model: String, kept: bool },
    /// This model, with the same files, was installed already.
    Already(String),
}

/// What an installed model was downloaded as, kept in its folder
/// (`source`): its files' checksums and its worker archive's. None for one
/// put in from a folder of one's own.
fn source_of(model_files: &[(&str, &str)], archive: &str, worker: &str) -> String {
    let mut text: String = model_files
        .iter()
        .map(|(file, sum)| format!("{sum}  {file}\n"))
        .collect();
    text.push_str(&format!("{worker}  {archive}\n"));
    text
}

/// Whether `kept` (an installed model's `source`) names these model files.
fn same_model(kept: &str, model_files: &[(&str, &str)]) -> bool {
    model_files
        .iter()
        .all(|(file, sum)| kept.lines().any(|line| line == format!("{sum}  {file}")))
}

/// Whether the model installed in `data_dir` is not the one this build of
/// sessionly downloads: None when that cannot be told (one put in from a
/// folder). The worker is not compared: every release packs its own, whose
/// archive differs from the last however little changed, and an install
/// brings the release's along.
pub fn outdated(data_dir: &Path) -> Option<bool> {
    outdated_with(data_dir, &MODEL_FILES)
}

fn outdated_with(data_dir: &Path, model_files: &[(&str, &str)]) -> Option<bool> {
    let kept = std::fs::read_to_string(dir(data_dir).join("source")).ok()?;
    Some(!same_model(&kept, model_files))
}

/// Clear what installs that were stopped left in `data_dir`: a download
/// folder, or a model being put in place (`activity.new-<pid>`), of a
/// process that is gone, or of the one name earlier builds used. Not a model
/// moved aside (`activity.old-…`): one that could not be put back is there.
fn clear_stopped_downloads(data_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(data_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(rest) = ["activity.download", "activity.new"]
            .iter()
            .find_map(|prefix| name.strip_prefix(prefix))
        else {
            continue;
        };
        let running = rest
            .strip_prefix('-')
            .and_then(|pid| pid.parse::<u32>().ok())
            .is_some_and(alive);
        if !running {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Readable only by whoever this is, as everything else kept here.
fn private_file(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// Whether a process `pid` is running.
fn alive(pid: u32) -> bool {
    // 0 is no process (to `kill`, it is this one's group).
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // Signal 0 only asks; refused (EPERM) is a process of someone else's.
        let asked = unsafe { libc::kill(pid, 0) };
        asked == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        pid == std::process::id()
    }
}

/// Download the published model, and the worker and ONNX Runtime that
/// release `version` has for this machine, check each against the
/// checksums this build names, and install them as `install` does a folder.
///
/// The model comes from `MODEL_BASE`, the worker and runtime from where
/// `sessionly update` gets releases. `SESSIONLY_MODEL_BASE` and
/// `SESSIONLY_RELEASE_BASE` name other places with the same files (a mirror,
/// or a folder as `file://`): they are checked as these are.
pub fn download(data_dir: &Path, version: &str) -> Result<Downloaded> {
    let setting = |name: &str| {
        std::env::var(name)
            .ok()
            .map(|value| value.trim().trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty())
    };
    let sources = Sources {
        release: setting("SESSIONLY_RELEASE_BASE")
            .unwrap_or_else(|| crate::repo::DEFAULT_RELEASE_BASE.to_string()),
        model: setting("SESSIONLY_MODEL_BASE").unwrap_or_else(|| MODEL_BASE.to_string()),
        model_files: &MODEL_FILES,
        runtime_sums: RUNTIME_SUMS,
    };
    download_with(data_dir, version, &sources)
}

fn download_with(data_dir: &Path, version: &str, sources: &Sources) -> Result<Downloaded> {
    let archive = runtime_archive().with_context(|| {
        format!(
            "no worker is released for {} on {}{}; install a folder of your own with --from",
            std::env::consts::OS,
            std::env::consts::ARCH,
            if musl() { " without glibc" } else { "" }
        )
    })?;
    let (release, model_base) = (&sources.release, &sources.model);
    crate::paths::create_private_dir(data_dir)?;
    // Its own folder, while what downloads that were stopped left is cleared.
    clear_stopped_downloads(data_dir);
    let work = data_dir.join(format!("activity.download-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    // For this user alone, and made here, not found: what is unpacked in it is run.
    let mut private = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        private.mode(0o700);
    }
    private
        .create(&work)
        .with_context(|| format!("could not make {}", work.display()))?;
    let done = (|| -> Result<Downloaded> {
        // The worker and the runtime: this release's.
        let want = match sources.runtime_sums {
            Some(sums) => crate::update::checksum_of(sums, &archive).with_context(|| {
                format!("this build of sessionly names no checksum for {archive}")
            })?,
            None => {
                let sums_url = crate::repo::checksums_url(release, version);
                // A build from source: the release's own list, as `sessionly update` takes it.
                eprintln!(
                    "  (this build of sessionly names no worker checksums of its own: the \
                     worker is checked against {sums_url})"
                );
                let sums = crate::upload::fetch_bytes(&sums_url, 1024 * 1024).map_err(|err| {
                    let missing = err.to_string().contains("HTTP 404")
                        || err
                            .downcast_ref::<std::io::Error>()
                            .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound);
                    let hint = if missing {
                        format!(" (is {version} a release? `sessionly update` moves to one)")
                    } else {
                        String::new()
                    };
                    anyhow!(
                        "could not get the checksums of sessionly {version} from {sums_url}{hint}: {err}"
                    )
                })?;
                crate::update::checksum_of(&String::from_utf8_lossy(&sums), &archive).with_context(
                    || {
                        format!(
                            "sessionly {version} has no {archive}: run `sessionly update`, or \
                             install a folder of your own with --from"
                        )
                    },
                )?
            }
        };
        let source = source_of(sources.model_files, &archive, &want);
        let there = dir(data_dir);
        let present = installed(&there);
        let kept = present
            .as_ref()
            .and(std::fs::read_to_string(there.join("source")).ok());
        if let (Some(model), Some(kept)) = (&present, &kept) {
            if *kept == source {
                return Ok(Downloaded::Already(model.clone()));
            }
        }
        // The same model as the one installed (a newer release, the same
        // model): its files are taken from there, checked as a download is.
        let keep_model = kept
            .as_deref()
            .is_some_and(|kept| same_model(kept, sources.model_files));
        eprintln!(
            "Downloading the worker that runs the model{}, each checked against the checksums \
             sessionly {version} names:",
            if keep_model {
                " (the model installed is the same, and is kept)"
            } else {
                ", and the model (161 MB)"
            }
        );
        let url = format!("{release}/v{version}/{archive}");
        eprintln!("  the worker and ONNX Runtime: {url}");
        let packed = work.join(&archive);
        let got = crate::upload::fetch_to_file(&url, &packed, MOST_DOWNLOAD)
            .with_context(|| format!("could not download {url}"))?;
        ensure!(
            got == want,
            "the download from {url} does not match its checksum; nothing was installed"
        );
        // As this user, whoever owned the files where the archive was made.
        let unpack = |members: &[&str]| {
            Command::new("tar")
                .arg("--no-same-owner")
                .arg("-xzf")
                .arg(&packed)
                .arg("-C")
                .arg(&work)
                .args(members)
                .output()
        };
        let unpacked = unpack(&[WORKER, LIBRARY]).context("running tar to unpack the worker")?;
        ensure!(
            unpacked.status.success(),
            "could not unpack {archive}: {}",
            String::from_utf8_lossy(&unpacked.stderr).trim()
        );
        // The notices, where the archive has them (every release's does).
        let _ = unpack(&NOTICES);
        // Files, and nothing that points elsewhere: what is installed is what was checked.
        for file in [WORKER, LIBRARY] {
            let kind = std::fs::symlink_metadata(work.join(file))
                .with_context(|| format!("{archive} has no {file}"))?
                .file_type();
            ensure!(
                kind.is_file(),
                "{file} in {archive} is not a file; nothing was installed"
            );
        }
        // Before the model is fetched: can this machine run the worker at
        // all? Started without a model it says it has no policy; one this
        // system cannot load (glibc too old, a system with none where it is
        // looked for) does not get that far.
        // A minute at most: a start that hangs (the system checking a new
        // program, say) is stopped, not waited on without a word.
        let tried = (|| -> std::io::Result<String> {
            let mut child = Command::new(work.join(WORKER))
                .arg(&work)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()?;
            let until = Instant::now() + Duration::from_secs(60);
            while child.try_wait()?.is_none() {
                if Instant::now() > until {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok("it did not start in a minute".into());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let mut said = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                let _ = std::io::Read::read_to_string(&mut stderr, &mut said);
            }
            Ok(said)
        })();
        let runs = tried
            .as_ref()
            .is_ok_and(|said| said.contains("policy.json"));
        if !runs {
            let why = match &tried {
                Ok(said) => said.trim().to_string(),
                Err(err) => err.to_string(),
            };
            anyhow::bail!(
                "this machine cannot run the worker (on Linux it needs glibc 2.34 or later): \
                 {why}; nothing was installed"
            );
        }
        // The model: the files this build names, each as it must be.
        let mut kept = keep_model;
        for (file, want) in sources.model_files {
            let to = work.join(file);
            // The installed file, where it is the same model; one that is
            // not as it was installed (changed, gone) is downloaded.
            if keep_model {
                let installed = format!("file://{}", there.join(file).display());
                let same = crate::upload::fetch_to_file(&installed, &to, MOST_DOWNLOAD)
                    .is_ok_and(|got| got == *want);
                if same {
                    continue;
                }
                kept = false;
                eprintln!("  (the installed {file} is not as it was installed: downloaded again)");
            }
            let url = format!("{model_base}/{file}");
            eprintln!("  {file}: {url}");
            let got = crate::upload::fetch_to_file(&url, &to, MOST_DOWNLOAD)
                .with_context(|| format!("could not download {url}"))?;
            ensure!(
                got == *want,
                "the download from {url} does not match its checksum; nothing was installed"
            );
        }
        let model = install(data_dir, &work)?;
        // What it was downloaded as, for telling later whether a newer sessionly names another.
        let recorded = dir(data_dir).join("source");
        if let Err(err) = std::fs::write(&recorded, &source).and_then(|()| private_file(&recorded))
        {
            eprintln!(
                "  (installed; what it was downloaded as could not be kept ({err}), so the \
                 next install downloads it again)"
            );
        }
        Ok(Downloaded::Installed { model, kept })
    })();
    let _ = std::fs::remove_dir_all(&work);
    done
}

/// Where the model is kept on this machine.
pub fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("activity")
}

/// The name of the model in `dir`, as its policy gives it. None without one.
pub fn installed(dir: &Path) -> Option<String> {
    let policy: Value =
        serde_json::from_slice(&std::fs::read(dir.join("policy.json")).ok()?).ok()?;
    let name = policy["model"].as_str().filter(|name| !name.is_empty())?;
    FILES
        .iter()
        .all(|file| dir.join(file).is_file())
        .then(|| name.to_string())
}

/// Why the worker gave no answer.
enum Stop {
    /// It did not answer in the time there was.
    Late,
    Failed(String),
}

/// The worker, started and ready.
struct Worker {
    child: Child,
    /// What it is asked, written on a thread of its own: a worker that has
    /// stopped reading must not hold the sync up. None once it is being
    /// dropped.
    ask: Option<Sender<String>>,
    /// Closed when that thread has ended.
    wrote: Receiver<()>,
    /// What it said of the last command it could not read.
    could_not_read: Option<String>,
    /// Its lines, read on a thread of their own so that waiting for one can end.
    said: Receiver<String>,
    /// The activities its policy names: labels that are not one of them
    /// (a worker that says back what it was asked) are no answer. Without
    /// such a list, a label must look like an activity's name, as the server
    /// has it.
    names: Option<HashSet<String>>,
}

/// The names of the activities `dir`'s policy lists, if it lists them.
fn activity_names(dir: &Path) -> Option<HashSet<String>> {
    let policy: Value =
        serde_json::from_slice(&std::fs::read(dir.join("policy.json")).ok()?).ok()?;
    let names = policy["activities"]
        .as_array()?
        .iter()
        .filter_map(|activity| activity["name"].as_str().map(str::to_string))
        .collect();
    Some(names)
}

/// What a model's name may be: what a server keeps a collector's answers under.
fn is_model_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// The most labels one answer may have, as a server keeps them.
const MOST_LABELS: usize = 16;

/// What an activity's name looks like: lower case, at most 32 characters.
fn looks_like_a_name(label: &str) -> bool {
    let mut chars = label.chars();
    label.len() <= 32
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// Write each line asked to the worker, until there are no more or it takes
/// none.
fn write_to(mut input: ChildStdin, asked: Receiver<String>) {
    for line in asked {
        if writeln!(input, "{line}")
            .and_then(|()| input.flush())
            .is_err()
        {
            break;
        }
    }
}

/// Writing to a worker that is gone raises SIGPIPE, which `main` leaves to
/// end the process (so that `sessionly list | head` ends quietly). While a
/// worker is there the signal is ignored instead, and the write fails; once
/// the last worker is dropped it is as it was before the first. For the
/// whole process, since some systems give the signal to any thread that
/// takes it.
fn pipe_signal(ignored: bool) {
    #[cfg(unix)]
    {
        /// How many workers there are, and what the signal did before the first.
        static WORKERS: std::sync::Mutex<(usize, libc::sighandler_t)> =
            std::sync::Mutex::new((0, libc::SIG_DFL));
        let mut workers = WORKERS.lock().unwrap_or_else(|held| held.into_inner());
        if ignored {
            if workers.0 == 0 {
                workers.1 = unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
            }
            workers.0 += 1;
        } else if workers.0 > 0 {
            workers.0 -= 1;
            if workers.0 == 0 {
                unsafe { libc::signal(libc::SIGPIPE, workers.1) };
            }
        }
    }
    #[cfg(not(unix))]
    let _ = ignored;
}

impl Worker {
    /// Start it, and wait no longer than `wait` for the model to be loaded.
    /// It must be `model`: answers are kept under that name.
    fn start(dir: &Path, model: &str, wait: Duration) -> Result<Worker, Stop> {
        let failed = |what: &str| Stop::Failed(what.to_string());
        let spawn = || {
            Command::new(dir.join(WORKER))
                .arg(dir)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
        };
        // A worker just copied in place (`install`) may still be held open
        // for writing by a process another thread started meanwhile, for a
        // moment: "Text file busy".
        let mut tries = 0;
        let mut child = loop {
            match spawn() {
                Err(err) if err.kind() == std::io::ErrorKind::ExecutableFileBusy && tries < 10 => {
                    tries += 1;
                    std::thread::sleep(Duration::from_millis(50));
                }
                started => break started,
            }
        }
        .map_err(|err| {
            Stop::Failed(format!(
                "{} could not be started: {err}",
                dir.join(WORKER).display()
            ))
        })?;
        let input = child
            .stdin
            .take()
            .ok_or_else(|| failed("the worker takes no input"))?;
        let (ask, asked) = std::sync::mpsc::channel();
        let (writing, wrote) = std::sync::mpsc::channel::<()>();
        pipe_signal(true);
        std::thread::spawn(move || {
            write_to(input, asked);
            drop(writing);
        });
        let out = child
            .stdout
            .take()
            .ok_or_else(|| failed("the worker gives no output"))?;
        let (lines, said) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if lines.send(line).is_err() {
                    break;
                }
            }
        });
        // What it writes of what went wrong, read on a thread as well: a
        // process it started may hold that open long after it is gone.
        let (noted, written) = std::sync::mpsc::channel();
        if let Some(mut stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                let mut why = String::new();
                let _ = std::io::Read::read_to_string(&mut stderr, &mut why);
                let _ = noted.send(why);
            });
        }
        let mut worker = Worker {
            child,
            ask: Some(ask),
            wrote,
            said,
            could_not_read: None,
            names: activity_names(dir),
        };
        // Its first line, once the model is loaded: which model it is. The
        // folder may have been replaced since its name was read.
        match worker.line(wait) {
            Ok(first) if first["model"].as_str() == Some(model) => Ok(worker),
            // Whatever it wrote as it loaded is not why: it is another model.
            Ok(first) => {
                let _ = worker.child.kill();
                Err(Stop::Failed(format!(
                    "the worker is not {model}: its first line was {}",
                    first.to_string().chars().take(200).collect::<String>()
                )))
            }
            Err(Stop::Late) => Err(Stop::Late),
            Err(Stop::Failed(what)) => {
                // Gone, and it said why as it went; or still there and saying
                // something else, which is stopped.
                let _ = worker.child.kill();
                let why = written
                    .recv_timeout(Duration::from_secs(1))
                    .unwrap_or_default();
                let why = why.trim();
                Err(Stop::Failed(format!(
                    "the worker did not start: {}",
                    if why.is_empty() { &what } else { why }
                )))
            }
        }
    }

    fn line(&mut self, wait: Duration) -> Result<Value, Stop> {
        match self.said.recv_timeout(wait) {
            Ok(line) => serde_json::from_str(&line).map_err(|err| Stop::Failed(err.to_string())),
            Err(RecvTimeoutError::Timeout) => Err(Stop::Late),
            Err(RecvTimeoutError::Disconnected) => Err(Stop::Failed("the worker stopped".into())),
        }
    }

    /// What it says of `command`. None for one it could not read: the next
    /// is still asked.
    fn answer(
        &mut self,
        command: &str,
        model: &str,
        wait: Duration,
    ) -> Result<Option<Activity>, Stop> {
        self.ask
            .as_ref()
            .and_then(|ask| ask.send(Value::from(command).to_string()).ok())
            .ok_or_else(|| Stop::Failed("the worker stopped".into()))?;
        let said = self.line(wait)?;
        if let Some(why) = said["error"].as_str() {
            self.could_not_read = Some(why.to_string());
            return Ok(None);
        }
        let labels = match &said["labels"] {
            Value::Null => None,
            // Only the policy's activities: anything else is no answer, and
            // is not said back either (it may be the command).
            labels => match serde_json::from_value::<Vec<String>>(labels.clone()) {
                Ok(labels)
                    if !labels.is_empty()
                        && labels.len() <= MOST_LABELS
                        && labels.iter().all(|l| {
                            looks_like_a_name(l)
                                && self.names.as_ref().is_none_or(|names| names.contains(l))
                        }) =>
                {
                    Some(labels)
                }
                _ => return Ok(None),
            },
        };
        Ok(Some(Activity {
            labels,
            // To four places: the last ones differ from one processor to the next.
            confidence: (said["confidence"].as_f64().unwrap_or(0.0) * 1e4).round() / 1e4,
            model: model.to_string(),
        }))
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        // It ends when its input does; this is for one that does not.
        let _ = self.child.kill();
        let _ = self.child.wait();
        // The thread that writes to it may be in the middle of a write, which
        // fails now that nobody reads. It is waited for, briefly, so that the
        // write does not raise the signal after it is let through again.
        self.ask = None;
        let _ = self.wrote.recv_timeout(Duration::from_millis(500));
        pipe_signal(false);
    }
}

/// The model on this machine, asked for as long as a sync has.
pub struct Local {
    dir: PathBuf,
    model: String,
    worker: Option<Worker>,
    /// Why the worker is not asked any more in this run, once it failed.
    failed: Option<String>,
    /// When the sync's time for it is up. None for one that asks about
    /// everything (`--force`): then only a worker that says nothing for
    /// `STALLED` is given up on.
    until: Option<Instant>,
    /// What it said of each command in this run: the same command is run
    /// many times over. None for one it could not read.
    answers: HashMap<String, Option<Activity>>,
}

impl Local {
    /// How long the worker may take over what it is asked next.
    fn left(&self) -> Duration {
        match self.until {
            Some(until) => until.saturating_duration_since(Instant::now()),
            None => STALLED,
        }
    }

    /// The worker gave no answer: it is stopped, since what it says late
    /// would be taken for the answer to the next command. Out of time, no
    /// more is asked in this run; failed, why is kept.
    fn stopped(&mut self, stop: Stop) {
        self.worker = None;
        match (stop, self.until) {
            (Stop::Late, Some(_)) => self.until = Some(Instant::now()),
            (Stop::Late, None) => {
                self.failed = Some("the worker did not answer for two minutes".into())
            }
            (Stop::Failed(why), _) => self.failed = Some(why),
        }
    }

    fn answer(&mut self, command: &str) -> Option<Activity> {
        if let Some(known) = self.answers.get(command) {
            return known.clone();
        }
        if self.failed.is_some() || self.left().is_zero() {
            return None;
        }
        if self.worker.is_none() {
            match Worker::start(&self.dir, &self.model, self.left()) {
                Ok(worker) => self.worker = Some(worker),
                Err(stop) => {
                    self.stopped(stop);
                    return None;
                }
            }
        }
        let wait = self.left();
        match self.worker.as_mut()?.answer(command, &self.model, wait) {
            Ok(answer) => {
                self.answers.insert(command.to_string(), answer.clone());
                answer
            }
            Err(stop) => {
                self.stopped(stop);
                None
            }
        }
    }
}

/// What a sync does about the activity of shell commands.
pub enum Namer {
    /// Nothing: no model here, and no server asked.
    Off,
    /// Keep the commands of sessions in the cloud whole, for the server.
    Keep,
    Local(Box<Local>),
}

impl Namer {
    /// As this machine is set up: the commands kept for the server in a
    /// cloud session that asks for it, the model here where there is one.
    /// `force` asks the model about every command, however long that takes.
    pub fn new(data_dir: &Path, keep: bool, force: bool, waited: bool) -> Namer {
        if keep {
            return Namer::Keep;
        }
        let dir = dir(data_dir);
        let Some(model) = installed(&dir) else {
            return Namer::Off;
        };
        let patience = if waited { WAITED_FOR } else { PATIENT };
        Namer::Local(Box::new(Local {
            dir,
            model,
            worker: None,
            failed: None,
            until: (!force).then(|| Instant::now() + patience),
            answers: HashMap::new(),
        }))
    }

    /// Why the model stopped being asked in this run, if it failed.
    pub fn failed(&self) -> Option<&str> {
        match self {
            Namer::Local(local) => local.failed.as_deref(),
            _ => None,
        }
    }

    /// Give the shell commands of `session` their activity, or keep them
    /// whole for the server. `commands` are the whole commands by tool call;
    /// `before` is the session as it was last kept, whose answers stand.
    pub fn name(
        &mut self,
        session: &mut Session,
        commands: &HashMap<String, String>,
        before: Option<&Session>,
    ) {
        let cloud = session.runtime.is_some();
        let kept: HashMap<_, _> = before
            .map(|before| {
                before
                    .tool_calls
                    .iter()
                    .filter_map(|call| {
                        Some((
                            call.tool_use_id.as_str(),
                            (call.retry_key.as_ref(), call.activity.as_ref()?),
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        for call in session
            .tool_calls
            .iter_mut()
            .filter(|c| SHELL.contains(&c.tool.as_str()))
        {
            // One an importer cut short (OpenCode's, past 500 bytes) is not
            // the whole command: what it ends with is what would be missed.
            // One longer than the worker reads is neither asked nor sent.
            let command = commands.get(&call.tool_use_id).filter(|command| {
                !command.trim().is_empty() && !command.ends_with('…') && command.len() <= MOST_BYTES
            });
            // A hook can change the command after the first capture.
            // Older sessions have no key and can only be matched by ID.
            let was = kept
                .get(call.tool_use_id.as_str())
                .copied()
                .and_then(|(key, answer)| {
                    key.zip(call.retry_key.as_ref())
                        .is_none_or(|(a, b)| a == b)
                        .then_some(answer)
                });
            match self {
                Namer::Off => call.activity = was.cloned(),
                Namer::Keep => {
                    call.activity = was.cloned();
                    if cloud {
                        call.command = command.cloned();
                    }
                }
                Namer::Local(local) => {
                    // An answer of this model stands; one of another is kept
                    // until this one has answered.
                    call.activity = match was {
                        Some(was) if was.model == local.model => Some(was.clone()),
                        _ => command
                            .and_then(|command| local.answer(command))
                            .or_else(|| was.cloned()),
                    };
                }
            }
        }
    }
}

/// Hooks may rewrite a command after PreToolUse. Prefer the actual
/// command reported on completion for both retries and activity.
pub(crate) fn completed_command(event: &Value) -> Option<&str> {
    if event["origin"] != "transcript"
        && matches!(
            event["hook"].as_str(),
            Some("PostToolUse" | "PostToolUseFailure")
        )
    {
        event["payload"]["tool_input"]["command"]
            .as_str()
            .filter(|s| !s.is_empty())
    } else {
        None
    }
}

/// The whole command of each shell call in a capture's events, by tool call.
pub fn commands(events: &[Value]) -> HashMap<String, String> {
    let mut found = HashMap::new();
    for event in events {
        let p = &event["payload"];
        if let (Some(id), Some(command)) = (
            p["tool_use_id"].as_str(),
            p["tool_input"]["command"].as_str(),
        ) {
            if let Some(executed) = completed_command(event) {
                found.insert(id.to_string(), executed.to_string());
            } else {
                found
                    .entry(id.to_string())
                    .or_insert_with(|| command.to_string());
            }
        }
    }
    found
}

/// Put the model in `from` (a folder with the model, its tokenizer and
/// policy, the ONNX Runtime library and the worker) where syncs find it, and
/// ask it one command to see that it answers. Returns the model's name.
pub fn install(data_dir: &Path, from: &Path) -> Result<String> {
    for file in FILES {
        ensure!(
            from.join(file).is_file(),
            "{} has no {file}",
            from.display()
        );
    }
    let to = dir(data_dir);
    // Its own, while another install may be putting one in place too.
    clear_stopped_downloads(data_dir);
    let new = to.with_extension(format!("new-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&new);
    // Readable only by whoever this is, as everything else kept here.
    crate::paths::create_private_dir(&new)?;
    // Whatever fails from here on, nothing half made is left behind.
    let checked = (|| -> Result<String> {
        for file in FILES {
            std::fs::copy(from.join(file), new.join(file))
                .with_context(|| format!("{file} could not be copied"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = if file == WORKER { 0o700 } else { 0o600 };
                std::fs::set_permissions(new.join(file), std::fs::Permissions::from_mode(mode))?;
            }
        }
        // The notices of the worker and the library, where the folder has them.
        for notice in NOTICES.iter().filter(|notice| from.join(notice).is_file()) {
            std::fs::copy(from.join(notice), new.join(notice))
                .with_context(|| format!("{notice} could not be copied"))?;
            private_file(&new.join(notice))?;
        }
        let model = installed(&new).context("policy.json names no model")?;
        // Answers are uploaded under this name, and a server keeps them only under such a one.
        if !is_model_name(&model) {
            anyhow::bail!(
                "the model's name in policy.json, {model:?}, is not one a server keeps answers under: \
                 letters, digits, '.', '_' and '-', at most 64"
            );
        }
        // Nor one whose activities a server would not keep: their names, and how many.
        if let Some(names) = activity_names(&new) {
            if let Some(name) = names.iter().find(|name| !looks_like_a_name(name)) {
                anyhow::bail!(
                    "policy.json names an activity {name:?}, which is not one a server keeps: \
                     lower case letters, digits, '_' and '-', at most 32, beginning with a letter"
                );
            }
            if names.len() > MOST_LABELS {
                anyhow::bail!(
                    "policy.json names {} activities, more than the {MOST_LABELS} a server keeps",
                    names.len()
                );
            }
        }
        let why = |stop: Stop| match stop {
            Stop::Late => anyhow!("the worker did not answer in two minutes"),
            Stop::Failed(why) => anyhow!(why),
        };
        let mut worker = Worker::start(&new, &model, STALLED).map_err(why)?;
        let said = worker.answer("git status", &model, STALLED).map_err(why)?;
        if let Some(why) = &worker.could_not_read {
            anyhow::bail!("the model could not read `git status`: {why}");
        }
        ensure!(
            said.and_then(|said| said.labels)
                .is_some_and(|labels| labels == ["git"]),
            "the model does not read `git status` as git"
        );
        Ok(model)
    })();
    let model = match checked {
        Ok(model) => model,
        Err(err) => {
            let _ = std::fs::remove_dir_all(&new);
            return Err(err);
        }
    };
    // The model there is moved aside, not deleted, until the new one is in
    // its place: one that cannot be moved (a sync's worker holds it open, on
    // Windows) is left as it was, and so is it when the new one cannot be.
    // Never one already there: it may be a model that could not be put back
    // (by a process whose number this one has again).
    let mut old = to.with_extension(format!("old-{}", std::process::id()));
    let mut again = 0;
    while old.exists() {
        again += 1;
        old = to.with_extension(format!("old-{}-{again}", std::process::id()));
    }
    let had = to.exists();
    if had {
        if let Err(err) = std::fs::rename(&to, &old) {
            let _ = std::fs::remove_dir_all(&new);
            return Err(anyhow!(
                "the model there could not be replaced, and is as it was: {err}"
            ));
        }
    }
    if let Err(err) = std::fs::rename(&new, &to) {
        let _ = std::fs::remove_dir_all(&new);
        if had {
            std::fs::rename(&old, &to).with_context(|| {
                format!(
                    "the model could not be put back; it is in {}",
                    old.display()
                )
            })?;
        }
        return Err(anyhow!("the model could not be put in place: {err}"));
    }
    let _ = std::fs::remove_dir_all(&old);
    Ok(model)
}

/// Take the model away again. False if there was none.
pub fn remove(data_dir: &Path) -> Result<bool> {
    clear_stopped_downloads(data_dir);
    let dir = dir(data_dir);
    if !dir.exists() {
        return Ok(false);
    }
    std::fs::remove_dir_all(&dir)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::ToolCall;
    use serde_json::json;

    fn shell(id: &str) -> ToolCall {
        ToolCall {
            tool_use_id: id.into(),
            tool: SHELL[0].into(),
            ..Default::default()
        }
    }

    fn of(tool_calls: Vec<ToolCall>) -> Session {
        Session {
            tool_calls,
            ..Default::default()
        }
    }

    fn said(labels: &[&str], model: &str) -> Activity {
        Activity {
            labels: Some(labels.iter().map(|l| l.to_string()).collect()),
            confidence: 0.9,
            model: model.into(),
        }
    }

    #[test]
    fn the_whole_command_of_a_call_is_read_from_its_events() {
        let long = "x".repeat(500);
        let events = vec![
            json!({ "payload": { "tool_use_id": "t1", "tool_input": { "command": long } } }),
            json!({ "payload": { "tool_use_id": "t1", "tool_input": { "command": "later" } } }),
            json!({ "payload": { "tool_use_id": "t2", "tool_input": { "file_path": "a" } } }),
        ];
        let found = commands(&events);
        assert_eq!(found.len(), 1);
        assert_eq!(found["t1"], long);
    }

    #[test]
    fn without_a_model_no_command_is_kept_and_what_was_said_before_stands() {
        let commands = HashMap::from([("t1".to_string(), "cargo test".to_string())]);
        let mut before = of(vec![shell("t1")]);
        before.tool_calls[0].activity = Some(said(&["test"], "m1"));
        let mut session = of(vec![shell("t1"), shell("t2")]);
        Namer::Off.name(&mut session, &commands, Some(&before));
        assert_eq!(session.tool_calls[0].activity, Some(said(&["test"], "m1")));
        assert_eq!(session.tool_calls[1].activity, None);
        assert!(session.tool_calls.iter().all(|call| call.command.is_none()));
    }

    #[test]
    fn a_rewritten_command_does_not_inherit_the_requested_commands_activity() {
        let mut before = of(vec![shell("t1")]);
        before.tool_calls[0].retry_key = crate::normalize::command_key("cargo build");
        before.tool_calls[0].activity = Some(said(&["build"], "m1"));
        let mut session = of(vec![shell("t1")]);
        session.tool_calls[0].retry_key = crate::normalize::command_key("cargo test");
        Namer::Off.name(&mut session, &HashMap::new(), Some(&before));
        assert!(session.tool_calls[0].activity.is_none());
    }

    #[test]
    fn commands_are_kept_whole_only_for_a_session_in_the_cloud() {
        let commands = HashMap::from([
            ("t1".to_string(), "cargo test".to_string()),
            // Empty, or cut short by an importer: neither is a whole command.
            ("t2".to_string(), "  ".to_string()),
            ("t4".to_string(), "echo a long one…".to_string()),
            ("t3".to_string(), "not a shell call".to_string()),
            // Longer than the worker reads.
            ("t5".to_string(), "x".repeat(MOST_BYTES + 1)),
        ]);
        let calls = || {
            let mut other = shell("t3");
            other.tool = "Read".into();
            vec![shell("t1"), shell("t2"), other, shell("t4"), shell("t5")]
        };
        let mut local = of(calls());
        Namer::Keep.name(&mut local, &commands, None);
        assert!(local.tool_calls.iter().all(|call| call.command.is_none()));

        let mut cloud = Session {
            runtime: Some(Default::default()),
            ..of(calls())
        };
        Namer::Keep.name(&mut cloud, &commands, None);
        let kept: Vec<_> = cloud
            .tool_calls
            .iter()
            .map(|c| c.command.as_deref())
            .collect();
        assert_eq!(kept, [Some("cargo test"), None, None, None, None]);
    }

    #[test]
    fn a_model_that_cannot_be_started_is_asked_once_and_leaves_the_rest_alone() {
        let dir = tempfile::tempdir().unwrap();
        let mut namer = Namer::Local(Box::new(Local {
            dir: dir.path().to_path_buf(),
            model: "m2".into(),
            worker: None,
            failed: None,
            until: None,
            answers: HashMap::new(),
        }));
        let commands = HashMap::from([
            ("t1".to_string(), "cargo test".to_string()),
            ("t2".to_string(), "ls".to_string()),
        ]);
        let mut before = of(vec![shell("t1")]);
        before.tool_calls[0].activity = Some(said(&["test"], "m1"));
        let mut session = of(vec![shell("t1"), shell("t2")]);
        namer.name(&mut session, &commands, Some(&before));
        // The earlier model's answer is kept until this one gives its own.
        assert_eq!(session.tool_calls[0].activity, Some(said(&["test"], "m1")));
        assert_eq!(session.tool_calls[1].activity, None);
        assert!(namer
            .failed()
            .is_some_and(|why| why.contains("could not be started")));
    }

    /// A folder whose worker is a shell script: what it does once started.
    #[cfg(unix)]
    fn scripted(body: &str, until: Option<Instant>) -> (tempfile::TempDir, Local) {
        let dir = tempfile::tempdir().unwrap();
        // Written by a child, and not by this process: a file this process
        // has open for writing cannot be run while another test's child,
        // started meanwhile, still holds it ("Text file busy").
        let mut writer = Command::new("sh")
            .args(["-c", "cat > \"$0\" && chmod 755 \"$0\""])
            .arg(dir.path().join(WORKER))
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        write!(writer.stdin.take().unwrap(), "#!/bin/sh\n{body}\n").unwrap();
        assert!(writer.wait().unwrap().success());
        let local = Local {
            dir: dir.path().to_path_buf(),
            model: "m1".into(),
            worker: None,
            failed: None,
            until,
            answers: HashMap::new(),
        };
        (dir, local)
    }

    #[cfg(unix)]
    #[test]
    fn the_worker_is_asked_a_line_at_a_time_and_the_same_command_once() {
        let counting = r#"echo '{"model":"m1"}'
n=0
while read -r line; do
  n=$((n+1))
  echo "{\"labels\":[\"git\"],\"confidence\":0.5$n}"
done"#;
        let (_dir, mut local) = scripted(counting, None);
        let first = local.answer("git status").unwrap();
        assert_eq!(first.labels, Some(vec!["git".to_string()]));
        assert_eq!((first.confidence, first.model.as_str()), (0.51, "m1"));
        assert_eq!(local.answer("git log").unwrap().confidence, 0.52);
        // Asked before in this run: the worker is not asked again.
        assert_eq!(local.answer("git status").unwrap().confidence, 0.51);
        assert_eq!(local.failed, None);
    }

    #[cfg(unix)]
    #[test]
    fn a_command_longer_than_the_worker_reads_is_not_asked_on_a_machine_either() {
        let (_dir, local) = scripted(
            "echo '{\"model\":\"m1\"}'\nwhile read -r line; do echo '{\"labels\":[\"git\"],\"confidence\":0.5}'; done",
            None,
        );
        let mut namer = Namer::Local(Box::new(local));
        let commands = HashMap::from([
            ("t1".to_string(), "x".repeat(MOST_BYTES + 1)),
            ("t2".to_string(), "git status".to_string()),
        ]);
        let mut session = of(vec![shell("t1"), shell("t2")]);
        namer.name(&mut session, &commands, None);
        assert_eq!(session.tool_calls[0].activity, None);
        assert!(session.tool_calls[1].activity.is_some());
        let Namer::Local(local) = &namer else {
            unreachable!()
        };
        assert_eq!(local.answers.len(), 1, "the long one was asked");
    }

    #[cfg(unix)]
    #[test]
    fn a_command_the_worker_cannot_read_leaves_the_next_to_be_asked() {
        let picky = r#"echo '{"model":"m1"}'
while read -r line; do
  case "$line" in
    *odd*) echo '{"error":"no"}' ;;
    *) echo '{"labels":["git"],"confidence":0.5}' ;;
  esac
done"#;
        let (_dir, mut local) = scripted(picky, None);
        assert_eq!(local.answer("an odd one"), None);
        assert!(local.answer("git status").is_some());
        assert_eq!(local.failed, None);
        // Not asked again in this run.
        assert_eq!(local.answers.get("an odd one"), Some(&None));
    }

    #[cfg(unix)]
    #[test]
    fn a_download_is_installed_only_as_the_checksums_this_build_names() {
        use sha2::{Digest, Sha256};
        let Some(archive) = runtime_archive() else {
            return;
        };
        let sum = |path: &Path| -> String {
            Sha256::digest(std::fs::read(path).unwrap())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        let places = tempfile::tempdir().unwrap();
        // A worker archive, as a release has it, with its notices.
        let pack = places.path().join("pack");
        std::fs::create_dir_all(&pack).unwrap();
        // As the real one, it says so when started without a model.
        let (worker, _) = scripted(
            "[ -f \"$1/policy.json\" ] || { echo 'policy.json could not be read' >&2; exit 1; }\necho '{\"model\":\"m1\"}'\nwhile read -r line; do echo '{\"labels\":[\"git\"],\"confidence\":0.5}'; done",
            None,
        );
        std::fs::copy(worker.path().join(WORKER), pack.join(WORKER)).unwrap();
        std::fs::write(pack.join(LIBRARY), "").unwrap();
        for notice in NOTICES {
            std::fs::write(pack.join(notice), notice).unwrap();
        }
        let version = "9.9.9";
        let release = places.path().join("release");
        let packed = release.join(format!("v{version}")).join(&archive);
        std::fs::create_dir_all(packed.parent().unwrap()).unwrap();
        let tar = |members: &[&str]| {
            assert!(Command::new("tar")
                .arg("-czf")
                .arg(&packed)
                .arg("-C")
                .arg(&pack)
                .args(members)
                .status()
                .unwrap()
                .success());
        };
        let all: Vec<&str> = [WORKER, LIBRARY].into_iter().chain(NOTICES).collect();
        tar(&all);
        // The model's files, and the checksums a build would name for them.
        let model = places.path().join("model");
        std::fs::create_dir_all(&model).unwrap();
        std::fs::write(model.join("policy.json"), r#"{"model":"m1"}"#).unwrap();
        std::fs::write(model.join("tokenizer.json"), "{}").unwrap();
        std::fs::write(model.join("model.onnx"), "weights").unwrap();
        let pins: Vec<(String, String)> = ["policy.json", "tokenizer.json", "model.onnx"]
            .iter()
            .map(|file| (file.to_string(), sum(&model.join(file))))
            .collect();
        let pinned: Vec<(&str, &str)> =
            pins.iter().map(|(f, s)| (f.as_str(), s.as_str())).collect();
        let runtime = format!("{}  {archive}\n", sum(&packed));
        let sources = |runtime_sums| Sources {
            release: format!("file://{}", release.display()),
            model: format!("file://{}", model.display()),
            model_files: &pinned,
            runtime_sums: Some(runtime_sums),
        };

        let data = places.path().join("data");
        // What installs that were stopped left behind: one of an earlier
        // build, and one of a process that is gone.
        for stopped in ["activity.download", "activity.download-4194000"] {
            std::fs::create_dir_all(data.join(stopped)).unwrap();
            std::fs::write(data.join(stopped).join("model.onnx"), "half").unwrap();
        }
        let leftovers = || {
            std::fs::read_dir(&data)
                .unwrap()
                .flatten()
                .filter(|e| {
                    e.file_name()
                        .to_string_lossy()
                        .starts_with("activity.download")
                })
                .count()
        };
        let ok = sources(&runtime);
        assert!(matches!(
            download_with(&data, version, &ok).unwrap(),
            Downloaded::Installed { model, kept: false } if model == "m1"
        ));
        let there = dir(&data);
        assert!(there.join(WORKER).is_file());
        for notice in NOTICES {
            assert!(there.join(notice).is_file(), "{notice}");
        }
        assert_eq!(leftovers(), 0);
        assert_eq!(outdated_with(&data, &pinned), Some(false));
        assert_eq!(outdated_with(&data, &[("model.onnx", "0")]), Some(true));
        // The same again: nothing is downloaded.
        assert!(matches!(
            download_with(&data, version, &ok).unwrap(),
            Downloaded::Already(_)
        ));
        // A newer worker with the same model: the model installed is kept,
        // not downloaded (it is nowhere to be downloaded from here).
        std::fs::write(pack.join(LIBRARY), "newer").unwrap();
        tar(&all);
        let newer = format!("{}  {archive}\n", sum(&packed));
        let mut worker_only = sources(&newer);
        worker_only.model = "file:///nowhere".to_string();
        assert!(matches!(
            download_with(&data, version, &worker_only).unwrap(),
            Downloaded::Installed { kept: true, .. }
        ));
        assert_eq!(std::fs::read(there.join(LIBRARY)).unwrap(), b"newer");
        assert_eq!(std::fs::read(there.join("model.onnx")).unwrap(), b"weights");
        // An installed model file that is not as it was installed is
        // downloaded again, not trusted, nor in the way.
        std::fs::write(there.join("model.onnx"), "damaged").unwrap();
        std::fs::write(pack.join(LIBRARY), "newest").unwrap();
        tar(&all);
        let newest = format!("{}  {archive}\n", sum(&packed));
        assert!(matches!(
            download_with(&data, version, &sources(&newest)).unwrap(),
            Downloaded::Installed { kept: false, .. }
        ));
        assert_eq!(std::fs::read(there.join("model.onnx")).unwrap(), b"weights");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for kept in ["source", "NOTICE"] {
                let mode = std::fs::metadata(there.join(kept))
                    .unwrap()
                    .permissions()
                    .mode();
                assert_eq!(mode & 0o777, 0o600, "{kept}");
            }
        }
        let ok = sources(&newest);
        // A model file that is not the one the build names is not installed.
        std::fs::write(model.join("model.onnx"), "other weights").unwrap();
        std::fs::remove_file(there.join("source")).unwrap();
        let err = download_with(&data, version, &ok).unwrap_err().to_string();
        assert!(err.contains("model.onnx does not match"), "{err}");
        std::fs::write(model.join("model.onnx"), "weights").unwrap();

        // An archive that is not the one the build names is not installed;
        // the model there stays.
        std::fs::write(pack.join(LIBRARY), "other").unwrap();
        tar(&all);
        let err = download_with(&data, version, &ok).unwrap_err().to_string();
        assert!(err.contains(&format!("{archive} does not match")), "{err}");
        assert_eq!(installed(&there).as_deref(), Some("m1"));
        assert_eq!(std::fs::read(there.join(LIBRARY)).unwrap(), b"newest");

        // Nor one whose worker points elsewhere, checksum or not.
        std::fs::remove_file(pack.join(WORKER)).unwrap();
        std::os::unix::fs::symlink("/bin/sh", pack.join(WORKER)).unwrap();
        tar(&all);
        let relinked = format!("{}  {archive}\n", sum(&packed));
        let linked = sources(&relinked);
        let err = download_with(&data, version, &linked)
            .unwrap_err()
            .to_string();
        assert!(err.contains("is not a file"), "{err}");
        assert_eq!(leftovers(), 0);

        // Nor one this machine cannot run (a glibc too old): found out
        // before the model is downloaded.
        std::fs::remove_file(pack.join(WORKER)).unwrap();
        std::fs::write(
            pack.join(WORKER),
            "#!/bin/sh\necho 'version `GLIBC_2.34` not found' >&2\nexit 1\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(pack.join(WORKER), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        tar(&all);
        let unrunnable = format!("{}  {archive}\n", sum(&packed));
        let mut away = sources(&unrunnable);
        away.model = "file:///nowhere".to_string();
        let err = download_with(&data, version, &away)
            .unwrap_err()
            .to_string();
        assert!(err.contains("cannot run the worker"), "{err}");
        assert!(err.contains("GLIBC_2.34"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn labels_that_are_not_the_models_activities_are_no_answer() {
        // Says back what it is asked, as labels or as one label; and reads "git" as git.
        let echoing = r#"echo '{"model":"m1"}'
while read -r line; do
  case "$line" in
    *push*) echo "{\"labels\":[$line],\"confidence\":0.9}" ;;
    *pull*) echo "{\"labels\":$line,\"confidence\":0.9}" ;;
    *) echo '{"labels":["git"],"confidence":0.5}' ;;
  esac
done"#;
        let (dir, mut local) = scripted(echoing, None);
        assert_eq!(local.answer("git push origin main"), None);
        assert_eq!(local.answer("git pull origin main"), None);
        assert_eq!(local.failed, None, "what it said back is not kept as why");
        assert!(local.answer("git status").is_some());
        // With a policy that lists its activities, only those are labels.
        std::fs::write(
            dir.path().join("policy.json"),
            r#"{"model":"m1","activities":[{"name":"test","of":["test"]}]}"#,
        )
        .unwrap();
        let (_other, mut listed) = scripted(echoing, None);
        listed.dir = dir.path().to_path_buf();
        assert_eq!(listed.answer("git log"), None);
        assert_eq!(listed.failed, None, "the worker started, and answered");
        // A label the policy lists is kept.
        let testing = r#"echo '{"model":"m1"}'
while read -r line; do echo '{"labels":["test"],"confidence":0.6}'; done"#;
        let (tests, mut kept) = scripted(testing, None);
        std::fs::copy(
            dir.path().join("policy.json"),
            tests.path().join("policy.json"),
        )
        .unwrap();
        let said = kept.answer("cargo test").expect("an answer");
        assert_eq!(said.labels, Some(vec!["test".to_string()]));
    }

    #[cfg(unix)]
    #[test]
    fn a_worker_that_is_gone_or_reads_nothing_does_not_end_or_hold_the_sync() {
        // Gone after its first answer: the next question is written to nobody.
        let leaving = r#"echo '{"model":"m1"}'
read -r line
echo '{"labels":["git"],"confidence":0.5}'"#;
        let (_dir, mut local) = scripted(leaving, None);
        assert!(local.answer("git status").is_some());
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(local.answer("git log"), None);
        assert_eq!(local.failed.as_deref(), Some("the worker stopped"));

        // There, and reading nothing: a command larger than a pipe holds is not waited on.
        let deaf = "echo '{\"model\":\"m1\"}'\nsleep 30";
        let started = Instant::now();
        let (_dir, mut local) = scripted(deaf, Some(started + Duration::from_millis(400)));
        assert_eq!(local.answer(&"x".repeat(400_000)), None);
        assert!(started.elapsed() < Duration::from_secs(10));

        // One that says something else first is not waited on for why.
        let (_dir, mut local) = scripted("echo 'a banner'\nsleep 30", None);
        let started = Instant::now();
        assert_eq!(local.answer("git status"), None);
        assert!(local.failed.is_some());
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn a_worker_that_says_nothing_is_waited_for_only_as_long_as_the_sync_has() {
        let silent = "echo '{\"model\":\"m1\"}'\nsleep 30";
        let started = Instant::now();
        let until = started + Duration::from_millis(300);
        let (_dir, mut local) = scripted(silent, Some(until));
        assert_eq!(local.answer("git status"), None);
        // Out of time is not a failure: nothing more is asked, and nothing is said.
        assert_eq!(local.answer("ls"), None);
        assert_eq!(local.failed, None);
        assert!(local.worker.is_none());
        assert!(started.elapsed() < Duration::from_secs(10));

        // One that never becomes ready is the same.
        let (_dir, mut local) = scripted(
            "sleep 30",
            Some(Instant::now() + Duration::from_millis(300)),
        );
        assert_eq!(local.answer("git status"), None);
        assert_eq!(local.failed, None);
        // One that stops says why.
        let (_dir, mut local) = scripted("echo 'no model here' >&2; exit 1", None);
        assert_eq!(local.answer("git status"), None);
        assert!(local.failed.unwrap().contains("no model here"));
    }

    #[test]
    fn a_folder_is_a_model_only_with_everything_in_it() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(installed(dir.path()), None);
        for file in FILES {
            std::fs::write(dir.path().join(file), "{\"model\":\"m1\"}").unwrap();
        }
        assert_eq!(installed(dir.path()).as_deref(), Some("m1"));
        std::fs::remove_file(dir.path().join("model.onnx")).unwrap();
        assert_eq!(installed(dir.path()), None);
        // What is not a model is not installed, and nothing is left behind.
        let data = tempfile::tempdir().unwrap();
        assert!(install(data.path(), dir.path()).is_err());
        assert!(!super::dir(data.path()).exists());
        assert!(!remove(data.path()).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_model_is_installed_privately_and_replaces_the_one_there_only_once_it_answers() {
        use std::os::unix::fs::PermissionsExt;
        // A folder whose worker says it is `says` and reads every command as git.
        let folder = |model: &str, says: &str| {
            let worker = format!(
                "echo '{{\"model\":\"{says}\"}}'\nwhile read -r line; do echo '{{\"labels\":[\"git\"],\"confidence\":0.5}}'; done"
            );
            let (dir, _) = scripted(&worker, None);
            for file in FILES.iter().filter(|file| **file != WORKER) {
                let text = if *file == "policy.json" {
                    format!("{{\"model\":\"{model}\"}}")
                } else {
                    String::new()
                };
                std::fs::write(dir.path().join(file), text).unwrap();
            }
            dir
        };
        let data = tempfile::tempdir().unwrap();
        let first = folder("m1", "m1");
        assert_eq!(install(data.path(), first.path()).unwrap(), "m1");
        let there = super::dir(data.path());
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&there), 0o700);
        assert_eq!(mode(&there.join(WORKER)), 0o700);
        assert_eq!(mode(&there.join("model.onnx")), 0o600);

        // One whose worker is another model than its policy says is refused,
        // and the one there stays.
        let wrong = folder("m2", "m3");
        let err = install(data.path(), wrong.path()).unwrap_err().to_string();
        assert!(err.contains("not m2"), "{err}");
        assert_eq!(installed(&there).as_deref(), Some("m1"));
        // So is one whose name no server keeps answers under.
        let odd = folder("acme/cmd:2", "acme/cmd:2");
        let err = install(data.path(), odd.path()).unwrap_err().to_string();
        assert!(
            err.contains("not one a server keeps answers under"),
            "{err}"
        );
        assert_eq!(installed(&there).as_deref(), Some("m1"));
        // And one whose activities a server would not keep.
        let unkept = folder("m4", "m4");
        std::fs::write(
            unkept.path().join("policy.json"),
            r#"{"model":"m4","activities":[{"name":"git","of":["git"]},{"name":"UnitTest","of":["test"]}]}"#,
        )
        .unwrap();
        let err = install(data.path(), unkept.path()).unwrap_err().to_string();
        assert!(err.contains("\"UnitTest\""), "{err}");
        assert_eq!(installed(&there).as_deref(), Some("m1"));

        let second = folder("m2", "m2");
        assert_eq!(install(data.path(), second.path()).unwrap(), "m2");
        assert_eq!(installed(&there).as_deref(), Some("m2"));
        // Nothing of the move is left beside it.
        // A model that could not be put back once, under this process's
        // number, is not removed by an install with that number again.
        let rescued = there.with_extension(format!("old-{}", std::process::id()));
        std::fs::create_dir_all(&rescued).unwrap();
        std::fs::write(rescued.join("model.onnx"), "rescued").unwrap();
        assert_eq!(install(data.path(), second.path()).unwrap(), "m2");
        assert_eq!(
            std::fs::read(rescued.join("model.onnx")).unwrap(),
            b"rescued"
        );
        std::fs::remove_dir_all(&rescued).unwrap();
        let aside = std::fs::read_dir(data.path())
            .unwrap()
            .flatten()
            .filter(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                name.starts_with("activity.old") || name.starts_with("activity.new")
            })
            .count();
        assert_eq!(aside, 0);
    }
}
