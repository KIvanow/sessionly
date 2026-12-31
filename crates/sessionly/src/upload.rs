//! What leaves the machine: turning a local session record into the payload a
//! server receives.
//!
//! Three things happen to every record before upload, whatever the settings:
//! paths are made relative (to the repository, or to the worktree of it they
//! are in), files outside the repository are left out (see `outside`), and
//! the record is marked with the content level it was reduced to. With
//! the default level, `metadata`, every piece of text taken from prompts,
//! commands and output is removed as well.

use std::collections::hash_map::Entry;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;

use anyhow::Result;
use chrono::{DateTime, Utc};

use crate::ledger::Ledger;
use crate::rewrite::REWRITTEN_BELOW;
use crate::session::{
    AddedLines, Content, RewriteFile, RewriteMeasurement, Session, Upload, SCHEMA_VERSION,
};

/// `path` without the machine-specific part: relative to the repository if it
/// is inside it, else `~/…` if it is under the home directory, else unchanged.
pub fn relative_path(path: &str, repo_root: Option<&str>, home: Option<&str>) -> String {
    let inside = |base: &str| -> Option<&str> {
        let base = base.trim_end_matches(['/', '\\']);
        if base.is_empty() {
            return None;
        }
        let rest = path.strip_prefix(base)?;
        match rest.chars().next() {
            None => Some(""),
            Some('/' | '\\') => Some(&rest[1..]),
            Some(_) => None, // `/src/web-old` is not inside `/src/web`
        }
    };
    if let Some(rest) = repo_root.and_then(inside) {
        return if rest.is_empty() {
            ".".into()
        } else {
            rest.to_string()
        };
    }
    if let Some(rest) = home.and_then(inside) {
        return if rest.is_empty() {
            "~".into()
        } else {
            format!("~/{rest}")
        };
    }
    path.to_string()
}

/// Whether a path as `Paths::of` has it is outside the session's repository
/// and its worktrees: left from the home directory (`~/…`) or from the root
/// of the file system (`/tmp/…`, `C:\…`), or relative but above the
/// repository (`../client/x.rs`, `..`), as an agent may name a file, or on
/// the way (`a/../../secret`, `./../x`: `.` and `..` are taken as they read,
/// with nothing on the disk looked at). Only a path relative to the
/// repository and inside it is a file of it. The server tells them apart
/// the same way (`OUTSIDE_REPO` in apps/server/src/within-repo.ts).
pub fn outside(path: &str) -> bool {
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    drive || path.starts_with(['/', '\\', '~']) || escapes(path)
}

/// Whether a relative path goes above where it starts, on the way or at
/// its end, with `.` and `..` taken as they read.
fn escapes(path: &str) -> bool {
    let mut depth = 0i64;
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                depth -= 1;
                if depth < 0 {
                    return true;
                }
            }
            _ => depth += 1,
        }
    }
    false
}

/// A session's paths as uploaded: as `relative_path` has them, but a file in
/// another worktree of the session's repository relative to that
/// worktree's top, where it is the repository's file all the same: an agent
/// given a worktree of its own edits there, and a pull request names the
/// file by its path in the repository. The worktrees are those kept for the
/// session (see `worktrees`) of the repository it ran in: nothing on the
/// disk is looked at, so what is sent does not change once one is removed.
/// A session with none kept of that repository is sent as it always was.
pub struct Paths<'a> {
    root: Option<String>,
    home: Option<&'a str>,
    /// Its repository's kept worktrees' tops and its checkout's, written out.
    tops: Vec<PathBuf>,
    /// Whether `root` is the checkout of the repository kept for it, where
    /// the session has none or one only around the worktree it ran in.
    found: bool,
}

impl<'a> Paths<'a> {
    pub fn new(
        session: &'a Session,
        home: Option<&'a str>,
        worktrees: &[crate::worktrees::Top],
    ) -> Self {
        use crate::worktrees::{absolute, nearest};
        let root = session.repo.as_ref().map(|r| r.root.as_str());
        let kept: Vec<(PathBuf, &str)> = worktrees
            .iter()
            .filter_map(|(top, repo)| Some((absolute(top)?, repo.as_str())))
            .collect();
        // Its repository: its checkout's, as kept, not one it is inside of.
        // Kept as two, it is not known.
        let checkout = root.and_then(absolute);
        let ran_in = session.cwd.as_deref().and_then(absolute);
        let as_kept = checkout
            .as_ref()
            .is_some_and(|checkout| kept.iter().any(|(top, _)| top == checkout));
        let repos: BTreeSet<&str> = match (checkout, ran_in) {
            (Some(checkout), _) if as_kept => kept
                .iter()
                .filter(|(top, _)| *top == checkout)
                .map(|(_, repo)| *repo)
                .collect(),
            // Its checkout not kept, and where it ran in a kept worktree in
            // that checkout's directory: it ran in that worktree, and the
            // checkout is one around it, found once the worktree was gone (a
            // home directory kept in git). One kept above its checkout is
            // another's.
            (Some(checkout), Some(ran_in)) => nearest(
                kept.iter().map(|(top, repo)| (top.as_path(), *repo)),
                &ran_in,
            )
            .into_iter()
            .filter(|(top, _)| top.starts_with(&checkout) && *top != checkout)
            .map(|(_, repo)| repo)
            .collect(),
            // Rebuilt once its checkout was gone, so no repository was found
            // for it: the one where it ran is in.
            (None, Some(ran_in)) => nearest(
                kept.iter().map(|(top, repo)| (top.as_path(), *repo)),
                &ran_in,
            )
            .into_iter()
            .map(|(_, repo)| repo)
            .collect(),
            _ => BTreeSet::new(),
        };
        let (tops, repo): (Vec<PathBuf>, _) = match repos.into_iter().collect::<Vec<_>>().as_slice()
        {
            [repo] => (
                kept.iter()
                    .filter(|(_, of)| of == repo)
                    .map(|(top, _)| top.clone())
                    .collect(),
                Some(*repo),
            ),
            _ => (Vec::new(), None),
        };
        // Where its checkout is not one kept, the repository kept for where
        // it ran is its: that repository's own checkout, as kept, or else
        // the directory its common git directory is the `.git` of.
        let found = repo.filter(|_| !as_kept).and_then(|repo| {
            let common = PathBuf::from(repo);
            let checkout = match tops.iter().find(|top| top.join(".git") == common) {
                Some(top) => top.clone(),
                None if common.file_name()? == ".git" => common.parent()?.to_path_buf(),
                None => return None,
            };
            Some(checkout.to_string_lossy().into_owned())
        });
        Paths {
            root: found.clone().or(root.map(String::from)),
            home,
            tops,
            found: found.is_some(),
        }
    }

    /// The checkout of the repository kept for a session that has none, or
    /// only one around the worktree it ran in: a ledger rebuilt once that
    /// worktree was removed found no other.
    fn found(&self) -> Option<&str> {
        self.root.as_deref().filter(|_| self.found)
    }

    pub fn of(&self, path: &str) -> String {
        use crate::worktrees::nearest;
        if let Some(lexical) = self
            .mapped()
            .then(|| crate::worktrees::absolute(path))
            .flatten()
        {
            let tops = self.tops.iter().map(|top| (top.as_path(), ()));
            if let Some((top, _)) = nearest(tops, &lexical).first() {
                // As a pull request names it, with `/` whatever this machine
                // writes: `src/a.rs`, not `src\a.rs`.
                let rest: Vec<String> = lexical
                    .strip_prefix(top)
                    .unwrap_or(&lexical)
                    .components()
                    .map(|part| part.as_os_str().to_string_lossy().into_owned())
                    .collect();
                return if rest.is_empty() {
                    ".".into()
                } else {
                    rest.join("/")
                };
            }
        }
        relative_path(path, self.root.as_deref(), self.home)
    }

    /// Whether `path` is a file of the session's repository: in its checkout
    /// or in a worktree of it kept for the session.
    pub fn inside(&self, path: &str) -> bool {
        self.keeps(&self.of(path))
    }

    /// Whether a path as `of` has it is a file of the session's repository.
    /// A session in none has no file of one, however its agent named it
    /// (`hello.py`, relative to where it ran).
    pub fn keeps(&self, path: &str) -> bool {
        self.has_repository() && !outside(path)
    }

    /// Whether the lines of a file, its path as `of` has it, go with the
    /// session's: those of the repository's files, and of one under the
    /// home directory (`~/…`), which may be a worktree or a clone of it this
    /// machine does not know (removed before a sync saw it, or from before
    /// worktrees were kept) and a server matches to a pull request by what
    /// its path ends in. Not one from the root of the file system, nor one
    /// that goes above the home directory.
    fn keeps_lines(&self, path: &str) -> bool {
        match path.strip_prefix("~/") {
            Some(rest) => self.has_repository() && !escapes(rest),
            None => self.keeps(path),
        }
    }

    fn has_repository(&self) -> bool {
        self.root.is_some() || self.mapped()
    }

    /// The top of the kept worktree `path` is in, if it is in one.
    pub fn top_of(&self, path: &str) -> Option<&std::path::Path> {
        let lexical = crate::worktrees::absolute(path)?;
        let tops = self.tops.iter().map(|top| (top.as_path(), ()));
        crate::worktrees::nearest(tops, &lexical)
            .first()
            .map(|(top, _)| *top)
    }

    /// Whether any path may be one of another worktree's, and files of two
    /// worktrees one file.
    fn mapped(&self) -> bool {
        !self.tops.is_empty()
    }

    /// `items`, those of one key made one by `add` where files of two
    /// worktrees may be one file, as they come otherwise.
    fn merged<T, K: std::hash::Hash + Eq>(
        &self,
        items: impl IntoIterator<Item = T>,
        key: impl Fn(&T) -> K,
        add: impl Fn(&mut T, T),
    ) -> Vec<T> {
        if self.mapped() {
            merged(items, key, add)
        } else {
            items.into_iter().collect()
        }
    }
}

/// `items` with those of one key made one by `add`, in the order each key
/// was first seen: what two worktrees have of one file of the repository.
fn merged<T, K: std::hash::Hash + Eq>(
    items: impl IntoIterator<Item = T>,
    key: impl Fn(&T) -> K,
    add: impl Fn(&mut T, T),
) -> Vec<T> {
    let mut out: Vec<T> = Vec::new();
    let mut at = HashMap::new();
    for item in items {
        match at.entry(key(&item)) {
            Entry::Occupied(i) => add(&mut out[*i.get()], item),
            Entry::Vacant(slot) => {
                slot.insert(out.len());
                out.push(item);
            }
        }
    }
    out
}

/// The record as it may be uploaded at the given content level, with paths
/// as `paths` has them.
pub fn redact(session: &Session, content: Content, paths: &Paths) -> Session {
    if content == Content::Local {
        return session.clone();
    }
    let mut s = session.clone();
    s.content = content;
    // A whole command goes only to a server that reads commands (`run`).
    for call in &mut s.tool_calls {
        call.command = None;
    }

    // Only the repository's files: one elsewhere (a scratch file in `/tmp`,
    // a note in the home directory) is no work on it, and its path may say
    // more of the person than a file of the repository does.
    let before = s.files.len();
    let files = std::mem::take(&mut s.files)
        .into_iter()
        .map(|mut file| {
            file.path = paths.of(&file.path);
            file
        })
        .filter(|file| paths.keeps(&file.path));
    // A file edited in two worktrees is one file of the repository.
    s.files = paths.merged(
        files,
        |file| file.path.clone(),
        |one, file| {
            one.reads += file.reads;
            one.writes += file.writes;
            one.created |= file.created;
            one.lines_added += file.lines_added;
            one.lines_removed += file.lines_removed;
        },
    );
    if s.files.len() < before {
        // As `normalize` counts them, of the files as they are now.
        s.counts.files_read = s.files.iter().filter(|f| f.reads > 0).count() as u64;
        s.counts.files_changed = s.files.iter().filter(|f| f.writes > 0).count() as u64;
        s.counts.lines_added = s.files.iter().map(|f| f.lines_added).sum();
        s.counts.lines_removed = s.files.iter().map(|f| f.lines_removed).sum();
    }
    for call in &mut s.tool_calls {
        call.file_path = call
            .file_path
            .as_deref()
            .map(|p| paths.of(p))
            .filter(|p| paths.keeps(p));
    }
    // Where a review's findings point, by the file's path in the repository.
    // One outside it is no line of a pull request's, and its path is not sent.
    for run in &mut s.reviews {
        if let Some(list) = &mut run.locations {
            list.retain_mut(|at| match in_repository(&at.path, paths) {
                Some(path) => {
                    at.path = path;
                    true
                }
                None => false,
            });
        }
    }
    let mut seen = HashSet::new();
    s.instruction_files = std::mem::take(&mut s.instruction_files)
        .into_iter()
        .map(|path| paths.of(&path))
        .filter(|path| paths.keeps(path))
        .filter(|path| !paths.mapped() || seen.insert(path.clone()))
        .collect();
    let home = paths.home;
    // The repository root and working directory are only shortened to `~/…`:
    // relative to the repository they would both be ".". On a person's
    // machine they are sent only under the home directory: anywhere else (a
    // scratch directory in `/tmp`, whose name may hold the user's name and
    // the repository's folder, or a checkout in one) the checkout goes by its
    // folder's name, and where it ran not at all. A cloud sandbox holds
    // nothing of the person's: there both go as they are, so that a server
    // can tell where it ran (its tokens cannot read the stop rules).
    let cloud = s.runtime.is_some() || s.machine_id == crate::runtime::CLOUD_MACHINE_ID;
    // Its files are those of the repository kept for it: so is the session,
    // on the branch it was found on, if any, and with the remote its
    // checkout has, if that is there.
    if let Some(root) = paths.found() {
        let checkout = std::path::Path::new(root);
        s.repo = Some(crate::session::Repo {
            root: root.to_string(),
            remote: checkout
                .is_dir()
                .then(|| crate::git::origin_remote(checkout))
                .flatten(),
            branch: s.repo.take().and_then(|repo| repo.branch),
        });
    }
    s.cwd = s.cwd.as_deref().and_then(|p| ran_in(p, home, cloud));
    if let Some(repo) = &mut s.repo {
        repo.root = checkout_of(&repo.root, repo.remote.is_some(), home, cloud);
    }

    if content == Content::Metadata {
        s.title = None;
        for prompt in &mut s.prompts {
            prompt.text.preview.clear();
            // An unsalted hash of a short prompt can be guessed; drop it too.
            prompt.text.sha256.clear();
        }
        for call in &mut s.tool_calls {
            call.input_summary = None;
            call.input_sha256.clear();
            call.error = None;
        }
        for subagent in &mut s.subagents {
            subagent.description = None;
        }
    }
    s
}

