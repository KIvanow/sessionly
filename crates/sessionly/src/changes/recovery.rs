//! Codex may yield a process handle and send PostToolUse only when the
//! caller collects its result. A later look at the same tree can still
//! corroborate edits, without pretending the command finished.
use super::*;

/// A formatter may change indentation, spacing and line breaks. Require a
/// substantial match to the command and keep the actual bytes from disk.
pub(super) fn compact(s: &str) -> String {
    s.chars().filter(|c| !c.is_ascii_whitespace()).collect()
}

/// The simple commands of a shell command's text, each as its words: split
/// at `|`, `;`, `&` and line ends that no quote holds.
fn simple_commands(command: &str) -> Vec<Vec<&str>> {
    let mut parts = Vec::new();
    let (mut from, mut quote, mut escaped) = (0, None, false);
    for (i, c) in command.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match (quote, c) {
            (None | Some('"'), '\\') => escaped = true,
            (None, '\'' | '"') => quote = Some(c),
            (Some(q), c) if q == c => quote = None,
            (None, '|' | ';' | '&' | '\n') => {
                parts.push(&command[from..i]);
                from = i + 1;
            }
            _ => {}
        }
    }
    parts.push(&command[from..]);
    parts
        .into_iter()
        .map(|part| part.split_whitespace().collect())
        .collect()
}

/// Whether a simple command is one that writes the files it is given: `tee`,
/// or `sed`, `perl` or `ruby` told to edit in place. `grep -i` reads.
fn writes_its_files(words: &[&str]) -> Option<usize> {
    let at = words.iter().position(|word| {
        let program = Path::new(word).file_name().and_then(|n| n.to_str());
        matches!(program, Some("tee" | "sed" | "gsed" | "perl" | "ruby"))
    })?;
    let program = Path::new(words[at]).file_name()?.to_str()?;
    let in_place = |flag: &&str| {
        if flag.starts_with("--") {
            return flag.starts_with("--in-place");
        }
        // `-i`, `-i.bak`, `-ni`, `-pi`: not perl's `-Mstrict` or `-Ilib`.
        flag.strip_prefix('-').is_some_and(|letters| {
            let letters = letters.split('.').next().unwrap_or_default();
            !letters.starts_with(['M', 'I', 'e']) && letters.contains('i')
        })
    };
    (program == "tee" || words[at + 1..].iter().any(in_place)).then_some(at)
}

pub(super) fn formatted(file: &Value, command: &str, text: &str) -> Option<Value> {
    let path = Path::new(file["path"].as_str()?);
    let name = path.file_name()?.to_str()?;
    // By as much of its path as the command gives, where it gives it
    // plainly: `> docs/notes.md` is not a write to `src/notes.md`.
    let names = |word: &&str| {
        let word = word.trim_matches(['\'', '"', ';']);
        let named = Path::new(word.strip_prefix("./").unwrap_or(word));
        let plain = !word.contains(['$', '~', '`'])
            && !named
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir));
        if plain {
            // In full, it may name the checkout through a link.
            path.ends_with(named) || (named.is_absolute() && place(named) == place(path))
        } else {
            named.file_name().is_some_and(|n| n == name)
        }
    };
    // A read such as grep '...' file > log is not a write to file.
    let redirect = command
        .split('>')
        .skip(1)
        .any(|s| s.split_whitespace().next().is_some_and(|word| names(&word)));
    let script = command.contains(name)
        && [".write", "write_file", "writeFile", "apply_patch"]
            .iter()
            .any(|hint| command.contains(hint));
    let in_place = || {
        simple_commands(command).iter().any(|words| {
            writes_its_files(words).is_some_and(|at| words[at + 1..].iter().any(names))
        })
    };
    if !(redirect || script || in_place()) || text.len() < TELLING {
        return None;
    }
    let lines = file["lines"].as_array()?;
    // Bound repeated substring searches on generated files.
    if text.len().saturating_mul(lines.len()) > 64 * 1024 * 1024 {
        return None;
    }
    let mut matched = Vec::new();
    let mut run = Vec::new();
    let mut size = 0;
    let mut total = 0;
    let mut finish = |run: &mut Vec<&Value>, size: &mut usize| {
        if *size >= TELLING
            && run.iter().any(|line| {
                line.as_str()
                    .is_some_and(|s| s.chars().any(char::is_alphanumeric))
            })
        {
            matched.extend(run.iter().copied().cloned());
        }
        run.clear();
        *size = 0;
    };
    let mut joined = String::new();
    for line in lines {
        let Some(added) = line.as_str()?.strip_prefix('+') else {
            finish(&mut run, &mut size);
            joined.clear();
            continue;
        };
        let word = compact(added);
        if word.is_empty() {
            continue;
        }
        total += word.len();
        // Keep the search bounded even for a generated file. Short lines
        // count only in a contiguous passage backed by a longer match.
        if joined.len() + word.len() > 4096 || !text.contains(&format!("{joined}{word}")) {
            finish(&mut run, &mut size);
            joined.clear();
            if !text.contains(&word) {
                continue;
            }
        }
        joined.push_str(&word);
        size += word.len();
        run.push(line);
    }
    finish(&mut run, &mut size);
    let found: usize = matched
        .iter()
        .filter_map(Value::as_str)
        .map(|s| compact(&s[1..]).len())
        .sum();
    if found == 0 || found * 2 < total {
        return None;
    }
    let mut result = file.clone();
    result["lines"] = Value::Array(matched);
    Some(result)
}

