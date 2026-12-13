//! Codex may yield a process handle and send PostToolUse only when the
//! caller collects its result. A later look at the same tree can still
//! corroborate edits, without pretending the command finished.
use super::*;

/// A formatter may change indentation, spacing and line breaks. Require a
/// substantial match to the command and keep the actual bytes from disk.
pub(super) fn compact(s: &str) -> String {
    s.chars().filter(|c| !c.is_ascii_whitespace()).collect()
}

pub(super) fn formatted(file: &Value, command: &str, text: &str) -> Option<Value> {
    let path = Path::new(file["path"].as_str()?);
    let name = path.file_name()?.to_str()?;
    // A read such as grep '...' file > log is not a write to file.
    let names = |word: &str| {
        Path::new(word.trim_matches(['\'', '"', ';']))
            .file_name()
            .is_some_and(|n| n == name)
    };
    let redirect = command
        .split('>')
        .skip(1)
        .any(|s| s.split_whitespace().next().is_some_and(names));
    let script = command.contains(name)
        && [
            ".write",
            "write_file",
            "writeFile",
            "sed -i",
            "tee ",
            " -i ",
            "apply_patch",
        ]
        .iter()
        .any(|hint| command.contains(hint));
    if !(redirect || script) || text.len() < TELLING {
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

fn evidence(git: &Git<'_>, open: &Open, after: &Seen, edited: &[Edited]) -> Option<Value> {
    let before = &open.seen;
    if open.command.is_empty()
        || open.id.is_empty()
        || !open.running(after.at)
        || before.tree == after.tree
        || after.seq <= before.seq
        || after.at < before.at
    {
        return None;
    }
    // A commit can land before the next snapshot. Apply the same
    // ancestry and timestamp check as for a normal completion.
    if before.head != after.head
        && !git
            .made_since(
                before.head.as_deref(),
                after.head.as_deref(),
                before.at / 1000,
            )
            .ok()?
    {
        return None;
    }
    let text = compact(&open.command);
    let files = git.diff(&before.tree, &after.tree).ok()?;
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
    (!changes.is_empty()).then(|| json!({"changes":changes}))
}

/// The previous look must be the command's start. Never borrow the whole
/// interval, even when it was short. Another process could be editing too.
pub(super) fn next(git: &Git<'_>, look: &Look, edited: &[Edited]) -> Option<Value> {
    let [.., before, after] = look.marks.as_slice() else {
        return None;
    };
    let open = look.open.iter().find(|o| o.seen.seq == before.seen.seq)?;
    if before.seen.tree == after.seen.tree || open.command.is_empty() {
        return None;
    }
    let said = evidence(git, open, &after.seen, edited)?;
    Some(json!({"recovered":{(open.id.clone()):said}}))
}

pub(super) fn checkpoint(dir: &Path, state: &mut State, now: u64) -> Option<Value> {
    let mut recovered = serde_json::Map::new();
    let deadline = Instant::now() + BUDGET;
    for look in state.roots.values_mut() {
        let Some(open) = look.open.last() else {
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
        let mut git = Git::new(Path::new(&open.root), dir);
        git.deadline = deadline;
        let Ok((tree, head)) = git.snapshot() else {
            continue;
        };
        state.looks += 1;
        let seen = Seen {
            tree,
            head,
            at: now,
            seq: state.looks,
        };
        if let Some(said) = evidence(&git, open, &seen, &state.edited) {
            recovered.insert(open.id.clone(), said);
        }
        look.marks.push(Mark {
            seen,
            ..Mark::default()
        });
        look.trim();
    }
    (!recovered.is_empty()).then(|| json!({"recovered":recovered}))
}

/// Older captures have no checkpoint event. Their private Git store may
/// still have both trees. Never compare a start with today's checkout.
/// Persist verified lines beside the raw capture so trimming the snapshots
/// cannot erase them from the next rebuild.
pub(super) fn retained(
    path: &Path,
    missing: &BTreeMap<String, Value>,
    saved: &mut HashMap<String, Value>,
) {
    let (Some(parent), Some(name), Some(stem)) =
        (path.parent(), path.file_name(), path.file_stem())
    else {
        return;
    };
    let Some(home) = parent.parent().and_then(Path::parent) else {
        return;
    };
    let cache = parent.join("recovered").join(name);
    let _ = crate::jsonl::for_each(&cache, |row| {
        if let Some(id) = row["id"].as_str().filter(|id| missing.contains_key(*id)) {
            saved
                .entry(id.to_owned())
                .or_insert_with(|| row["evidence"].clone());
        }
    });
    let dir = home.join("snapshots").join(stem);
    if missing.keys().all(|id| saved.contains_key(id))
        || !dir.is_dir()
        || crate::config::shell_edits(&home.join("config.json")) == crate::config::ShellEdits::Off
    {
        return;
    }
    let Some(state) = fs::read(dir.join("state.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<State>(&b).ok())
    else {
        return;
    };
    let deadline = Instant::now() + BUDGET;
    for (root, look) in state.roots {
        let mut git = Git::new(Path::new(&root), &dir);
        git.deadline = deadline;
        for open in &look.open {
            if missing
                .get(&open.id)
                .is_none_or(|start| start["payload"]["tool_input"]["command"] != open.command)
                || saved.contains_key(&open.id)
                || open.command.is_empty()
            {
                continue;
            }
            // When the rolling history has been trimmed, the next start
            // still outstanding is itself a saved snapshot.
            let after = look
                .marks
                .iter()
                .map(|m| &m.seen)
                .chain(look.open.iter().map(|o| &o.seen))
                .filter(|s| s.seq > open.seen.seq)
                .min_by_key(|s| s.seq);
            let Some(after) = after else {
                continue;
            };
            if after.tree == open.seen.tree {
                continue;
            }
            if git.objects.get().is_none() && git.locate_objects().is_err() {
                break;
            }
            if let Some(said) = evidence(&git, open, after, &state.edited) {
                let row = json!({"id":open.id,"evidence":said});
                if crate::capture::append(&cache, format!("{row}\n").as_bytes()).is_ok() {
                    saved.insert(open.id.clone(), said);
                }
            }
        }
    }
}