/// A finding's file as a path in the repository, as the session's files
/// are sent (`Paths::of` and `Paths::keeps`), with `/` whatever this machine
/// writes. None for one outside the repository, one that climbs out of it, a
/// URL, or any of a session in no repository.
fn in_repository(path: &str, paths: &Paths) -> Option<String> {
    if path.contains("://") {
        return None;
    }
    let path = paths.of(path).replace('\\', "/");
    let path = path.trim_start_matches("./");
    (path != "." && paths.keeps(path)).then(|| path.to_string())
}

/// The directory a session ran in as it is sent: shortened to `~/…` under
/// the home directory, and anywhere else none, but in the cloud.
fn ran_in(cwd: &str, home: Option<&str>, cloud: bool) -> Option<String> {
    let short = relative_path(cwd, None, home);
    (cloud || under_home(&short)).then_some(short)
}

/// A repository's checkout as it is sent: shortened to `~/…` under the home
/// directory, and anywhere else by its folder's name (`wt`), but in the
/// cloud. With no remote (`remote`) to name the repository, the name is
/// followed by a short hash of where the checkout is (`wt-9d1964`): two
/// checkouts of one name in two places are two repositories. A folder named
/// `~`, which a server would read as a home directory kept in git, or with
/// no name (`/`) goes by the hash however it is named.
fn checkout_of(root: &str, remote: bool, home: Option<&str>, cloud: bool) -> String {
    use sha2::{Digest, Sha256};
    let short = relative_path(root, None, home);
    if cloud || under_home(&short) {
        return short;
    }
    let path = match root.trim_end_matches(['/', '\\']) {
        "" => root,
        path => path,
    };
    let name = path.rsplit(['/', '\\']).next().unwrap_or_default();
    let nameless = name.is_empty() || name == "~";
    if remote && !nameless {
        return name.to_string();
    }
    let hash: String = Sha256::digest(path.as_bytes())
        .iter()
        .take(3)
        .map(|b| format!("{b:02x}"))
        .collect();
    if name.is_empty() {
        hash
    } else {
        format!("{name}-{hash}")
    }
}

/// Whether a path as `relative_path` has it is the home directory or in it.
fn under_home(short: &str) -> bool {
    short == "~" || short.starts_with("~/")
}

/// The latest rewrite measurement of a session, with paths as in the
/// uploaded record, and of the repository's files only. `None` if nothing
/// was measured.
fn rewrite_measurement(
    ledger: &Ledger,
    session: &Session,
    paths: &Paths,
    content: Content,
) -> Result<Option<RewriteMeasurement>> {
    let (rows, measured_at) = ledger.rewrite_of(&session.session_id)?;
    if rows.is_empty() {
        return Ok(None);
    }
    // Every copy is the repository's file, as the session's files are, and
    // copies of one file in two worktrees are one. A copy that is gone (its
    // worktree removed since) says nothing of one that is there: it is left
    // out where there is one, or it would count a file twice, or as rewritten.
    // Kept on the machine, every file measured is kept, by its own path.
    let files: Vec<RewriteFile> = rows
        .iter()
        .map(|r| RewriteFile {
            path: paths.of(&r.path),
            lines_added: r.added,
            lines_surviving: r.surviving,
            exists: r.file_exists,
        })
        .filter(|f| content == Content::Local || paths.keeps(&f.path))
        .collect();
    let there: HashSet<String> = files
        .iter()
        .filter(|f| f.exists)
        .map(|f| f.path.clone())
        .collect();
    let files = files
        .into_iter()
        .filter(|f| f.exists || !paths.mapped() || !there.contains(&f.path));
    let files = paths.merged(
        files,
        |file| file.path.clone(),
        |one, file| {
            one.lines_added += file.lines_added;
            one.lines_surviving += file.lines_surviving;
            one.exists |= file.exists;
        },
    );
    let rewritten =
        |added: u64, surviving: u64| (surviving as f64) < REWRITTEN_BELOW * added as f64;
    Ok(Some(RewriteMeasurement {
        measured_at: measured_at
            .and_then(|t| DateTime::parse_from_rfc3339(&t).ok())
            .map(|t| t.with_timezone(&Utc)),
        branch: rows.iter().find_map(|r| r.branch.clone()),
        head: rows.iter().find_map(|r| r.head.clone()),
        files_measured: files.len() as u64,
        files_rewritten: files
            .iter()
            .filter(|f| rewritten(f.lines_added, f.lines_surviving))
            .count() as u64,
        lines_added: files.iter().map(|f| f.lines_added).sum(),
        lines_surviving: files.iter().map(|f| f.lines_surviving).sum(),
        files,
    }))
}

/// The lines the session's agent added to the repository's files, as
/// hashes, with paths as in the uploaded record: those of one model in one file together, whichever
/// worktree they were written in: a line added in each is listed in each,
/// as `AddedLines` says, and as the files' and the rewrite measurement's
/// counts add up what was done in each. Those of a file under the home
/// directory outside the repository go too (see `Paths::keeps_lines`).
fn added_lines(ledger: &Ledger, session: &Session, paths: &Paths) -> Result<Vec<AddedLines>> {
    let lines = ledger
        .lines_of(&session.session_id)?
        .into_iter()
        .filter_map(|file| {
            let path = paths.of(&file.path);
            paths.keeps_lines(&path).then_some((path, file))
        })
        .flat_map(|(path, file)| {
            file.by_model
                .into_iter()
                .map(move |(model, hashes)| (path.clone(), model, hashes))
        });
    let lines = paths.merged(
        lines,
        |(path, model, _)| (path.clone(), model.clone()),
        |one, (_, _, hashes)| one.2.extend(hashes),
    );
    Ok(lines
        .into_iter()
        .map(|(path, model, hashes)| AddedLines {
            path,
            model,
            hashes: hashes.into_iter().map(crate::rewrite::hash_hex).collect(),
        })
        .collect())
}

/// Everything a server gets for one session. `line_hashes` adds the hashes
/// of the lines the agent wrote; `outcomes` what later commits did to them.
pub fn build(
    ledger: &Ledger,
    session: &Session,
    content: Content,
    line_hashes: bool,
    outcomes: bool,
) -> Result<Upload> {
    let home = crate::paths::home_dir().map(|h| h.to_string_lossy().into_owned());
    // A record kept on the machine keeps its paths, and its measurement too.
    let worktrees = match content {
        Content::Local => Vec::new(),
        _ => ledger.worktrees_of(&session.session_id)?,
    };
    let paths = Paths::new(session, home.as_deref(), &worktrees);
    Ok(Upload {
        schema_version: SCHEMA_VERSION,
        session: redact(session, content, &paths),
        rewrite: rewrite_measurement(ledger, session, &paths, content)?,
        lines: if line_hashes && content != Content::Local {
            // An empty measurement clears earlier credit. Disabled hashing
            // omits the field altogether, as older collectors do.
            Some(added_lines(ledger, session, &paths)?)
        } else {
            None
        },
        checkpoints: ledger.checkpoints_of(&session.session_id)?,
        outcomes: if outcomes {
            ledger.outcome_checkpoints_of(&session.session_id)?
        } else {
            Vec::new()
        },
    })
}

/// Whether whole shell commands of `session` are sent to a server that
/// reads them: kept in a cloud sandbox that asked for that (see `activity`).
fn may_send_commands(config: &Config, session: &Session, in_cloud: bool) -> bool {
    config.whole_commands(in_cloud) && session.tool_calls.iter().any(|call| call.command.is_some())
}

/// What `export` prints of a session, by the saved settings: what an upload
/// would send, whole commands and all. Those are asked for only in the
/// environment (`SESSIONLY_COMMANDS`), so whether they are sent is read
/// there, and they are shown when the server named is one that reads them,
/// or when none is named: they would be sent to one that does. With it, a
/// warning when the server could not be asked: they are left out, and an
/// upload sends them once it says it reads them.
pub fn exported(
    ledger: &Ledger,
    session: &Session,
    config: &Config,
    content: Content,
) -> Result<(Upload, Option<String>)> {
    let sending = config.clone().with_environment();
    let mut payload = build(
        ledger,
        session,
        content,
        config.upload_line_hashes,
        config.outcomes,
    )?;
    let mut warning = None;
    if may_send_commands(&sending, session, crate::runtime::in_cloud()) {
        let reads = match &sending.server {
            None => true,
            Some(server) => Client::new(server)
                .says_it_reads_commands()
                .unwrap_or_else(|err| {
                    warning = Some(format!(
                        "{} could not be asked whether it reads whole shell commands ({}): \
                         they are left out here, and an upload sends them once it says it does",
                        server.url, err
                    ));
                    false
                }),
        };
        if reads {
            with_commands(&mut payload, session);
        }
    }
    Ok((payload, warning))
}

/// Put the whole shell commands of `session` into what is sent of it: for a
/// server that names their activity and does not keep them (see `activity`).
fn with_commands(payload: &mut Upload, session: &Session) {
    let whole: HashMap<&str, &String> = session
        .tool_calls
        .iter()
        .filter_map(|call| Some((call.tool_use_id.as_str(), call.command.as_ref()?)))
        .collect();
    for call in &mut payload.session.tool_calls {
        call.command = whole.get(call.tool_use_id.as_str()).map(|c| (*c).clone());
    }
}