/// What changed from a command's start to the look `after` that its text
/// spells out. An error is git's: nothing is known then, and it may be
/// asked again.
fn evidence(
    git: &Git<'_>,
    open: &Open,
    after: &Seen,
    edited: &[Edited],
) -> Result<Option<Value>, Stop> {
    let before = &open.seen;
    if open.command.is_empty()
        || open.id.is_empty()
        || !open.running(after.at)
        || before.tree == after.tree
        || after.seq <= before.seq
        || after.at < before.at
    {
        return Ok(None);
    }
    // A commit can land before the next snapshot. Apply the same
    // ancestry and timestamp check as for a normal completion.
    if before.head != after.head
        && !git.made_since(
            before.head.as_deref(),
            after.head.as_deref(),
            before.at / 1000,
        )?
    {
        return Ok(None);
    }
    let text = compact(&open.command);
    let files = git.diff(&before.tree, &after.tree)?;
    let changes: Vec<_> = files
        .iter()
        .filter_map(|file| {
            let path = place(Path::new(file["path"].as_str()?));
            if edited
                .iter()
                .any(|e| Path::new(&e.path) == path && (e.at >= before.at || e.open))
            {
                return None;
            }
            formatted(file, &open.command, &text)
        })
        .collect();
    Ok((!changes.is_empty()).then(|| json!({"changes":changes})))
}

/// The previous look must be the command's start. Never borrow the whole
/// interval, even when it was short. Another process could be editing too.
///
/// The stretch is then one answered for by a command's text: a command at
/// work beside it answers for it by its own text, not whole, or the lines
/// would be told twice. So does the command itself, should its end come.
pub(super) fn next(git: &Git<'_>, look: &mut Look, edited: &[Edited]) -> Option<Value> {
    let [.., before, after] = look.marks.as_mut_slice() else {
        return None;
    };
    let open = look
        .open
        .iter_mut()
        .find(|o| o.seen.seq == before.seen.seq)?;
    if before.seen.tree == after.seen.tree || open.command.is_empty() {
        return None;
    }
    let said = evidence(git, open, &after.seen, edited).ok()??;
    open.recovered = true;
    before.spoken = true;
    Some(json!({"recovered":{(open.id.clone()):said}}))
}

pub(super) fn checkpoint(dir: &Path, state: &mut State, now: u64) -> Option<Value> {
    let mut recovered = serde_json::Map::new();
    let deadline = Instant::now() + CHECKPOINT_BUDGET;
    for look in state.roots.values_mut() {
        let Some(open) = look.open.last_mut() else {
            continue;
        };
        if !open.running(now)
            || open.command.is_empty()
            || look
                .marks
                .last()
                .is_none_or(|m| m.seen.seq != open.seen.seq)
        {
            continue;
        }
        let root = PathBuf::from(&open.root);
        let mut git = Git::new(&root, dir);
        git.deadline = deadline;
        let (tree, head) = match git.snapshot() {
            Ok(read) => read,
            Err(stop) => {
                // Not tried again here: the session's lock is held. The
                // command's next look is still its start's, and may tell.
                if stop == Stop::TimedOut {
                    git.unlock();
                }
                continue;
            }
        };
        state.looks += 1;
        let seen = Seen {
            tree,
            head,
            at: now,
            seq: state.looks,
        };
        if let Ok(Some(said)) = evidence(&git, open, &seen, &state.edited) {
            recovered.insert(open.id.clone(), said);
            open.recovered = true;
            // Its start's, the last look so far: see `next`.
            if let Some(start) = look.marks.last_mut() {
                start.spoken = true;
            }
        }
        look.marks.push(Mark {
            seen,
            ..Mark::default()
        });
        look.trim();
    }
    (!recovered.is_empty()).then(|| json!({"recovered":recovered}))
}

/// A file tool's event in a capture, as `observe` notes it for the session
/// while it runs: what the session remembers of them it forgets in time,
/// and the capture does not. A tool seen to start is taken to be at work for
/// as long as one never seen to end is.
pub(super) fn edit(record: &Value, edits: &mut Vec<Edited>) {
    let p = &record["payload"];
    let tool = p["tool_name"].as_str().unwrap_or_default();
    let ended = match record["hook"].as_str().map(str::to_lowercase).as_deref() {
        Some("pretooluse") => false,
        Some("posttooluse" | "posttoolusefailure" | "afterfileedit") => true,
        _ => return,
    };
    if tool.is_empty()
        || tool == TURN_TOOL
        || SHELL_TOOLS.contains(&tool)
        || READ_ONLY.contains(&tool)
    {
        return;
    }
    let at = record["received_at"]
        .as_str()
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
        .and_then(|at| u64::try_from(at.timestamp_millis()).ok());
    let Some(at) = at else {
        return;
    };
    for path in named_in(p).1 {
        edits.push(Edited {
            path: path.to_string_lossy().into_owned(),
            at: if ended { at } else { at + EDIT_LASTS_MS },
            open: false,
        });
    }
}