/// What is sent of a session, and the hashes of it the server is known to
/// have it as. With outcomes switched off they are not sent, and a server
/// keeps what it has of them: a session that was sent with them, and is
/// the same but for them, is not sent again; one sent without them is, once
/// they are on again.
fn to_send(mut payload: Upload, outcomes: bool) -> (Upload, String, Vec<String>) {
    let whole = payload_hash(&payload);
    if outcomes || payload.outcomes.is_empty() {
        return (payload, whole.clone(), vec![whole]);
    }
    payload.outcomes.clear();
    let without = payload_hash(&payload);
    (payload, without.clone(), vec![without, whole])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::*;

    #[test]
    fn only_a_server_without_the_address_for_commands_is_sent_them_again_without() {
        let refused = |e: SendError| no_address_for_commands(&e);
        // An older server: no such address, or a token that may upload only at the other.
        assert!(refused(SendError::Rejected("HTTP 404: not found".into())));
        assert!(refused(SendError::Auth(
            "HTTP 403: this token only uploads sessions".into()
        )));
        // About this upload (a 403 with a code of its own), or not an answer at all.
        assert!(!refused(SendError::Rejected(
            "HTTP 403: the person this session is filed under was removed".into()
        )));
        assert!(!refused(SendError::Rejected("HTTP 422: no".into())));
        assert!(!refused(SendError::Unavailable("HTTP 503".into())));
    }

    #[test]
    fn makes_paths_relative() {
        let rel = |p: &str| relative_path(p, Some("/home/ann/src/web"), Some("/home/ann"));
        assert_eq!(rel("/home/ann/src/web/app/main.rs"), "app/main.rs");
        assert_eq!(rel("/home/ann/src/web"), ".");
        assert_eq!(rel("/home/ann/src/web-old/x.rs"), "~/src/web-old/x.rs");
        assert_eq!(rel("/home/ann/.claude/CLAUDE.md"), "~/.claude/CLAUDE.md");
        assert_eq!(rel("/home/ann"), "~");
        assert_eq!(rel("/etc/hosts"), "/etc/hosts");
        assert_eq!(rel("already/relative.rs"), "already/relative.rs");
        assert_eq!(relative_path("/a/b", None, None), "/a/b");
        assert_eq!(relative_path("/a/b", Some(""), Some("/")), "/a/b");
        assert_eq!(
            relative_path(
                r"C:\Users\ann\web\src\a.rs",
                Some(r"C:\Users\ann\web"),
                None
            ),
            r"src\a.rs"
        );
    }

    #[test]
    fn a_findings_place_is_sent_by_its_path_in_the_repository_and_one_outside_is_not() {
        let at = |path: &str, line: u64| FindingAt {
            path: path.into(),
            line,
        };
        let mut s = local_record();
        s.reviews = vec![
            ReviewRun {
                findings: Some(12),
                locations: Some(vec![
                    at("src/a.rs", 3),
                    at("./src/b.rs", 4),
                    at("/home/ann/src/web/src/c.rs", 5),
                    at("/home/ann/src/web-old/d.rs", 6),
                    at("/etc/hosts", 7),
                    at("../other/e.rs", 8),
                    at("~/notes.md", 9),
                    at(r"\\server\share\x.rs", 10),
                    at(r"\Users\ann\secret\x.rs", 11),
                    at(r"src\d.rs", 12),
                    at("file:///home/ann/src/web/src/a.rs", 13),
                    at("src/../../x.rs", 14),
                    // a file at the top, as a reply's list of findings names one
                    at("./README.md", 15),
                ]),
                ..Default::default()
            },
            ReviewRun {
                findings: Some(2),
                ..Default::default()
            },
        ];
        let sent = redact_at_home(&s, Content::Metadata);
        assert_eq!(
            sent.reviews[0].locations,
            Some(vec![
                at("src/a.rs", 3),
                at("src/b.rs", 4),
                at("src/c.rs", 5),
                at("src/d.rs", 12),
                at("README.md", 15)
            ])
        );
        // findings said in words: where they point is not known, and not none
        assert_eq!(sent.reviews[1].locations, None);
        let json = serde_json::to_value(&sent.reviews[1]).unwrap();
        assert!(json.get("locations").is_none());
    }

    #[test]
    fn a_path_that_leaves_the_repository_is_outside_it() {
        for path in [
            "/tmp/a.rs",
            "~/notes.md",
            "~",
            r"C:\Users\ann\a.rs",
            r"\\server\share\a",
            "..",
            "../client/x.rs",
            r"..\client\x.rs",
            // above it on the way, however it begins
            "a/../../secret.txt",
            "./../secret",
            r"a\..\..\secret",
            "a/./b/../../../x",
        ] {
            assert!(outside(path), "{path}");
        }
        for path in [
            "src/a.rs",
            ".",
            "CLAUDE.md",
            "..rc",
            "...",
            "a/../b.rs",
            "./src/a.rs",
            "a/b/../../c",
            "a~b",
        ] {
            assert!(!outside(path), "{path}");
        }
    }

    /// `redact` with `/home/ann` the home directory and no worktree known.
    fn redact_at_home(session: &Session, content: Content) -> Session {
        redact(
            session,
            content,
            &Paths::new(session, Some("/home/ann"), &[]),
        )
    }

    /// A record holding a marker string in every content-bearing field.
    fn local_record() -> Session {
        let secret = "SECRET-sk-live-123";
        Session {
            schema_version: SCHEMA_VERSION,
            source: "claude-code".into(),
            session_id: "s1".into(),
            machine_id: "m1".into(),
            title: Some(format!("title {secret}")),
            cwd: Some("/home/ann/src/web/sub".into()),
            repo: Some(Repo {
                root: "/home/ann/src/web".into(),
                remote: Some("github.com/acme/web".into()),
                branch: Some("main".into()),
            }),
            user: Some(User {
                name: Some("Ann".into()),
                email: Some("ann@example.com".into()),
            }),
            prompts: vec![Prompt {
                prompt_id: Some("p1".into()),
                text: Text {
                    sha256: "abc123".into(),
                    chars: 40,
                    preview: format!("deploy with {secret}"),
                },
                outcome: Some(Outcome::Completed),
                ..Default::default()
            }],
            tool_calls: vec![
                ToolCall {
                    tool_use_id: "t1".into(),
                    tool: "Bash".into(),
                    status: ToolStatus::Failed,
                    file_path: Some("/home/ann/src/web/app/main.rs".into()),
                    input_sha256: "def456".into(),
                    input_summary: Some(format!("curl -H 'Authorization: {secret}'")),
                    error: Some(format!("denied: {secret}")),
                    output_bytes: Some(12),
                    ..Default::default()
                },
                ToolCall {
                    tool_use_id: "t2".into(),
                    tool: "Skill".into(),
                    skill: Some("code-review".into()),
                    status: ToolStatus::Ok,
                    ..Default::default()
                },
            ],
            files: vec![FileTouched {
                path: "/home/ann/src/web/app/main.rs".into(),
                writes: 1,
                ..Default::default()
            }],
            subagents: vec![Subagent {
                agent_id: "a1".into(),
                description: Some(format!("look for {secret}")),
                ..Default::default()
            }],
            reviews: vec![review()],
            instruction_files: vec!["/home/ann/.claude/CLAUDE.md".into()],
            counts: Counts {
                prompts: 1,
                tool_calls: 1,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn review() -> ReviewRun {
        ReviewRun {
            id: "t2".into(),
            command: "code-review".into(),
            effort: Some("xhigh".into()),
            pull_number: Some(621),
            subagents: 2,
            estimated_cost_usd: Some(1.5),
            findings: Some(3),
            ..Default::default()
        }
    }

    #[test]
    fn metadata_level_carries_no_text_from_the_session() {
        let record = redact_at_home(&local_record(), Content::Metadata);
        let json = serde_json::to_string(&record).unwrap();
        assert!(!json.contains("SECRET"), "{json}");
        assert!(!json.contains("/home/ann"), "{json}");
        assert!(!json.contains("abc123") && !json.contains("def456"));
        assert_eq!(record.content, Content::Metadata);
        // what a dashboard needs is still there
        assert_eq!(record.prompts[0].text.chars, 40);
        assert_eq!(record.prompts[0].outcome, Some(Outcome::Completed));
        assert_eq!(record.tool_calls[0].tool, "Bash");
        assert_eq!(record.tool_calls[0].status, ToolStatus::Failed);
        assert_eq!(
            record.tool_calls[0].file_path.as_deref(),
            Some("app/main.rs")
        );
        assert_eq!(record.files[0].path, "app/main.rs");
        // skill names and review runs are names and numbers: kept as they are
        assert_eq!(record.tool_calls[1].skill.as_deref(), Some("code-review"));
        assert_eq!(record.reviews, [review()]);
        // the person's own, not the repository's: not sent
        assert!(record.instruction_files.is_empty());
        assert_eq!(record.cwd.as_deref(), Some("~/src/web/sub"));
        let repo = record.repo.unwrap();
        assert_eq!(
            (repo.root.as_str(), repo.remote.as_deref()),
            ("~/src/web", Some("github.com/acme/web"))
        );
        assert_eq!(
            record.user.unwrap().email.as_deref(),
            Some("ann@example.com")
        );
        assert_eq!(
            (record.machine_id.as_str(), record.counts.prompts),
            ("m1", 1)
        );
    }

    #[test]
    fn a_whole_command_is_sent_only_when_it_is_put_back_and_its_activity_always() {
        let mut s = local_record();
        s.tool_calls[0].command = Some("cargo test --all # SECRET".into());
        s.tool_calls[0].retry_key = crate::normalize::command_key("cargo test --all # SECRET");
        s.tool_calls[0].activity = Some(Activity {
            labels: Some(vec!["test".into()]),
            confidence: 0.93,
            model: "command-activity-1".into(),
        });
        for content in [Content::Metadata, Content::Previews] {
            let sent = redact_at_home(&s, content);
            assert_eq!(sent.tool_calls[0].command, None);
            assert_eq!(sent.tool_calls[0].retry_key, s.tool_calls[0].retry_key);
            assert_eq!(sent.tool_calls[0].activity, s.tool_calls[0].activity);
        }
        // As records were before: neither is written where there is none.
        let plain =
            serde_json::to_value(redact_at_home(&local_record(), Content::Metadata)).unwrap();
        assert!(plain["tool_calls"][0].get("command").is_none());
        assert!(plain["tool_calls"][0].get("activity").is_none());

        let mut upload = Upload {
            schema_version: SCHEMA_VERSION,
            session: redact_at_home(&s, Content::Metadata),
            rewrite: None,
            lines: None,
            checkpoints: Vec::new(),
            outcomes: Vec::new(),
        };
        with_commands(&mut upload, &s);
        let whole: Vec<_> = upload
            .session
            .tool_calls
            .iter()
            .map(|call| call.command.as_deref())
            .collect();
        assert_eq!(whole[0], Some("cargo test --all # SECRET"));
        assert!(whole[1..].iter().all(Option::is_none));
    }

    #[test]
    fn whole_commands_are_sent_only_from_a_cloud_installation_that_asked() {
        let mut session = local_record();
        session.tool_calls[0].command = Some("cargo test".into());
        let mut config = Config {
            upload_commands: true,
            machine_id: crate::runtime::CLOUD_MACHINE_ID.into(),
            ..Config::default()
        };
        assert!(may_send_commands(&config, &session, true));
        // Kept in a sandbox, and then no longer in one: not sent, as `settings` says.
        assert!(!may_send_commands(&config, &session, false));
        // A person's machine, though the record holds one.
        config.machine_id = "laptop-1".into();
        assert!(!may_send_commands(&config, &session, true));
        config.machine_id = crate::runtime::CLOUD_MACHINE_ID.into();
        config.upload_commands = false;
        assert!(!may_send_commands(&config, &session, true));
        // Nothing to send.
        config.upload_commands = true;
        session.tool_calls[0].command = None;
        assert!(!may_send_commands(&config, &session, true));
    }

    #[test]
    fn previews_level_keeps_text_but_not_absolute_paths() {
        let record = redact_at_home(&local_record(), Content::Previews);
        assert_eq!(record.content, Content::Previews);
        assert!(record.prompts[0].text.preview.contains("SECRET"));
        assert!(record.tool_calls[0]
            .error
            .as_deref()
            .unwrap()
            .contains("SECRET"));
        assert_eq!(record.prompts[0].text.sha256, "abc123");
        assert_eq!(record.files[0].path, "app/main.rs");
        assert!(!serde_json::to_string(&record)
            .unwrap()
            .contains("/home/ann"));
    }

    #[test]
    fn files_outside_the_repository_are_not_sent_nor_counted() {
        let mut s = local_record();
        let scratch = "/tmp/claude-1000/-home-ann-src-web/s1/scratchpad/review-837.md";
        let touched = |path: &str, reads, writes, lines_added, lines_removed| FileTouched {
            path: path.into(),
            reads,
            writes,
            lines_added,
            lines_removed,
            ..Default::default()
        };
        s.files = vec![
            touched("/home/ann/src/web/app/main.rs", 1, 1, 10, 2),
            touched("/tmp/attr.kggm/github.diff", 0, 1, 2844, 0),
            touched(scratch, 1, 1, 40, 0),
            touched("/home/ann/notes/todo.md", 1, 0, 0, 0),
        ];
        s.counts.files_read = 3;
        s.counts.files_changed = 3;
        s.counts.lines_added = 2894;
        s.counts.lines_removed = 2;
        s.tool_calls[1].file_path = Some(scratch.into());
        s.instruction_files = vec![
            "/home/ann/src/web/CLAUDE.md".into(),
            "/home/ann/.claude/CLAUDE.md".into(),
        ];
        for content in [Content::Metadata, Content::Previews] {
            let record = redact_at_home(&s, content);
            let json = serde_json::to_string(&record).unwrap();
            assert!(!json.contains("/tmp"), "{json}");
            assert!(!json.contains("-home-ann"), "{json}");
            assert!(!json.contains("notes"), "{json}");
            let files: Vec<_> = record.files.iter().map(|f| f.path.as_str()).collect();
            assert_eq!(files, ["app/main.rs"]);
            let c = &record.counts;
            assert_eq!(
                (
                    c.files_read,
                    c.files_changed,
                    c.lines_added,
                    c.lines_removed
                ),
                (1, 1, 10, 2)
            );
            assert_eq!(record.tool_calls[1].file_path, None);
            assert_eq!(record.instruction_files, ["CLAUDE.md"]);
        }
        // A file named into the repository and out of it again.
        let mut escaping = s.clone();
        escaping.files[0].path = "/home/ann/src/web/a/../../secret.txt".into();
        escaping.tool_calls[1].file_path = Some("./../secret.txt".into());
        let record = redact_at_home(&escaping, Content::Metadata);
        assert!(record.files.is_empty());
        assert_eq!(record.tool_calls[1].file_path, None);
        // A session in no repository has no file of one, as an agent names
        // it too (relative to where it ran).
        let mut loose = Session {
            repo: None,
            ..s.clone()
        };
        loose.files.push(touched("hello.py", 0, 1, 3, 0));
        loose.tool_calls[1].file_path = Some("hello.py".into());
        loose.instruction_files.push("CLAUDE.md".into());
        let record = redact_at_home(&loose, Content::Metadata);
        assert!(record.files.is_empty());
        assert_eq!(
            (record.counts.files_changed, record.counts.lines_added),
            (0, 0)
        );
        assert_eq!(record.tool_calls[1].file_path, None);
        assert!(record.instruction_files.is_empty());
        // Kept on the machine: every file, as it was.
        assert_eq!(redact_at_home(&s, Content::Local).files.len(), 4);
    }

    #[test]
    fn the_working_directory_is_sent_only_in_the_repository_or_the_home_directory() {
        let ran = |cwd: &str, root: Option<&str>| {
            let s = Session {
                cwd: Some(cwd.into()),
                repo: root.map(|root| Repo {
                    root: root.into(),
                    ..Default::default()
                }),
                ..local_record()
            };
            redact_at_home(&s, Content::Metadata).cwd
        };
        // A scratch directory names the person, and the repository's folder, in its own name.
        let scratch = "/tmp/claude-1000/-home-ann-src-web/s1/scratchpad";
        assert_eq!(ran(scratch, Some("/home/ann/src/web")), None);
        assert_eq!(ran("/tmp/x", None), None);
        assert_eq!(ran(r"D:\scratch", None), None);
        assert_eq!(ran("/srv/web-old", Some("/srv/web")), None);
        // A checkout outside the home directory may be in one too: neither
        // it nor a directory in it is sent.
        assert_eq!(ran("/srv/web/sub", Some("/srv/web")), None);
        let wt = format!("{scratch}/wt");
        assert_eq!(ran(&wt, Some(&wt)), None);
        // Under the home directory, as `~/…`.
        assert_eq!(
            ran("/home/ann/src/web/sub", Some("/home/ann/src/web")).as_deref(),
            Some("~/src/web/sub")
        );
        assert_eq!(
            ran("/home/ann/Downloads", None).as_deref(),
            Some("~/Downloads")
        );
        assert_eq!(
            ran("/home/ann/src/other", Some("/srv/web")).as_deref(),
            Some("~/src/other")
        );
        // Kept on the machine: as it was.
        let s = Session {
            cwd: Some(scratch.into()),
            ..local_record()
        };
        assert_eq!(
            redact_at_home(&s, Content::Local).cwd.as_deref(),
            Some(scratch)
        );
    }

    #[test]
    fn a_checkout_outside_the_home_directory_is_sent_by_its_name_only() {
        let checkout = |root: &str, remote: Option<&str>| {
            let s = Session {
                cwd: Some(root.into()),
                repo: Some(Repo {
                    root: root.into(),
                    remote: remote.map(String::from),
                    branch: Some("main".into()),
                }),
                ..local_record()
            };
            redact_at_home(&s, Content::Metadata).repo.unwrap()
        };
        // With no remote, its name says nothing of which checkout it is: two
        // of one name in two places are two, told apart by a short hash of
        // where each is.
        let repo = checkout("/tmp/a/wt", None);
        assert_eq!((repo.root.as_str(), repo.remote), ("wt-9d1964", None));
        assert_eq!(checkout("/opt/x/wt", None).root, "wt-31495a");
        assert_eq!(checkout("/opt/x/wt/", None).root, "wt-31495a");
        // With one, the remote names the repository.
        let wt = "/tmp/claude-1000/-home-ann-projects-web/0f3c/scratchpad/wt";
        let repo = checkout(wt, Some("github.com/acme/web"));
        assert_eq!(
            (repo.root.as_str(), repo.remote.as_deref()),
            ("wt", Some("github.com/acme/web"))
        );
        assert_eq!(checkout(r"D:\code\web", None).root, "web-67e961");
        assert_eq!(
            checkout(r"D:\code\web", Some("github.com/acme/web")).root,
            "web"
        );
        // A folder named `~` is never sent as `~`, which a server reads as a
        // home directory kept in git; nor one with no name as none.
        let remote = Some("github.com/acme/web");
        assert_eq!(checkout("/srv/~", None).root, "~-0e38c3");
        assert_eq!(checkout("/srv/~", remote).root, "~-0e38c3");
        assert_eq!(checkout("/", None).root, "8a5eda");
        assert_eq!(checkout("/", remote).root, "8a5eda");
        assert_eq!(checkout("/home/ann/src/web", None).root, "~/src/web");
        assert_eq!(checkout("/home/ann", None).root, "~");
        // Kept on the machine: as it was.
        let s = Session {
            repo: Some(Repo {
                root: wt.into(),
                ..Default::default()
            }),
            ..local_record()
        };
        assert_eq!(redact_at_home(&s, Content::Local).repo.unwrap().root, wt);
    }

    #[test]
    fn a_session_in_a_worktree_removed_since_is_sent_under_the_repository_kept_for_it() {
        let file = |path: &str| FileTouched {
            path: path.into(),
            writes: 1,
            ..Default::default()
        };
        // Rebuilt once the worktree it ran in was gone: no repository was
        // found for it, but the worktrees kept for it say which it was.
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        std::fs::create_dir_all(&main).unwrap();
        for args in [
            &["init", "-q"][..],
            &["remote", "add", "origin", "https://github.com/acme/web.git"],
        ] {
            let ok = std::process::Command::new("git")
                .current_dir(&main)
                .args(args)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .status()
                .unwrap()
                .success();
            assert!(ok, "git {args:?}");
        }
        let at = |path: &std::path::Path| path.to_string_lossy().into_owned();
        let wt = dir.path().join("scratch").join("wt");
        let common = at(&main.join(".git"));
        let kept = [(at(&main), common.clone()), (at(&wt), common)];
        let session = Session {
            repo: None,
            cwd: Some(at(&wt.join("src"))),
            files: vec![
                file(&at(&wt.join("src").join("a.rs"))),
                file(&at(&main.join("src").join("b.rs"))),
                file("/tmp/notes.md"),
            ],
            tool_calls: vec![ToolCall {
                file_path: Some(at(&wt.join("src").join("a.rs"))),
                ..Default::default()
            }],
            ..local_record()
        };
        let paths = Paths::new(&session, Some("/home/ann"), &kept);
        let sent = redact(&session, Content::Metadata, &paths);
        let repo = sent.repo.expect("the repository kept for it");
        // Its checkout, named by its remote; the branch it ran on is not known.
        assert_eq!(
            (repo.root.as_str(), repo.remote.as_deref(), repo.branch),
            ("main", Some("github.com/acme/web"), None)
        );
        let files: Vec<_> = sent.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(files, ["src/a.rs", "src/b.rs"]);
        assert_eq!(sent.tool_calls[0].file_path.as_deref(), Some("src/a.rs"));
        // Kept on the machine: as it was.
        assert_eq!(redact(&session, Content::Local, &paths).repo, None);

        // Its checkout gone too: by where it was, with no remote.
        let kept = [
            ("/r/main".to_string(), "/r/main/.git".to_string()),
            ("/r/scratch/wt".to_string(), "/r/main/.git".to_string()),
        ];
        let gone = Session {
            repo: None,
            cwd: Some("/r/scratch/wt/src".into()),
            files: vec![file("/r/scratch/wt/src/a.rs")],
            tool_calls: vec![],
            ..local_record()
        };
        let paths = Paths::new(&gone, Some("/home/ann"), &kept);
        let sent = redact(&gone, Content::Metadata, &paths);
        let repo = sent.repo.expect("the repository kept for it");
        assert_eq!(
            (repo.root.as_str(), repo.remote, repo.branch),
            ("main-16a20f", None, None)
        );
        assert_eq!(sent.files.len(), 1);

        // Rebuilt with a repository found around it instead (a folder kept
        // in git that the worktree was made in): the one kept for it, and
        // none of the other's files.
        let around = Session {
            repo: Some(Repo {
                root: "/r".into(),
                remote: Some("github.com/acme/everything".into()),
                branch: Some("feat".into()),
            }),
            files: vec![file("/r/scratch/wt/src/a.rs"), file("/r/other/x.rs")],
            ..gone.clone()
        };
        let paths = Paths::new(&around, Some("/home/ann"), &kept);
        let sent = redact(&around, Content::Metadata, &paths);
        let repo = sent.repo.unwrap();
        assert_eq!(
            (repo.root.as_str(), repo.remote, repo.branch.as_deref()),
            ("main-16a20f", None, Some("feat"))
        );
        let files: Vec<_> = sent.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(files, ["src/a.rs"]);
    }

    #[test]
    fn a_cloud_session_sends_where_it_ran_wherever_that_is() {
        let ran = |cwd: &str, root: &str| {
            let s = Session {
                machine_id: crate::runtime::CLOUD_MACHINE_ID.into(),
                runtime: Some(Runtime {
                    kind: RuntimeKind::Cloud,
                    id: Some("cse_1".into()),
                }),
                cwd: Some(cwd.into()),
                repo: Some(Repo {
                    root: root.into(),
                    ..Default::default()
                }),
                ..local_record()
            };
            let sent = redact_at_home(&s, Content::Metadata);
            (sent.cwd, sent.repo.unwrap().root)
        };
        assert_eq!(
            ran("/tmp/notes", "/workspace"),
            (Some("/tmp/notes".into()), "/workspace".into())
        );
        assert_eq!(
            ran("/workspace/sub", "/workspace"),
            (Some("/workspace/sub".into()), "/workspace".into())
        );
        // a sandbox whose home directory is the checkout
        assert_eq!(
            ran("/home/ann/sub", "/home/ann"),
            (Some("~/sub".into()), "~".into())
        );
    }

    #[test]
    fn starting_context_survives_redaction() {
        let mut s = local_record();
        s.starting_context = Some(crate::session::StartingContext::first(42, 10));
        for mode in [Content::Metadata, Content::Previews, Content::Local] {
            assert_eq!(
                redact_at_home(&s, mode).starting_context,
                s.starting_context
            );
        }
    }

    #[test]
    fn local_level_is_left_alone() {
        let record = local_record();
        assert_eq!(redact_at_home(&record, Content::Local), record);
    }
}

/// The repository a server files a session under: its remote, or its root.
/// A session in no repository is filed under none (a path rule still stops
/// it by where it ran). Empty remote is kept, matching the server, which
/// uses `remote ?? root` and does not skip an empty string.
pub fn submitted_repo(session: &Session) -> Option<String> {
    let repo = session.repo.as_ref()?;
    Some(repo.remote.clone().unwrap_or_else(|| repo.root.clone()))
}

// Which name stops which sessions. The rule itself is written in
// `packages/schema/src/repo.ts`, which the server and the dashboard use; the
// four functions below follow it, name for name.

/// A name as rules are written: trimmed, slashes one way, no trailing slash.
/// `/` and nothing are no name.
fn written(text: &str) -> String {
    let mut name = text.trim().replace('\\', "/");
    while name.len() > 1 && name.ends_with('/') {
        name.pop();
    }
    if name == "/" {
        name.clear();
    }
    name
}

/// A path, which covers what is inside it. Anything else is a remote.
fn is_path(name: &str) -> bool {
    name == "~" || name.starts_with("~/") || name.starts_with('/')
}

/// Whether sessions filed under `repo` are stopped by `rule`. `~/Downloads`
/// covers `~/Downloads/notes` and not `~/Downloads-backup`.
pub fn repo_covered(repo: &str, rule: &str) -> bool {
    let name = repo.replace('\\', "/");
    let stopped = written(rule);
    if stopped.is_empty() {
        return false;
    }
    name == stopped || (is_path(&stopped) && name.starts_with(&format!("{stopped}/")))
}

/// Whether one session is stopped by one of `rules`. A path also stops a
/// session that ran inside it (`ran_in`) and is filed under something else:
/// a clone with a remote, in a stopped folder. Where it ran is given apart
/// from the record: one as sent names no working directory outside its
/// repository and the home directory, and a rule may name one all the same.
pub fn session_excluded(session: &Session, ran_in: Option<&str>, rules: &[String]) -> bool {
    let filed = submitted_repo(session);
    let root = session.repo.as_ref().map(|repo| repo.root.as_str());
    rules.iter().any(|rule| {
        let places = if is_path(&written(rule)) {
            [filed.as_deref(), root, ran_in]
        } else {
            [filed.as_deref(), None, None]
        };
        places
            .into_iter()
            .flatten()
            .any(|name| repo_covered(name, rule))
    })
}

/// The repository `text` names, as a server files sessions.
///
/// A directory that exists is the repository it is in: the origin remote,
/// if it has one, otherwise the path shortened to `~/…`. A home directory
/// kept in git is none: a folder in it is named by its path. Anything else is
/// already a name, such as `github.com/owner/name` or `~/Documents`.
pub fn repository_name(text: &str) -> Result<String> {
    name_in(text, crate::paths::home_dir().as_deref())
}

/// `repository_name` with `home` the home directory.
fn name_in(text: &str, home: Option<&std::path::Path>) -> Result<String> {
    let path = expand_home(text.trim(), home);
    let resolved = if path.is_dir() {
        // `.` and `Documents` are directories too: named from the root of
        // the file system, as sessions are, or they would match none.
        let path = absolute(&path);
        // A home directory kept in git is no repository, as a session's is
        // worked out: a folder in it is named by its path.
        let repo = crate::normalize::repo_of(&path, home, false);
        if let Some(remote) = repo.as_deref().and_then(crate::git::origin_remote) {
            remote
        } else {
            let root = repo.unwrap_or(path);
            // The directory the command runs in is named as the file system
            // knows it, which need not be how the home directory is named
            // (on macOS `/var` is a link to `/private/var`): both are tried.
            let home = home.map(std::path::Path::to_path_buf);
            let real = home.as_deref().and_then(|dir| dir.canonicalize().ok());
            let root = root.to_string_lossy();
            [home, real]
                .into_iter()
                .flatten()
                .map(|home| relative_path(&root, None, Some(&home.to_string_lossy())))
                .find(|short| short.starts_with('~'))
                .unwrap_or_else(|| root.into_owned())
        }
    } else {
        text.to_string()
    };
    // The same shape the server accepts. `/` exists as a directory, and is
    // still not a repository name.
    let repo = written(&resolved);
    if repo.is_empty() {
        anyhow::bail!("name the repository");
    }
    if repo.chars().count() > 1024 {
        anyhow::bail!("that repository name is too long");
    }
    if repo.chars().any(|c| c.is_control()) {
        anyhow::bail!("that repository name is not valid");
    }
    Ok(repo)
}

/// `path` from the root of the file system, with `.` and `..` worked out.
/// Links are not followed: where one leads need not be the name the
/// sessions were filed under.
fn absolute(path: &std::path::Path) -> std::path::PathBuf {
    use std::path::Component;
    let full = std::env::current_dir()
        .map(|dir| dir.join(path))
        .unwrap_or_else(|_| path.to_path_buf());
    let mut out = std::path::PathBuf::new();
    for part in full.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// `~/…` and `~` from the home directory. Anything else is used as given,
/// so a name like `github.com/owner/name` is not looked up as a path
/// unless that path exists.
fn expand_home(text: &str, home: Option<&std::path::Path>) -> std::path::PathBuf {
    let Some(home) = home else {
        return std::path::PathBuf::from(text);
    };
    if text == "~" {
        return home.to_path_buf();
    }
    text.strip_prefix("~/")
        .map(|rest| home.join(rest))
        .unwrap_or_else(|| std::path::PathBuf::from(text))
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

use crate::config::{Config, Server};
use sha2::{Digest, Sha256};
use std::time::Duration;

const USER_AGENT: &str = concat!("sessionly/", env!("CARGO_PKG_VERSION"));

/// Give up on a run after this many requests in a row could not reach the server.
const MAX_UNREACHABLE: usize = 3;

/// Why a request did not succeed.
#[derive(Debug, PartialEq)]
pub enum SendError {
    /// The server does not accept the token (401 or 403).
    Auth(String),
    /// The server refused this payload (another 4xx). Retrying won't help.
    Rejected(String),
    /// The server could not be reached or failed (network error or 5xx).
    Unavailable(String),
}

impl std::fmt::Display for SendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SendError::Auth(m) => write!(f, "the server did not accept the token ({m})"),
            SendError::Rejected(m) => write!(f, "the server refused it ({m})"),
            SendError::Unavailable(m) => write!(f, "the server could not be reached ({m})"),
        }
    }
}

pub struct Client {
    agent: ureq::Agent,
    base: String,
    token: String,
}

/// What one session upload did. `excluded` means the repository is stopped.
pub struct PutResult {
    pub excluded: bool,
}

/// What the server says of the repositories this person stopped.
pub struct Stopped {
    pub repos: Vec<String>,
    /// How many times they allowed one again. What stopping deleted can be
    /// sent again from then on, so a number this machine has not seen means
    /// asking which of its sessions the server still has.
    pub allowed_again: u64,
}

impl SendError {
    /// The server has no such route: it is older than stopping a repository.
    /// (Allowing a repository that is not stopped is a 404 too, and says so.)
    pub fn no_such_route(&self) -> bool {
        matches!(
            self,
            SendError::Rejected(message)
                if message.starts_with("HTTP 404") && !message.contains("no such repository")
        )
    }
}

/// Whose certificates to accept: those in the file `SSL_CERT_FILE` names,
/// if it names one with certificates in it, else the list built into the
/// binary. A sandbox whose outbound HTTPS is re-signed on the way out (a
/// Claude Code cloud session) names its own certificate that way, as curl
/// and git expect; without this every upload from there would be refused.
fn root_certs(file: Option<&std::path::Path>) -> ureq::tls::RootCerts {
    use ureq::tls::{parse_pem, PemItem, RootCerts};
    let certs: Vec<_> = file
        .and_then(|path| std::fs::read(path).ok())
        .map(|pem| {
            parse_pem(&pem)
                .filter_map(|item| match item {
                    Ok(PemItem::Certificate(cert)) => Some(cert),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    if certs.is_empty() {
        RootCerts::WebPki
    } else {
        RootCerts::new_with_certs(&certs)
    }
}

fn agent() -> ureq::Agent {
    agent_with(ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(30))))
}

/// One for a large download (a model of 161 MB): no limit on the whole of
/// it, which on a slow line would end it partway, but on connecting, on the
/// answer starting, and on each read: one that stalls for a minute ends it.
fn download_agent() -> ureq::Agent {
    agent_with(
        ureq::Agent::config_builder()
            .timeout_global(None)
            .timeout_connect(Some(Duration::from_secs(30)))
            .timeout_recv_response(Some(Duration::from_secs(60)))
            .timeout_recv_body(None)
            .timeout_per_read(Some(Duration::from_secs(60))),
    )
}

fn agent_with(config: ureq::config::ConfigBuilder<ureq::typestate::AgentScope>) -> ureq::Agent {
    let cert_file = std::env::var_os("SSL_CERT_FILE").filter(|v| !v.is_empty());
    let roots = root_certs(cert_file.as_deref().map(std::path::Path::new));
    config
        .http_status_as_error(false)
        .user_agent(USER_AGENT)
        .tls_config(ureq::tls::TlsConfig::builder().root_certs(roots).build())
        .build()
        .into()
}

/// The body of a public page, for a 2xx answer. No token is sent.
pub fn fetch_text(url: &str) -> Result<String> {
    let mut response = agent().get(url).call()?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        anyhow::bail!("HTTP {status}");
    }
    Ok(response.body_mut().read_to_string()?)
}

/// What is at `url`, for a 2xx answer and no more than `limit` bytes of it.
/// No token is sent. A `file://` address is read from disk: a release can be
/// kept in a folder (see `SESSIONLY_RELEASE_BASE`).
pub fn fetch_bytes(url: &str, limit: u64) -> Result<Vec<u8>> {
    if let Some(path) = url.strip_prefix("file://") {
        let size = std::fs::metadata(path)?.len();
        if size > limit {
            anyhow::bail!("{size} bytes, which is more than the {limit} expected");
        }
        return Ok(std::fs::read(path)?);
    }
    let mut response = agent().get(url).call()?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        anyhow::bail!("HTTP {status}");
    }
    Ok(response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()?)
}

/// Download `url` into the file `to`, no more than `limit` bytes, and say
/// the SHA-256 of what was written, as hex. Written as it arrives, so a
/// large file (a model) is never held whole. `file://` reads a local file.
pub fn fetch_to_file(url: &str, to: &std::path::Path, limit: u64) -> Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    let mut from: Box<dyn Read> = if let Some(path) = url.strip_prefix("file://") {
        let size = std::fs::metadata(path)?.len();
        if size > limit {
            anyhow::bail!("{size} bytes, which is more than the {limit} expected");
        }
        Box::new(std::fs::File::open(path)?)
    } else {
        let response = download_agent().get(url).call()?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            anyhow::bail!("HTTP {status}");
        }
        Box::new(
            response
                .into_body()
                .into_with_config()
                .limit(limit)
                .reader(),
        )
    };
    let mut file = std::fs::File::create(to)?;
    let mut hash = Sha256::new();
    let mut chunk = vec![0u8; 1 << 16];
    loop {
        let read = from.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        hash.update(&chunk[..read]);
        file.write_all(&chunk[..read])?;
    }
    file.flush()?;
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Where the page at `url` sends on to, if it does: its `Location`, with the
/// redirect not followed.
pub fn redirect_of(url: &str) -> Result<Option<String>> {
    let response = agent()
        .get(url)
        .config()
        .max_redirects(0)
        .max_redirects_will_error(false)
        .build()
        .call()?;
    let status = response.status().as_u16();
    if !(300..400).contains(&status) {
        anyhow::bail!("HTTP {status}");
    }
    Ok(response
        .headers()
        .get("location")
        .and_then(|to| to.to_str().ok())
        .map(String::from))
}

impl Client {
    pub fn new(server: &Server) -> Client {
        let agent = agent();
        Client {
            agent,
            base: server.url.trim_end_matches('/').to_string(),
            token: server.token.clone(),
        }
    }

    /// The response body as JSON (null if there is none) for a 2xx answer.
    fn check(
        result: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<serde_json::Value, SendError> {
        let mut response = result.map_err(|e| SendError::Unavailable(e.to_string()))?;
        let status = response.status().as_u16();
        let body = response.body_mut().read_to_string().unwrap_or_default();
        if (200..300).contains(&status) {
            return Ok(serde_json::from_str(&body).unwrap_or(serde_json::Value::Null));
        }
        // Prefer the server's own message over the raw body.
        let said = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v["error"].as_str().map(String::from))
            .unwrap_or_else(|| body.split_whitespace().collect::<Vec<_>>().join(" "));
        let detail: String = said.chars().take(200).collect();
        let message = if detail.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {detail}")
        };
        Err(match status {
            401 | 403 if !refuses_this_request(&body) => SendError::Auth(message),
            400..=499 => SendError::Rejected(message),
            _ => SendError::Unavailable(message),
        })
    }

    /// Check that the server is there and accepts the token.
    pub fn ping(&self) -> Result<(), SendError> {
        self.get("/api/v1/ping").map(|_| ())
    }

    /// Whether the server names the activity of shell commands sent to it
    /// whole, and does not keep them. One that does not say so is never
    /// sent one: a server from before this would keep it.
    pub fn reads_commands(&self) -> bool {
        self.says_it_reads_commands().unwrap_or(false)
    }

    /// `reads_commands`, or why the server could not be asked.
    pub fn says_it_reads_commands(&self) -> Result<bool, SendError> {
        self.get("/api/v1/ping").map(|said| {
            said["activity"]
                .as_str()
                .is_some_and(|model| !model.is_empty())
        })
    }

    pub fn get(&self, path: &str) -> Result<serde_json::Value, SendError> {
        Self::check(
            self.agent
                .get(format!("{}{path}", self.base))
                .header("Authorization", format!("Bearer {}", self.token))
                .call(),
        )
    }

    pub fn post(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value, SendError> {
        Self::check(
            self.agent
                .post(format!("{}{path}", self.base))
                .header("Authorization", format!("Bearer {}", self.token))
                .send_json(body),
        )
    }

    pub fn put(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value, SendError> {
        Self::check(
            self.agent
                .put(format!("{}{path}", self.base))
                .header("Authorization", format!("Bearer {}", self.token))
                .send_json(body),
        )
    }

    pub fn delete(&self, path: &str) -> Result<serde_json::Value, SendError> {
        Self::check(
            self.agent
                .delete(format!("{}{path}", self.base))
                .header("Authorization", format!("Bearer {}", self.token))
                .call(),
        )
    }

    /// The repositories this person stopped. None from a server that is
    /// older than stopping one: nothing is stopped there.
    pub fn stopped(&self) -> Result<Option<Stopped>, SendError> {
        let value = match self.get("/api/v1/repos/excluded") {
            Ok(value) => value,
            Err(err) if err.no_such_route() => return Ok(None),
            Err(err) => return Err(err),
        };
        // An older server may answer any address with the dashboard's page.
        let Some(repos) = value.get("repos").and_then(|repos| repos.as_array()) else {
            return Ok(None);
        };
        Ok(Some(Stopped {
            repos: repos
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect(),
            allowed_again: value
                .get("allowed_again")
                .and_then(|n| n.as_u64())
                .unwrap_or(0),
        }))
    }

    /// The sessions of this person the server has from `machine`, as
    /// (source, session id). None if the answer is not a list of them.
    pub fn held_sessions(
        &self,
        machine: &str,
    ) -> Result<Option<HashSet<(String, String)>>, SendError> {
        let value = self.get(&format!(
            "/api/v1/sessions/held?machine={}",
            url_segment(machine)
        ))?;
        let Some(list) = value.get("sessions").and_then(|list| list.as_array()) else {
            return Ok(None);
        };
        Ok(Some(
            list.iter()
                .filter_map(|item| {
                    Some((
                        item.get("source")?.as_str()?.to_string(),
                        item.get("session_id")?.as_str()?.to_string(),
                    ))
                })
                .collect(),
        ))
    }

    /// Stop submitting `repo` and delete the sessions already submitted from it.
    pub fn exclude_repo(&self, repo: &str) -> Result<serde_json::Value, SendError> {
        self.put(
            "/api/v1/repos/excluded",
            &serde_json::json!({ "repo": repo }),
        )
    }

    /// Submit `repo` again. Sessions already deleted are not restored by this.
    pub fn include_repo(&self, repo: &str) -> Result<serde_json::Value, SendError> {
        self.delete(&format!(
            "/api/v1/repos/excluded?repo={}",
            url_segment(repo)
        ))
    }

    /// Where one session is kept on the server.
    fn session_url(&self, machine_id: &str, source: &str, session_id: &str) -> String {
        format!(
            "{}/api/v1/sessions/{}/{}/{}",
            self.base,
            url_segment(machine_id),
            url_segment(source),
            url_segment(session_id)
        )
    }

    /// Store or replace one session on the server. One that brings whole
    /// shell commands goes to the address for them, which only a server that
    /// names them has: one from before refuses it there (404, or 403 for an
    /// env token), where it would have kept them at the other.
    pub fn put_session(&self, upload: &Upload) -> Result<PutResult, SendError> {
        let s = &upload.session;
        let mut url = self.session_url(&s.machine_id, &s.source, &s.session_id);
        if brings_commands(upload) {
            url.push_str("/commands");
        }
        Self::check(
            self.agent
                .put(url)
                .header("Authorization", format!("Bearer {}", self.token))
                .send_json(upload),
        )
        .map(|body| PutResult {
            excluded: body.get("excluded").and_then(|v| v.as_bool()) == Some(true),
        })
    }

    /// Take back a session this machine uploaded and no longer has as one.
    pub fn delete_session(
        &self,
        machine_id: &str,
        source: &str,
        session_id: &str,
    ) -> Result<TakenBack, SendError> {
        let result = Self::check(
            self.agent
                .delete(self.session_url(machine_id, source, session_id))
                .header("Authorization", format!("Bearer {}", self.token))
                .call(),
        );
        match result {
            Ok(answer) if answer["removed"] == true => Ok(TakenBack::Removed),
            Ok(_) => Ok(TakenBack::NotThere),
            // A server from before it could take one back has no such
            // address (404). One that can lets a token do only so much (403:
            // a `ci` token, or an `env` token on a server that did not let
            // those yet). Neither says the token is wrong or the session gone.
            Err(SendError::Auth(m) | SendError::Rejected(m))
                if m.starts_with("HTTP 403") || m.starts_with("HTTP 404") =>
            {
                Ok(TakenBack::NotNow)
            }
            Err(other) => Err(other),
        }
    }
}

/// Whether an upload brings whole shell commands.
fn brings_commands(upload: &Upload) -> bool {
    upload
        .session
        .tool_calls
        .iter()
        .any(|call| call.command.is_some())
}

/// A refusal of the address for whole commands by a server that has none:
/// one from before it named them (or a copy of one, beside a newer one). It
/// answers 404, or 403 to an env token, with no code of its own: a 403 that
/// has one (a person removed, the license) is about this upload, and is not.
fn no_address_for_commands(err: &SendError) -> bool {
    match err {
        SendError::Auth(m) => m.starts_with("HTTP 403"),
        SendError::Rejected(m) => m.starts_with("HTTP 404"),
        SendError::Unavailable(_) => false,
    }
}

/// An upload larger than the server takes.
fn too_large(err: &SendError) -> bool {
    matches!(err, SendError::Rejected(m) if m.starts_with("HTTP 413"))
}

/// What a server made of being asked to take a session back.
#[derive(Debug, PartialEq)]
pub enum TakenBack {
    /// It had the session and has it no more.
    Removed,
    /// It has none filed under this token's owner: there is nothing to do.
    NotThere,
    /// It cannot, or will not for this token. It may yet, another time.
    NotNow,
}

/// A 403 about this request, not about the token being wrong: the license,
/// the caller's role, or one session filed under someone who was removed.
/// The last of those ends that session. The others in the run still go.
fn refuses_this_request(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["code"].as_str().map(String::from))
        .is_some_and(|code| {
            code.starts_with("license_") || code == "admins_only" || code == "person_removed"
        })
}

/// Percent-encode everything outside `[A-Za-z0-9._-]`.
fn url_segment(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-' => (b as char).to_string(),
            other => format!("%{other:02X}"),
        })
        .collect()
}

/// Hash of a payload's content, used to skip sessions the server already has.
/// The time of the rewrite measurement is left out: re-measuring with the same
/// result is not a change. A checkpoint is in it whole, time and all: it is
/// written once, so a new one is the only change it brings, and is sent.
pub fn payload_hash(upload: &Upload) -> String {
    let mut upload = upload.clone();
    if let Some(rewrite) = &mut upload.rewrite {
        rewrite.measured_at = None;
    }
    let json = serde_json::to_vec(&upload).expect("payload serializes");
    Sha256::digest(&json)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub sent: u64,
    /// Sessions the server already has in their current form.
    pub unchanged: u64,
    /// Sessions from a repository this person stopped submitting.
    pub excluded: u64,
    /// Sessions that could not be sent, with the reason.
    pub failed: Vec<(String, String)>,
    /// Set when the run stopped early; nothing after that point was tried.
    pub stopped: Option<String>,
    /// Set when a dry run could not ask the server what is stopped or what
    /// it still has, with the reason: it counted without knowing.
    pub unasked: Option<String>,
    /// Sessions taken back from the server: they are part of another now.
    pub withdrawn: u64,
    /// Sessions the server was asked to take back and still has, with the
    /// reason. They are asked for again next time.
    pub not_withdrawn: Vec<(String, String)>,
}