/// Older captures have no checkpoint event. Their private Git store may
/// still have both trees. Never compare a start with today's checkout.
/// Persist verified lines beside the raw capture so trimming the snapshots
/// cannot erase them from the next rebuild. What is sure never to be found
/// is kept there too, for this version, and not worked out at each rebuild.
/// `edits` are the capture's own file tool events (see `edit`).
pub(super) fn retained(
    path: &Path,
    missing: &BTreeMap<String, Value>,
    saved: &mut HashMap<String, Value>,
    edits: Vec<Edited>,
) {
    const VERSION: &str = env!("CARGO_PKG_VERSION");
    let (Some(parent), Some(name), Some(stem)) =
        (path.parent(), path.file_name(), path.file_stem())
    else {
        return;
    };
    let Some(home) = parent.parent().and_then(Path::parent) else {
        return;
    };
    let cache = parent.join("recovered").join(name);
    let mut never = HashSet::new();
    let _ = crate::jsonl::for_each(&cache, |row| {
        let Some(id) = row["id"].as_str().filter(|id| missing.contains_key(*id)) else {
            return;
        };
        if !row["evidence"].is_null() {
            saved
                .entry(id.to_owned())
                .or_insert_with(|| row["evidence"].clone());
        } else if row["by"] == VERSION {
            never.insert(id.to_owned());
        }
    });
    let dir = home.join("snapshots").join(stem);
    let mut left: HashSet<&str> = missing
        .keys()
        .map(String::as_str)
        .filter(|id| !saved.contains_key(*id) && !never.contains(*id))
        .collect();
    if left.is_empty()
        || !dir.is_dir()
        || crate::config::shell_edits(&home.join("config.json")) == crate::config::ShellEdits::Off
    {
        return;
    }
    let Some(mut state) = fs::read(dir.join("state.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<State>(&b).ok())
    else {
        return;
    };
    let keep = |id: &str, evidence: Option<&Value>| {
        let row = json!({"id":id,"evidence":evidence,"by":VERSION});
        crate::capture::append(&cache, format!("{row}\n").as_bytes()).is_ok()
    };
    // By the names the file system knows them by, as the session's own are.
    let mut edits = Some(edits);
    let deadline = Instant::now() + BUDGET;
    // Git that gave no answer may give one at the next rebuild.
    let mut unknown = false;
    'roots: for (root, look) in &state.roots {
        let mut git = Git::new(Path::new(root), &dir);
        git.deadline = deadline;
        for open in &look.open {
            if !left.contains(open.id.as_str()) {
                continue;
            }
            let start = &missing[&open.id];
            // The look right after its start, and no later one: the mark
            // that follows its start's, or, once the rolling history was
            // trimmed, a start still outstanding that was the very next.
            let after = match look.marks.iter().position(|m| m.seen.seq == open.seen.seq) {
                Some(at) => match look.marks.get(at + 1) {
                    Some(next) => Some(&next.seen),
                    // No look since: there may be one yet.
                    None => {
                        left.remove(open.id.as_str());
                        continue;
                    }
                },
                None => look
                    .open
                    .iter()
                    .map(|o| &o.seen)
                    .chain(look.marks.iter().map(|m| &m.seen))
                    .find(|s| s.seq == open.seen.seq + 1),
            };
            let after = after.filter(|after| {
                start["payload"]["tool_input"]["command"] == open.command
                    && !open.command.is_empty()
                    && after.tree != open.seen.tree
            });
            let Some(after) = after else {
                continue;
            };
            if git.objects.get().is_none() && git.locate_objects().is_err() {
                unknown = true;
                break 'roots;
            }
            if let Some(edits) = edits.take() {
                state.edited.extend(edits.into_iter().map(|mut edit| {
                    edit.path = place(Path::new(&edit.path)).to_string_lossy().into_owned();
                    edit
                }));
            }
            match evidence(&git, open, after, &state.edited) {
                Ok(Some(said)) => {
                    if keep(&open.id, Some(&said)) {
                        saved.insert(open.id.clone(), said);
                    }
                    left.remove(open.id.as_str());
                }
                Ok(None) => {}
                Err(_) => {
                    unknown = true;
                    left.remove(open.id.as_str());
                }
            }
        }
    }
    // What is left was not seen to begin, or has nothing to tell.
    if !unknown {
        for id in left {
            keep(id, None);
        }
    }
}