impl Report {
    pub fn summary(&self) -> String {
        let mut text = format!(
            "uploaded {} ({} unchanged, {} excluded, {} failed)",
            self.sent,
            self.unchanged,
            self.excluded,
            self.failed.len()
        );
        if self.withdrawn > 0 {
            text.push_str(&format!("; took back {}", self.withdrawn));
        }
        if !self.not_withdrawn.is_empty() {
            text.push_str(&format!("; {} not taken back", self.not_withdrawn.len()));
        }
        if let Some(reason) = &self.stopped {
            text.push_str(&format!("; stopped: {reason}"));
        }
        text
    }
}

/// Send every session the server doesn't have in its current form. With
/// `dry_run`, only count what would be sent.
pub fn run(ledger: &mut Ledger, config: &Config, dry_run: bool) -> Result<Report> {
    let Some(server) = &config.server else {
        anyhow::bail!("no server is configured; run: sessionly connect <url>");
    };
    let client = Client::new(server);
    let mut report = Report::default();
    let mut unreachable = 0;
    // The server's list is what decides, and the server refuses a stopped
    // repository itself. Asking first keeps such a session from being sent
    // at all. A token that only uploads (a cloud environment's) may not
    // ask, and is answered 403: it sends, and the server sorts it out. A
    // cloud sandbox's token is such a one, so a sandbox does not ask.
    let sandbox =
        config.machine_id == crate::runtime::CLOUD_MACHINE_ID && crate::runtime::in_cloud();
    let stopped = match if sandbox { Ok(None) } else { client.stopped() } {
        Ok(stopped) => stopped,
        Err(SendError::Auth(message)) if message.starts_with("HTTP 403") => None,
        // Counting needs no server. Without one, nothing is known to be stopped.
        Err(err) if dry_run => {
            report.unasked = Some(err.to_string());
            None
        }
        // A server that does not answer this would not take a session either.
        Err(err) => {
            report.stopped = Some(err.to_string());
            return Ok(report);
        }
    };
    let allowed_again = stopped.as_ref().map(|stopped| stopped.allowed_again);
    let mut rules = stopped.map(|stopped| stopped.repos).unwrap_or_default();
    // A repository was allowed again since this machine last looked. What
    // stopping it deleted is still marked here as sent, from this machine
    // or while another did the stopping and allowing: ask what is there.
    let mut held = None;
    if let Some(times) = allowed_again {
        if times != ledger.allowed_again_seen(&server.url)? {
            match client.held_sessions(&config.machine_id) {
                Ok(sessions) => held = sessions,
                Err(err) if dry_run => report.unasked = Some(err.to_string()),
                Err(err) => {
                    report.stopped = Some(err.to_string());
                    return Ok(report);
                }
            }
        }
    }
    // Where each session ran, as a rule names it: as sent, but also where nothing of it is sent.
    let home = crate::paths::home_dir().map(|h| h.to_string_lossy().into_owned());
    // The sessions the server has as they are now.
    let mut there: HashSet<String> = HashSet::new();
    // Whether the server reads whole commands: asked when the first session
    // that kept some comes up.
    let mut reads_commands = None;
    for id in ledger.session_ids()? {
        let Some(session) = ledger.get(&id)? else {
            continue;
        };
        let mut built = build(
            ledger,
            &session,
            config.upload_content,
            config.upload_line_hashes,
            true,
        )?;
        // Asked on a dry run too: what is counted is what would be sent.
        if may_send_commands(config, &session, crate::runtime::in_cloud())
            && *reads_commands.get_or_insert_with(|| client.reads_commands())
        {
            with_commands(&mut built, &session);
        }
        let (mut payload, mut hash, current) = to_send(built, config.outcomes);
        let ran_in = session
            .cwd
            .as_deref()
            .map(|cwd| relative_path(cwd, None, home.as_deref()));
        if session_excluded(&payload.session, ran_in.as_deref(), &rules) {
            report.excluded += 1;
            continue;
        }
        let sent = ledger.uploaded_hash(&id, &server.url)?;
        // Sent once, and the server does not have it: it was deleted when
        // its repository was stopped, and is sent again.
        let deleted = sent.is_some()
            && held.as_ref().is_some_and(|held| {
                let s = &payload.session;
                !held.contains(&(s.source.clone(), s.session_id.clone()))
            });
        if deleted && !dry_run {
            ledger.forget_upload(&id, &server.url)?;
        }
        if !deleted && sent.as_ref().is_some_and(|sent| current.contains(sent)) {
            report.unchanged += 1;
            there.insert(id);
            continue;
        }
        if dry_run {
            report.sent += 1;
            continue;
        }
        let mut answer = client.put_session(&payload);
        // The ping and the upload may reach two copies of the server, a newer
        // and an older one (one rolled back, or not yet replaced): the older
        // has no address for commands. The session is sent without them, and
        // no other is sent with them in this run.
        // Or the commands make it larger than the server takes, which it
        // would be at every upload: that session goes without them.
        let no_address = answer.as_ref().is_err_and(no_address_for_commands);
        let too_large = answer.as_ref().is_err_and(too_large);
        if brings_commands(&payload) && (no_address || too_large) {
            if no_address {
                reads_commands = Some(false);
            }
            for call in &mut payload.session.tool_calls {
                call.command = None;
            }
            hash = payload_hash(&payload);
            answer = client.put_session(&payload);
        }
        match answer {
            Ok(result) if result.excluded => {
                // Stopped since the list was read, or the list could not be
                // read. The rest of that repository need not be sent to learn it.
                if let Some(name) = submitted_repo(&payload.session) {
                    if !rules.iter().any(|rule| rule == &name) {
                        rules.push(name);
                    }
                }
                ledger.forget_upload(&id, &server.url)?;
                report.excluded += 1;
                unreachable = 0;
            }
            Ok(_) => {
                ledger.mark_uploaded(&id, &server.url, &hash)?;
                report.sent += 1;
                unreachable = 0;
                there.insert(id);
            }
            Err(err @ SendError::Auth(_)) => {
                report.stopped = Some(err.to_string());
                break;
            }
            Err(err @ SendError::Rejected(_)) => report.failed.push((id, err.to_string())),
            Err(err @ SendError::Unavailable(_)) => {
                report.failed.push((id, err.to_string()));
                unreachable += 1;
                if unreachable >= MAX_UNREACHABLE {
                    report.stopped = Some(err.to_string());
                    break;
                }
            }
        }
    }
    // Every session was compared with what the server has: nothing more to
    // ask until a repository is allowed again.
    if let Some(times) = allowed_again {
        if held.is_some() && !dry_run && report.stopped.is_none() {
            ledger.saw_allowed_again(&server.url, times)?;
        }
    }
    // Last, so the server never has less than it should: a session that is
    // one no more is taken back only once the session its work is part of
    // now is there. Until then it stays noted, as does one that could not be
    // taken back, and is tried again next time.
    if report.stopped.is_none() && !dry_run {
        for gone in ledger.withdrawals(&server.url)? {
            // One noted before it was known what it became part of goes only
            // after a run in which every session was sent.
            let safe = if gone.part_of.is_empty() {
                report.failed.is_empty()
            } else {
                there.contains(&gone.part_of)
            };
            if !safe {
                continue;
            }
            let id = gone.session_id;
            match client.delete_session(&config.machine_id, &gone.source, &id) {
                Ok(TakenBack::Removed) => {
                    ledger.withdrawn(&id, &server.url)?;
                    report.withdrawn += 1;
                    unreachable = 0;
                }
                Ok(TakenBack::NotThere) => {
                    ledger.withdrawn(&id, &server.url)?;
                    unreachable = 0;
                }
                // The answer would be the same for every other one.
                Ok(TakenBack::NotNow) => break,
                Err(err @ SendError::Auth(_)) => {
                    report.stopped = Some(err.to_string());
                    break;
                }
                Err(err @ SendError::Rejected(_)) => {
                    report.not_withdrawn.push((id, err.to_string()));
                }
                Err(err @ SendError::Unavailable(_)) => {
                    report.not_withdrawn.push((id, err.to_string()));
                    unreachable += 1;
                    if unreachable >= MAX_UNREACHABLE {
                        report.stopped = Some(err.to_string());
                        break;
                    }
                }
            }
        }
    }
    Ok(report)
}

#[cfg(test)]
mod send_tests {
    use super::*;
    use crate::session::Session;
    use std::path::Path;

    const TEST_ROOT: &str = "-----BEGIN CERTIFICATE-----\n\
MIIBkzCCATmgAwIBAgIUMqwuwKivQuHPdTx3XTffenXz6iYwCgYIKoZIzj0EAwIw\n\
HjEcMBoGA1UEAwwTU2Vzc2lvbmx5IHRlc3Qgcm9vdDAgFw0yNjExMTQxMzU3NTla\n\
GA8yMTI2MTAyMTEzNTc1OVowHjEcMBoGA1UEAwwTU2Vzc2lvbmx5IHRlc3Qgcm9v\n\
dDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABH9Q+GgpnZUzUofUH5yy7dBItB5q\n\
FGyQ3n7LC0ZtfYV28Gnq/zwh/61wHQvi0Jp72rJxczUEAzxMX8vPhRY82KqjUzBR\n\
MB0GA1UdDgQWBBSqcwZMe68cUp5A6/V80aZWP+7NAzAfBgNVHSMEGDAWgBSqcwZM\n\
e68cUp5A6/V80aZWP+7NAzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gA\n\
MEUCIQD/GGpV2axLeXGbkqFDKzVOvVXX3KKC6M9MGVUtLgk8vwIgNRUflMHi/u/P\n\
JTGUMfPdGlEUsqI/6GEgOApBFCDeE5Y=\n\
-----END CERTIFICATE-----\n";

    #[test]
    fn a_named_certificate_file_replaces_the_built_in_list() {
        use ureq::tls::RootCerts;
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(root_certs(None), RootCerts::WebPki));
        assert!(matches!(
            root_certs(Some(&dir.path().join("missing.pem"))),
            RootCerts::WebPki
        ));
        let empty = dir.path().join("empty.pem");
        std::fs::write(&empty, "nothing to see\n").unwrap();
        assert!(matches!(root_certs(Some(&empty)), RootCerts::WebPki));

        let bundle = dir.path().join("ca.pem");
        std::fs::write(&bundle, format!("# a bundle\n{TEST_ROOT}\n{TEST_ROOT}")).unwrap();
        match root_certs(Some(&bundle)) {
            RootCerts::Specific(certs) => assert_eq!(certs.len(), 2),
            _ => panic!("the file's certificates were not used"),
        }
    }

    #[test]
    fn hash_ignores_only_the_measurement_time() {
        let mut upload = Upload {
            schema_version: 1,
            session: Session {
                session_id: "s".into(),
                ..Default::default()
            },
            rewrite: Some(RewriteMeasurement {
                lines_added: 4,
                lines_surviving: 4,
                ..Default::default()
            }),
            lines: None,
            checkpoints: Vec::new(),
            outcomes: Vec::new(),
        };
        let before = payload_hash(&upload);
        upload.rewrite.as_mut().unwrap().measured_at = Some(Utc::now());
        assert_eq!(payload_hash(&upload), before);
        upload.rewrite.as_mut().unwrap().lines_surviving = 3;
        assert_ne!(payload_hash(&upload), before);
        assert_eq!(before.len(), 64);
    }

    #[test]
    fn cost_by_branch_is_sent_and_hashed_only_where_there_is_one() {
        let mut upload = Upload {
            schema_version: 1,
            session: Session {
                session_id: "s".into(),
                cost: Some(crate::session::Cost::estimate(10.0, 0)),
                ..Default::default()
            },
            rewrite: None,
            lines: None,
            checkpoints: Vec::new(),
            outcomes: Vec::new(),
        };
        // As every agent but Claude Code sends it, and as it was sent before.
        let before = payload_hash(&upload);
        assert!(!serde_json::to_string(&upload)
            .unwrap()
            .contains("by_branch"));
        upload.session.cost.as_mut().unwrap().by_branch = vec![
            crate::session::BranchCost {
                branch: Some("feat".into()),
                usd: 6.0,
            },
            crate::session::BranchCost {
                branch: None,
                usd: 4.0,
            },
        ];
        assert_ne!(payload_hash(&upload), before);
        let sent = serde_json::to_value(&upload).unwrap();
        assert_eq!(
            sent["session"]["cost"]["by_branch"],
            serde_json::json!([{ "branch": "feat", "usd": 6.0 }, { "branch": null, "usd": 4.0 }])
        );
    }

    #[test]
    fn cost_by_day_is_sent_and_hashed_only_where_there_is_one() {
        let mut upload = Upload {
            schema_version: 1,
            session: Session {
                session_id: "s".into(),
                cost: Some(crate::session::Cost::estimate(10.0, 0)),
                ..Default::default()
            },
            rewrite: None,
            lines: None,
            checkpoints: Vec::new(),
            outcomes: Vec::new(),
        };
        // As an agent that says no times sends it, and as it was sent before.
        let before = payload_hash(&upload);
        assert!(!serde_json::to_string(&upload).unwrap().contains("by_day"));
        upload.session.cost.as_mut().unwrap().by_day = vec![
            crate::session::DayCost {
                day: "2026-11-13".into(),
                usd: 7.0,
            },
            crate::session::DayCost {
                day: "2026-11-14".into(),
                usd: 3.0,
            },
        ];
        assert_ne!(payload_hash(&upload), before);
        let sent = serde_json::to_value(&upload).unwrap();
        assert_eq!(
            sent["session"]["cost"]["by_day"],
            serde_json::json!([{ "day": "2026-11-13", "usd": 7.0 }, { "day": "2026-11-14", "usd": 3.0 }])
        );
    }

    #[test]
    fn a_new_checkpoint_is_sent_once_and_none_changes_nothing() {
        use crate::ledger::Fingerprint;
        use crate::rewrite::FileLines;
        use crate::session::{Content, FileTouched, Repo};
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.rs");
        std::fs::write(&file, "one();\ntwo();\n").unwrap();
        let path = file.to_string_lossy().into_owned();
        let mut ledger = Ledger::open(&dir.path().join("ledger.db")).unwrap();
        let ended = Utc::now();
        let session = Session {
            session_id: "s".into(),
            ended_at: Some(ended),
            repo: Some(Repo {
                root: dir.path().to_string_lossy().into_owned(),
                ..Default::default()
            }),
            files: vec![FileTouched {
                path: path.clone(),
                writes: 1,
                ..Default::default()
            }],
            ..Default::default()
        };
        let lines = [FileLines {
            path,
            by_model: vec![(
                None,
                ["one();", "two();"]
                    .iter()
                    .filter_map(|l| crate::rewrite::line_hash(l))
                    .collect(),
            )],
        }];
        let built_from = Fingerprint {
            built_with: "test".into(),
            raw_bytes: 1,
            transcript_path: None,
            transcript_bytes: 0,
        };
        ledger.upsert(&session, &built_from, &lines).unwrap();
        let day = chrono::Duration::days(1);
        let hash = |ledger: &Ledger| {
            let upload = build(ledger, &session, Content::Metadata, false, true).unwrap();
            (payload_hash(&upload), upload)
        };

        // Measured before it is a day old: as an older sessionly sent it.
        crate::rewrite::measure(&mut ledger, ended + day / 2).unwrap();
        let (young, upload) = hash(&ledger);
        assert!(upload.checkpoints.is_empty());
        assert!(!serde_json::to_string(&upload)
            .unwrap()
            .contains("checkpoints"));

        // A day old: the checkpoint is new, and that is a change to send.
        crate::rewrite::measure(&mut ledger, ended + day * 2).unwrap();
        let (with_one, upload) = hash(&ledger);
        assert_ne!(with_one, young);
        let sent = serde_json::to_value(&upload.checkpoints).unwrap();
        assert_eq!(sent[0]["checkpoint"], "1d");
        assert_eq!(
            (&sent[0]["added"], &sent[0]["surviving"]),
            (&2.into(), &2.into())
        );
        assert_eq!(sent[0]["age_seconds"], 2 * 86_400);
        // counts and times, and nothing else
        let fields: Vec<&String> = sent[0].as_object().unwrap().keys().collect();
        assert_eq!(
            fields,
            [
                "checkpoint",
                "added",
                "surviving",
                "measured_at",
                "age_seconds",
                "ended_at"
            ]
        );
        // the end it was counted from is the session's own, as a server compares them
        assert_eq!(
            sent[0]["ended_at"],
            serde_json::to_value(&upload.session).unwrap()["ended_at"]
        );

        // Measured again with nothing new: nothing to send.
        crate::rewrite::measure(&mut ledger, ended + day * 3).unwrap();
        assert_eq!(hash(&ledger).0, with_one);
        // The next age is the next change.
        crate::rewrite::measure(&mut ledger, ended + day * 7).unwrap();
        let (with_two, upload) = hash(&ledger);
        assert_ne!(with_two, with_one);
        assert_eq!(upload.checkpoints.len(), 2);
    }

    #[test]
    fn line_hashes_are_sent_only_when_switched_on() {
        use crate::ledger::Fingerprint;
        use crate::rewrite::FileLines;
        use crate::session::{Content, FileTouched, Repo};
        let dir = tempfile::tempdir().unwrap();
        let mut ledger = Ledger::open(&dir.path().join("ledger.db")).unwrap();
        let session = Session {
            session_id: "s".into(),
            repo: Some(Repo {
                root: "/w/repo".into(),
                ..Default::default()
            }),
            files: vec![FileTouched {
                path: "/w/repo/src/a.rs".into(),
                writes: 1,
                ..Default::default()
            }],
            ..Default::default()
        };
        let lines = [
            FileLines {
                path: "/w/repo/src/a.rs".into(),
                by_model: vec![
                    (None, vec![0x0807_0605_0403_0201]),
                    (Some("claude-opus-5-5".into()), vec![2, 3]),
                ],
            },
            // Outside the repository: none of its lines, and its path is not sent.
            FileLines {
                path: "/tmp/claude-1000/-w-repo/s/scratchpad/plan.md".into(),
                by_model: vec![(None, vec![4])],
            },
        ];
        let built_from = Fingerprint {
            built_with: "test".into(),
            raw_bytes: 1,
            transcript_path: None,
            transcript_bytes: 0,
        };
        ledger.upsert(&session, &built_from, &lines).unwrap();

        let off = build(&ledger, &session, Content::Metadata, false, true).unwrap();
        assert!(off.lines.is_none());
        assert!(!serde_json::to_string(&off).unwrap().contains("\"lines\""));

        let on = build(&ledger, &session, Content::Metadata, true, true).unwrap();
        let sent: Vec<_> = on
            .lines
            .as_ref()
            .unwrap()
            .iter()
            .map(|l| (l.path.as_str(), l.model.as_deref(), l.hashes.clone()))
            .collect();
        assert_eq!(
            sent,
            [
                ("src/a.rs", None, vec!["0102030405060708".to_string()]),
                (
                    "src/a.rs",
                    Some("claude-opus-5-5"),
                    vec![
                        "0200000000000000".to_string(),
                        "0300000000000000".to_string()
                    ]
                ),
            ]
        );
        assert_ne!(payload_hash(&on), payload_hash(&off));
        ledger.upsert(&session, &built_from, &[]).unwrap();
        let cleared = build(&ledger, &session, Content::Metadata, true, true).unwrap();
        assert_eq!(
            serde_json::to_value(cleared).unwrap()["lines"],
            serde_json::json!([])
        );
        // a record that stays on the machine carries none
        assert!(build(&ledger, &session, Content::Local, true, true)
            .unwrap()
            .lines
            .is_none());

        // A clone or a worktree under the home directory this machine does
        // not know as the repository's: its lines go, by its `~/…` path,
        // for a server to match by what the path ends in. Not one that
        // leaves the home directory, nor the files or the counts.
        let home = crate::paths::home_dir().unwrap();
        let clone = home.join("tmp/web-clean/src/a.rs");
        let away = format!("{}/../elsewhere/a.rs", home.to_string_lossy());
        let mut wider = session.clone();
        let mut more = lines.to_vec();
        for (path, hash) in [(clone.to_string_lossy().into_owned(), 6), (away, 7)] {
            wider.files.push(FileTouched {
                path: path.clone(),
                writes: 1,
                ..Default::default()
            });
            more.push(FileLines {
                path,
                by_model: vec![(None, vec![hash])],
            });
        }
        ledger.upsert(&wider, &built_from, &more).unwrap();
        let on = build(&ledger, &wider, Content::Metadata, true, true).unwrap();
        let mut sent: Vec<_> = on
            .lines
            .unwrap()
            .into_iter()
            .map(|l| (l.path, l.hashes.len()))
            .collect();
        sent.sort();
        assert_eq!(
            sent,
            [
                ("src/a.rs".to_string(), 1),
                ("src/a.rs".to_string(), 2),
                ("~/tmp/web-clean/src/a.rs".to_string(), 1),
            ]
        );
        let files: Vec<_> = on.session.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(files, ["src/a.rs"]);

        // In no repository, its files named as an agent may name them
        // (relative to where it ran): none of their lines, nor a measurement.
        let loose = Session {
            session_id: "loose".into(),
            repo: None,
            cwd: Some("/w/notes".into()),
            files: vec![FileTouched {
                path: "hello.py".into(),
                writes: 1,
                ..Default::default()
            }],
            ..Default::default()
        };
        let named = [FileLines {
            path: "hello.py".into(),
            by_model: vec![(None, vec![5])],
        }];
        ledger.upsert(&loose, &built_from, &named).unwrap();
        let measured = crate::ledger::RewriteRow {
            session_id: "loose".into(),
            path: "hello.py".into(),
            added: 1,
            surviving: 1,
            file_exists: true,
            branch: None,
            head: None,
        };
        ledger.store_rewrite(&[measured], Utc::now()).unwrap();
        let sent = build(&ledger, &loose, Content::Metadata, true, true).unwrap();
        assert_eq!(sent.lines, Some(vec![]));
        assert_eq!(sent.rewrite.map(|r| r.files.len()), Some(0));
        assert!(sent.session.files.is_empty());
    }

    #[test]
    fn a_file_in_another_worktree_is_sent_by_its_path_in_the_repository() {
        use crate::ledger::Fingerprint;
        use crate::rewrite::FileLines;
        use crate::session::{Content, Counts, FileTouched, Repo, ToolCall};
        // Paths only: nothing here is on the disk, as after every worktree is removed.
        let main = Path::new("/r/main");
        let wt = Path::new("/r/scratch/wt");
        let nested = Path::new("/r/main/.worktrees/feat");
        let unkept = Path::new("/r/scratch/unkept");
        let at = |root: &Path| root.join("src").join("a.rs").to_string_lossy().into_owned();
        let roots = [main, wt, nested, unkept];
        let dir = tempfile::tempdir().unwrap();
        let mut ledger = Ledger::open(&dir.path().join("ledger.db")).unwrap();
        let session = Session {
            session_id: "s".into(),
            repo: Some(Repo {
                root: main.to_string_lossy().into_owned(),
                ..Default::default()
            }),
            files: roots
                .iter()
                .map(|r| at(r))
                .chain(["/r/main/./src/b.rs".to_string()])
                .map(|path| FileTouched {
                    path,
                    writes: 1,
                    lines_added: 2,
                    ..Default::default()
                })
                .collect(),
            counts: Counts {
                files_changed: 5,
                ..Default::default()
            },
            tool_calls: [
                // a worktree's top, and a path into one and out of it again
                "/r/scratch/wt",
                "/r/scratch/wt/../notes.md",
            ]
            .map(|p| ToolCall {
                file_path: Some(p.into()),
                ..Default::default()
            })
            .to_vec(),
            instruction_files: vec!["/r/main/CLAUDE.md".into(), "/r/scratch/wt/CLAUDE.md".into()],
            ..Default::default()
        };
        // The same line in the checkout and in a worktree (1), listed for each, and one of each's own.
        let hashes = [vec![1], vec![1, 2], vec![3], vec![4]];
        let lines: Vec<FileLines> = roots
            .iter()
            .zip(hashes)
            .map(|(r, hashes)| FileLines {
                path: at(r),
                by_model: vec![(None, hashes)],
            })
            .collect();
        let built_from = Fingerprint {
            built_with: "test".into(),
            raw_bytes: 1,
            transcript_path: None,
            transcript_bytes: 0,
        };
        let noted = |top: &Path, repo: &str| (top.to_string_lossy().into_owned(), repo.to_string());
        // And another repository's (one it went to, or a subagent's): none of its files.
        let elsewhere = Path::new("/r/other/wt");
        let kept: std::collections::BTreeSet<crate::worktrees::Top> = [
            noted(main, "/r/main/.git"),
            noted(wt, "/r/main/.git"),
            noted(nested, "/r/main/.git"),
            noted(Path::new("/r/scratch/gone"), "/r/main/.git"),
            noted(Path::new("/r/other"), "/r/other/.git"),
            noted(elsewhere, "/r/other/.git"),
            // a path that was a worktree of each, in turn
            noted(Path::new("/r/scratch/twice"), "/r/main/.git"),
            noted(Path::new("/r/scratch/twice"), "/r/other/.git"),
        ]
        .into();
        ledger
            .upsert_with(&session, &built_from, &lines, &kept)
            .unwrap();
        // Measured in the checkout and in a worktree, and in one removed since.
        let gone = Path::new("/r/scratch/gone");
        let measured = |root: &Path| crate::ledger::RewriteRow {
            session_id: "s".into(),
            path: at(root),
            added: 2,
            surviving: if root == gone { 0 } else { 1 },
            file_exists: root != gone,
            branch: None,
            head: None,
        };
        ledger
            .store_rewrite(
                &[measured(main), measured(wt), measured(gone)],
                chrono::Utc::now(),
            )
            .unwrap();

        let upload = build(&ledger, &session, Content::Metadata, true, false).unwrap();
        let home = crate::paths::home_dir().map(|h| h.to_string_lossy().into_owned());
        let as_before = |path: &str| relative_path(path, Some("/r/main"), home.as_deref());
        let sent: Vec<_> = upload
            .lines
            .as_ref()
            .unwrap()
            .iter()
            .map(|l| (l.path.clone(), l.hashes.len()))
            .collect();
        // the checkout's and the worktrees', one file of the repository, with
        // what each had; the unkept worktree's is none of the repository's
        assert_eq!(sent, [("src/a.rs".to_string(), 4)]);
        let files: Vec<_> = upload
            .session
            .files
            .iter()
            .map(|f| (f.path.clone(), f.writes))
            .collect();
        assert_eq!(
            files,
            [
                ("src/a.rs".to_string(), 3),
                // the checkout's, taken as written out; the unkept
                // worktree's is no file of the repository's, and not sent
                ("src/b.rs".to_string(), 1),
            ]
        );
        // counted as the files are now
        assert_eq!(upload.session.counts.files_changed, 2);
        let called: Vec<_> = upload
            .session
            .tool_calls
            .iter()
            .map(|c| c.file_path.clone())
            .collect();
        // not in the worktree, and not in the repository: not named
        assert_eq!(called, [Some(".".to_string()), None]);
        assert_eq!(upload.session.instruction_files, ["CLAUDE.md"]);
        let rewrite = upload.rewrite.unwrap();
        let measured: Vec<_> = rewrite
            .files
            .iter()
            .map(|f| (f.path.clone(), f.lines_added))
            .collect();
        // The copies that are there as one file of the repository. One gone
        // with its worktree says nothing of the file that is there: it is
        // neither another file nor a rewrite of this one.
        assert_eq!(measured, [("src/a.rs".to_string(), 4)]);
        assert_eq!(
            (
                rewrite.files_measured,
                rewrite.files_rewritten,
                rewrite.lines_added,
                rewrite.lines_surviving
            ),
            (1, 0, 4, 2)
        );
        assert!(rewrite.files_measured <= upload.session.counts.files_changed);
        // With none kept, only the checkout's copy is the repository's.
        let unmapped = Paths::new(&session, home.as_deref(), &[]);
        let as_was = rewrite_measurement(&ledger, &session, &unmapped, Content::Metadata)
            .unwrap()
            .unwrap();
        let paths: Vec<_> = as_was.files.iter().map(|f| f.path.clone()).collect();
        assert_eq!(paths, ["src/a.rs"]);
        assert_eq!((as_was.files_measured, as_was.files_rewritten), (1, 0));
        let kept: Vec<_> = kept.into_iter().collect();
        let paths = Paths::new(&session, home.as_deref(), &kept);
        assert_eq!(paths.of(&at(elsewhere)), as_before(&at(elsewhere)));
        // Kept on the machine: its paths as they are, its measurement too.
        let local = build(&ledger, &session, Content::Local, true, false).unwrap();
        let measured: Vec<_> = local
            .rewrite
            .unwrap()
            .files
            .iter()
            .map(|f| f.path.clone())
            .collect();
        assert_eq!(
            measured,
            [
                as_before(&at(main)),
                as_before(&at(gone)),
                as_before(&at(wt))
            ]
        );

        // Rebuilt once its checkout was gone (no repository is found for
        // it): where it ran, and what was kept, say the same.
        let rebuilt = Session {
            repo: None,
            cwd: Some("/r/main/src".into()),
            ..session.clone()
        };
        let paths = Paths::new(&rebuilt, home.as_deref(), &kept);
        assert_eq!(paths.of(&at(main)), "src/a.rs");
        assert_eq!(paths.of(&at(wt)), "src/a.rs");
        // Running in the other repository: only its worktrees are its.
        let there = Session {
            repo: Some(Repo {
                root: "/r/other".into(),
                ..Default::default()
            }),
            ..session.clone()
        };
        let paths = Paths::new(&there, home.as_deref(), &kept);
        assert_eq!(paths.of(&at(elsewhere)), "src/a.rs");
        assert_eq!(
            paths.of(&at(wt)),
            relative_path(&at(wt), Some("/r/other"), home.as_deref())
        );
        // Its checkout not kept, inside one that is: as it always was, not
        // as a folder of the other; and kept as two repositories, not known.
        for root in ["/r/main/sub", "/r/scratch/twice"] {
            let inside = Session {
                repo: Some(Repo {
                    root: root.into(),
                    ..Default::default()
                }),
                ..session.clone()
            };
            let paths = Paths::new(&inside, home.as_deref(), &kept);
            let file = format!("{root}/src/a.rs");
            assert_eq!(
                paths.of(&file),
                relative_path(&file, Some(root), home.as_deref())
            );
            assert_eq!(
                paths.of(&at(wt)),
                relative_path(&at(wt), Some(root), home.as_deref())
            );
        }
        // Run in a kept worktree, rebuilt once it was gone with a repository
        // found around it (a home directory kept in git): the worktree's.
        let around = Session {
            repo: Some(Repo {
                root: "/r".into(),
                ..Default::default()
            }),
            cwd: Some("/r/scratch/wt/src".into()),
            ..session.clone()
        };
        let paths = Paths::new(&around, home.as_deref(), &kept);
        assert_eq!(paths.of(&at(wt)), "src/a.rs");
        // A checkout not kept, inside one that is, run there: not the other's.
        let inside = Session {
            repo: Some(Repo {
                root: "/r/main/sub".into(),
                ..Default::default()
            }),
            cwd: Some("/r/main/sub".into()),
            ..session.clone()
        };
        let paths = Paths::new(&inside, home.as_deref(), &kept);
        let file = "/r/main/sub/src/a.rs";
        assert_eq!(
            paths.of(file),
            relative_path(file, Some("/r/main/sub"), home.as_deref())
        );
        // None kept: as it always was, two files under one path left two.
        let paths = Paths::new(&session, home.as_deref(), &[]);
        assert_eq!(paths.of(&at(wt)), as_before(&at(wt)));
        assert_eq!(
            paths.of("/r/main/./src/b.rs"),
            as_before("/r/main/./src/b.rs")
        );
        let twice = Session {
            files: vec![
                FileTouched {
                    path: "src/a.rs".into(),
                    ..Default::default()
                };
                2
            ],
            ..session.clone()
        };
        assert_eq!(redact(&twice, Content::Metadata, &paths).files.len(), 2);
    }

    #[test]
    fn url_segments_are_safe() {
        assert_eq!(url_segment("abc-123_x.y"), "abc-123_x.y");
        assert_eq!(url_segment("a/b ?#"), "a%2Fb%20%3F%23");
        assert_eq!(url_segment("é"), "%C3%A9");
    }
}

#[cfg(test)]
mod repo_rules {
    use super::*;

    #[test]
    fn a_path_covers_what_is_inside_it_and_a_remote_does_not() {
        assert!(repo_covered("~/Downloads", "~/Downloads"));
        assert!(repo_covered("~/Downloads/notes", "~/Downloads"));
        assert!(repo_covered("~/Downloads\\notes", "~/Downloads"));
        assert!(repo_covered("~/Downloads/a", "~/Downloads/"));
        assert!(!repo_covered("~/Downloads-backup", "~/Downloads"));
        assert!(!repo_covered("~/downloads", "~/Downloads"));
        assert!(repo_covered("github.com/acme/web", "github.com/acme/web"));
        assert!(!repo_covered(
            "github.com/acme/web-ui",
            "github.com/acme/web"
        ));
        assert!(!repo_covered(
            "github.com/acme/web/extra",
            "github.com/acme/web"
        ));
        assert!(repo_covered("~/Documents", "~"));
        assert!(repo_covered("~/Documents", "~/"));
        assert!(!repo_covered("/tmp/x", "~"));
        assert!(!repo_covered("github.com/acme/web", "~"));
        assert!(repo_covered("~/100%_done/child", "~/100%_done"));
        assert!(!repo_covered("~/100XYdone/child", "~/100%_done"));
        assert!(!repo_covered("", "~/Documents"));
        assert!(!repo_covered("~/Documents", ""));
        assert!(!repo_covered("~/Documents", " "));
        assert!(!repo_covered("~/Documents", "/"));
    }

    #[test]
    fn a_stopped_folder_covers_a_clone_inside_it_that_is_filed_under_its_remote() {
        let rules = |rule: &str| vec![rule.to_string()];
        let clone = Session {
            cwd: Some("~/Documents/client-x/app".into()),
            repo: Some(crate::session::Repo {
                root: "~/Documents/client-x".into(),
                remote: Some("github.com/acme/client-x".into()),
                branch: None,
            }),
            ..Default::default()
        };
        assert!(session_excluded(
            &clone,
            clone.cwd.as_deref(),
            &rules("~/Documents")
        ));
        assert!(session_excluded(
            &clone,
            clone.cwd.as_deref(),
            &rules("~/Documents/client-x/app")
        ));
        assert!(session_excluded(
            &clone,
            clone.cwd.as_deref(),
            &rules("github.com/acme/client-x")
        ));
        assert!(!session_excluded(
            &clone,
            clone.cwd.as_deref(),
            &rules("~/Docs")
        ));
        assert!(!session_excluded(&clone, clone.cwd.as_deref(), &[]));
        // A remote is only the name a session is filed under.
        let odd = Session {
            repo: Some(crate::session::Repo {
                root: "github.com/acme/other".into(),
                remote: Some("github.com/acme/web".into()),
                branch: None,
            }),
            ..Default::default()
        };
        assert!(!session_excluded(
            &odd,
            odd.cwd.as_deref(),
            &rules("github.com/acme/other")
        ));
        let loose = Session {
            cwd: Some("~/Downloads/notes".into()),
            ..Default::default()
        };
        // In no repository: filed under none, and stopped by where it ran.
        assert_eq!(submitted_repo(&loose), None);
        assert!(session_excluded(
            &loose,
            loose.cwd.as_deref(),
            &rules("~/Downloads")
        ));
        assert!(!session_excluded(&Session::default(), None, &rules("~")));
        // Where it ran is not sent outside the home directory and its repository, and a rule names it all the same.
        let in_tmp = Session::default();
        assert!(session_excluded(
            &in_tmp,
            Some("/tmp/scratch/x"),
            &rules("/tmp/scratch")
        ));
        assert!(!session_excluded(
            &in_tmp,
            Some("/tmp/other"),
            &rules("/tmp/scratch")
        ));
        assert!(!session_excluded(&in_tmp, None, &rules("/tmp/scratch")));
    }

    #[test]
    fn a_path_is_worked_out_from_the_root_without_following_links() {
        let here = std::env::current_dir().unwrap();
        assert_eq!(absolute(std::path::Path::new(".")), here);
        assert_eq!(absolute(std::path::Path::new("notes/../.")), here);
        assert_eq!(absolute(std::path::Path::new("notes")), here.join("notes"));
        #[cfg(unix)]
        assert_eq!(
            absolute(std::path::Path::new("/a/./b/../c")),
            std::path::Path::new("/a/c")
        );
    }

    #[test]
    fn a_directory_is_named_as_its_remote_or_its_shortened_path() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
        };
        git(&["init", "--quiet", "--initial-branch", "main"]);
        let path = dir.path().to_string_lossy().into_owned();
        let home = crate::paths::home_dir().map(|home| home.to_string_lossy().into_owned());
        assert_eq!(
            repository_name(&path).unwrap(),
            relative_path(&path, None, home.as_deref())
        );

        git(&["remote", "add", "origin", "git@github.com:acme/hidden.git"]);
        assert_eq!(repository_name(&path).unwrap(), "github.com/acme/hidden");
        let nested = dir.path().join("docs");
        std::fs::create_dir(&nested).unwrap();
        assert_eq!(
            repository_name(&nested.to_string_lossy()).unwrap(),
            "github.com/acme/hidden"
        );

        assert_eq!(
            repository_name("github.com/acme/web").unwrap(),
            "github.com/acme/web"
        );
        assert_eq!(
            repository_name(" ~/sessionly-test-no-such-repo-9f3a/ ").unwrap(),
            "~/sessionly-test-no-such-repo-9f3a"
        );
        assert_eq!(
            repository_name("~\\sessionly-test-no-such-repo-9f3a\\notes").unwrap(),
            "~/sessionly-test-no-such-repo-9f3a/notes"
        );
        assert_eq!(repository_name("~").unwrap(), "~");
        assert_eq!(repository_name("~/").unwrap(), "~");
        assert!(repository_name("").is_err());
        assert!(repository_name("   ").is_err());
        assert!(repository_name("/").is_err());
        assert!(repository_name(&"a".repeat(1025)).is_err());
        assert!(repository_name("has\nbreak").is_err());
        // As the server checks a name: any control character, and length in characters.
        assert!(repository_name("has\u{85}a control").is_err());
        assert!(repository_name(&"😀".repeat(1024)).is_ok());
        assert!(repository_name(&"😀".repeat(1025)).is_err());
    }

    #[test]
    fn a_folder_of_a_home_directory_kept_in_git_is_named_by_its_path() {
        let home = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(home.path())
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
        };
        git(&["init", "--quiet", "--initial-branch", "main"]);
        git(&["remote", "add", "origin", "git@github.com:ann/dotfiles.git"]);
        let downloads = home.path().join("Downloads");
        std::fs::create_dir(&downloads).unwrap();
        // That remote is everything in the home directory: sessions in a
        // folder of it are filed under no repository, and stopped by the folder.
        assert_eq!(
            name_in(&downloads.to_string_lossy(), Some(home.path())).unwrap(),
            "~/Downloads"
        );
        assert_eq!(
            name_in("~/Downloads", Some(home.path())).unwrap(),
            "~/Downloads"
        );
        // A clone in it is its own repository, named by its remote.
        let clone = downloads.join("web");
        std::fs::create_dir(&clone).unwrap();
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(&clone)
            .args(["init", "--quiet", "--initial-branch", "main"])
            .output()
            .unwrap();
        assert!(out.status.success());
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(&clone)
            .args(["remote", "add", "origin", "git@github.com:acme/web.git"])
            .output()
            .unwrap();
        assert!(out.status.success());
        assert_eq!(
            name_in(&clone.to_string_lossy(), Some(home.path())).unwrap(),
            "github.com/acme/web"
        );
    }
}
