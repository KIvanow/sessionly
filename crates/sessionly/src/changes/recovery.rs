//! Codex may yield a process handle and send PostToolUse only when the
//! caller collects its result. A later look at the same tree can still
//! corroborate edits, without pretending the command finished.
use super::*;

/// A formatter may change indentation, spacing and line breaks. Require a
/// substantial match to the command and keep the actual bytes from disk.
pub(super) fn compact(s: &str) -> String {
    s.chars().filter(|c| !c.is_ascii_whitespace()).collect()
}

/// Keep each program's redirects and heredoc separate from later commands.
#[derive(Default)]
struct Simple<'a> {
    text: &'a str,
    targets: Vec<&'a str>,
    body: Option<&'a str>,
}

fn shell_parts(command: &str) -> Vec<Simple<'_>> {
    let bytes = command.as_bytes();
    let mut parts = Vec::new();
    let mut part = Simple::default();
    let mut ends = Vec::new();
    let (mut from, mut quote, mut i) = (0, None, 0);
    let mut arithmetic = 0usize;
    while i < bytes.len() {
        let c = bytes[i];
        match (quote, c) {
            (None | Some(b'"'), b'\\') => i += 1,
            (None, b'\'' | b'"') => quote = Some(c),
            (Some(q), c) if q == c => quote = None,
            (None, b'#') if i == from || bytes[i - 1].is_ascii_whitespace() => {
                part.text = &command[from..i];
                i += command[i..].find('\n').unwrap_or(bytes.len() - i);
                from = i;
                continue;
            }
            (None, b'(') if arithmetic > 0 || bytes.get(i + 1) == Some(&b'(') => arithmetic += 1,
            (None, b')') if arithmetic > 0 => arithmetic -= 1,
            (None, _) if arithmetic > 0 => {}
            (None, b'<')
                if bytes.get(i + 1) == Some(&b'<')
                    && bytes.get(i + 2) != Some(&b'<')
                    && (i == 0 || bytes[i - 1] != b'<') =>
            {
                let rest = &command[i + 2..];
                let tabs = rest.starts_with('-');
                let word = rest
                    .strip_prefix('-')
                    .unwrap_or(rest)
                    .trim_start_matches([' ', '\t'])
                    .split(|c: char| c.is_whitespace() || ";|&<>()".contains(c))
                    .next()
                    .unwrap_or_default()
                    .trim_matches(['\'', '"', '\\']);
                if !word.is_empty() {
                    ends.push((parts.len(), word, tabs));
                }
                i += 1;
            }
            (None, b'>') => {
                let word = command[i + 1..]
                    .trim_start_matches(['>', '|', ' ', '\t'])
                    .split(|c: char| c.is_whitespace() || ";|&<>".contains(c))
                    .next()
                    .unwrap_or_default();
                if !word.is_empty() {
                    part.targets.push(word);
                }
            }
            (None, b'|' | b';' | b'&' | b'\n') => {
                if part.text.is_empty() {
                    part.text = &command[from..i];
                }
                parts.push(std::mem::take(&mut part));
                from = i + 1;
                if c == b'\n' {
                    for (index, end, tabs) in ends.drain(..) {
                        let start = from;
                        for line in command[start..].split_inclusive('\n') {
                            let bare = line.strip_suffix('\n').unwrap_or(line);
                            let delimiter = if tabs {
                                bare.trim_start_matches('\t')
                            } else {
                                bare
                            };
                            let before = from;
                            from += line.len();
                            if delimiter == end {
                                parts[index].body = Some(&command[start..before]);
                                break;
                            }
                        }
                    }
                    i = from;
                    continue;
                }
            }
            _ => {}
        }
        i += 1;
    }
    if part.text.is_empty() {
        part.text = &command[from..];
    }
    parts.push(part);
    parts
}

/// Skip shell assignments and common launchers, never arbitrary arguments.
fn program(words: &[&str]) -> Option<usize> {
    words.iter().position(|word| {
        let sets = word.split_once('=').is_some_and(|(name, _)| {
            !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        });
        !sets
            && ![
                "env", "sudo", "exec", "time", "command", "uv", "poetry", "pipenv", "run",
            ]
            .contains(word)
    })
}

fn writes_path(command: &str, path: &Path) -> bool {
    let mut dir = PathBuf::new();
    for part in shell_parts(command) {
        let names = |word: &&str| {
            let word = word.trim_matches(['\'', '"']);
            if word.is_empty() {
                return false;
            }
            let named = Path::new(word.strip_prefix("./").unwrap_or(word));
            if word.contains(['$', '~', '`'])
                || named
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return named
                    .file_name()
                    .is_some_and(|n| Some(n) == path.file_name());
            }
            let named = dir.join(named);
            path.ends_with(&named) || (named.is_absolute() && place(&named) == place(path))
        };
        if part.targets.iter().any(&names) {
            return true;
        }
        let words: Vec<_> = part.text.split_whitespace().collect();
        let Some(at) = program(&words) else {
            continue;
        };
        let executable = words[at];
        let args = &words[at + 1..];
        if writes_its_files(executable, args) && args.iter().any(&names) {
            return true;
        }
        let after = executable.as_ptr() as usize - part.text.as_ptr() as usize + executable.len();
        if script_run_writes(executable, &part.text[after..], part.body, &names) {
            return true;
        }
        if executable == "cd" {
            if let Some(to) = args.last() {
                let to = to.trim_matches(['\'', '"']);
                if to.contains(['$', '~', '`']) {
                    dir.clear();
                } else {
                    for item in Path::new(to).components() {
                        match item {
                            std::path::Component::ParentDir => {
                                dir.pop();
                            }
                            std::path::Component::CurDir => {}
                            _ => dir.push(item),
                        }
                    }
                }
            }
        }
    }
    false
}

/// Whether a simple command is one that writes the files it is given: `tee`,
/// or `sed`, `perl` or `ruby` told to edit in place. `grep -i` reads.
fn writes_its_files(executable: &str, args: &[&str]) -> bool {
    let program = Path::new(executable).file_name().and_then(|n| n.to_str());
    if program == Some("tee") {
        return true;
    }
    if !matches!(program, Some("sed" | "gsed" | "perl" | "ruby")) {
        return false;
    }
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
    args.iter().any(in_place)
}

/// Split only at statement boundaries outside strings and comments. The
/// original quoted operands are needed to identify literal destinations.
fn statements(script: &str, js: bool) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut chars = script.char_indices().peekable();
    let mut quote = None;
    while let Some((i, c)) = chars.next() {
        if let Some(q) = quote {
            if c == '\\' {
                chars.next();
            } else if c == q {
                quote = None;
            }
            continue;
        }
        let next = chars.peek().map(|(_, c)| *c);
        if matches!(c, '\'' | '"' | '`') {
            quote = Some(c);
        } else if c == ';' || c == '\n' {
            out.push(script[start..i].trim());
            start = i + 1;
        } else if (!js && c == '#') || (js && c == '/' && next == Some('/')) {
            out.push(script[start..i].trim());
            start = chars
                .find(|(_, c)| *c == '\n')
                .map_or(script.len(), |(i, _)| i + 1);
        } else if js && c == '/' && next == Some('*') {
            chars.next();
            start = script.len();
            while let Some((_, c)) = chars.next() {
                if c == '*' && chars.peek().is_some_and(|(_, c)| *c == '/') {
                    start = chars.next().unwrap().0 + 1;
                    break;
                }
            }
        }
    }
    out.push(script[start..].trim());
    out
}

/// Recognize literal destinations in one interpreter invocation only.
fn script_run_writes(
    program: &str,
    args: &str,
    body: Option<&str>,
    names: &impl Fn(&&str) -> bool,
) -> bool {
    fn literal(expr: &str) -> Option<&str> {
        let expr = expr.trim();
        let expr = expr
            .strip_prefix("Path(")
            .or_else(|| expr.strip_prefix("pathlib.Path("))
            .and_then(|s| s.strip_suffix(')'))
            .unwrap_or(expr)
            .trim();
        let quote = expr.chars().next().filter(|c| matches!(c, '\'' | '"'))?;
        let path = expr.strip_prefix(quote)?.strip_suffix(quote)?;
        (!path.is_empty() && !path.contains(quote)).then_some(path)
    }
    let program = Path::new(program).file_name().and_then(|s| s.to_str());
    if program == Some("apply_patch") {
        return body.unwrap_or(args).lines().any(|line| {
            ["*** Add File: ", "*** Update File: ", "*** Delete File: "]
                .iter()
                .any(|prefix| line.strip_prefix(prefix).is_some_and(|s| names(&s)))
        });
    }
    if !matches!(program, Some("python" | "python3" | "node" | "nodejs")) {
        return false;
    }
    let args = args.trim_start();
    let js = matches!(program, Some("node" | "nodejs"));
    let script = if let Some(source) = args.strip_prefix(if js { "-e " } else { "-c " }) {
        let source = source.trim();
        let Some(q) = source.chars().next().filter(|c| matches!(c, '\'' | '"')) else {
            return false;
        };
        let Some(source) = source.strip_prefix(q).and_then(|s| s.strip_suffix(q)) else {
            return false;
        };
        source
    } else if let Some(body) = body {
        body
    } else {
        return false;
    };
    let mut vars = HashMap::new();
    for line in statements(script, js) {
        if let Some((key, value)) = line.split_once('=') {
            let key = key.trim();
            if let Some(path) = literal(value) {
                vars.insert(key, path);
            } else {
                vars.remove(key);
            }
        }
        let matches = |expr: &str| {
            literal(expr)
                .or_else(|| vars.get(expr.trim()).copied())
                .is_some_and(|s| names(&s))
        };
        for method in [".write_text(", ".write_bytes("] {
            if line
                .split_once(method)
                .is_some_and(|(receiver, _)| matches(receiver))
            {
                return true;
            }
        }
        // Called on whatever has it: `fs`, `require('fs')`, `fs.promises`.
        for func in [
            "writeFileSync(",
            "writeFile(",
            "appendFileSync(",
            "appendFile(",
            "write_file(",
        ] {
            if line
                .split_once(func)
                .filter(|(prefix, _)| {
                    let receiver = prefix.trim_start_matches("await ").trim_start();
                    receiver.is_empty()
                        || (receiver.ends_with('.')
                            && (receiver.starts_with("require('fs').")
                                || receiver.starts_with("require(\"fs\").")
                                || receiver
                                    .chars()
                                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_'))))
                })
                .and_then(|(_, s)| s.split_once(','))
                .is_some_and(|(arg, _)| matches(arg))
            {
                return true;
            }
        }
        // Opened to be written, as `with open(…) as f:` or `f = open(…)`.
        let opened = line.strip_prefix("with ").unwrap_or(line);
        let opened = match opened.split_once('=') {
            Some((_, value)) if value.trim_start().starts_with("open(") => value.trim_start(),
            _ => opened,
        };
        if let Some((arg, rest)) = opened.strip_prefix("open(").and_then(|s| s.split_once(',')) {
            let mode = rest.split([',', ')']).next().and_then(literal);
            if mode.is_some_and(|m| m.contains(['w', 'a', 'x'])) && matches(arg) {
                return true;
            }
        }
    }
    false
}

pub(super) fn formatted(file: &Value, command: &str, text: &str) -> Option<Value> {
    let path = Path::new(file["path"].as_str()?);
    if text.len() < TELLING || !writes_path(command, path) {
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
    before: &Seen,
    after: &Seen,
    edited: &[Edited],
) -> Result<Option<Value>, Stop> {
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
            if edited.iter().any(|e| {
                Path::new(&e.path) == path
                    && e.at <= after.at
                    && (e.at >= before.at
                        || (e.open && before.at.saturating_sub(e.at) < EDIT_LASTS_MS))
            }) {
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
/// would be told twice. Its own end can replace the provisional answer.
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
    let said = evidence(git, open, &open.seen, &after.seen, edited).ok()??;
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
        let Some(last) = look.marks.last() else {
            continue;
        };
        if !open.running(now)
            || open.command.is_empty()
            || open.recovered
            || (last.seen.seq != open.seen.seq && last.retry_for != Some(open.seen.seq))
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
        // An unchanged turn boundary is not the final look. The process
        // may write before SessionEnd or the next shell command starts.
        if tree == last.seen.tree && head == last.seen.head {
            continue;
        }
        state.looks += 1;
        let seen = Seen {
            tree,
            head,
            at: now,
            seq: state.looks,
        };
        if let Ok(Some(said)) = evidence(&git, open, &last.seen, &seen, &state.edited) {
            recovered.insert(open.id.clone(), said);
            open.recovered = true;
            // Only the interval since the last checkpoint has evidence.
            if let Some(start) = look.marks.last_mut() {
                start.spoken = true;
            }
        }
        look.marks.push(Mark {
            retry_for: (!open.recovered).then_some(open.seen.seq),
            seen,
            ..Mark::default()
        });
        look.trim();
    }
    (!recovered.is_empty()).then(|| json!({"recovered":recovered}))
}

/// Hook events can arrive out of order. Pair by call and path before
/// deciding whether a file tool was active between the two snapshots.
#[derive(Default)]
pub(super) struct FileEdits {
    calls: HashMap<(String, PathBuf), (Option<u64>, Option<u64>)>,
}

impl FileEdits {
    pub(super) fn observe(&mut self, record: &Value) {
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
        let Some(at) = record["received_at"]
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .and_then(|at| u64::try_from(at.timestamp_millis()).ok())
        else {
            return;
        };
        let id = p["tool_use_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("unpaired:{}", self.calls.len()));
        for path in named_in(p).1 {
            let pair = self.calls.entry((id.clone(), path)).or_default();
            if ended {
                pair.1 = Some(at);
            } else {
                pair.0 = Some(at);
            }
        }
    }

    fn overlapping(&self, from: u64, to: u64) -> Vec<Edited> {
        self.calls
            .iter()
            .filter_map(|((_, path), &(start, end))| {
                let first = start.or(end)?;
                let last = end.unwrap_or_else(|| first.saturating_add(EDIT_LASTS_MS));
                (first <= to && last >= from).then(|| Edited {
                    path: place(path).to_string_lossy().into_owned(),
                    at: from,
                    open: false,
                })
            })
            .collect()
    }
}

/// Older captures have no checkpoint event. Their private Git store may
/// still have both trees. Never compare a start with today's checkout.
/// Persist verified lines beside the raw capture so trimming the snapshots
/// cannot erase them from the next rebuild. What is sure never to be found
/// is kept there too, for this version, and not worked out at each rebuild.
/// `edits` are the capture's own file tool events.
pub(super) fn retained(
    path: &Path,
    missing: &BTreeMap<String, Value>,
    ends: &HashSet<String>,
    saved: &mut HashMap<String, Value>,
    edits: FileEdits,
) {
    const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), "-intervals-3");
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
        .filter(|id| !ends.contains(*id) && !saved.contains_key(*id) && !never.contains(*id))
        .collect();
    if left.is_empty()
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
    let keep = |id: &str, evidence: Option<&Value>| {
        let row = json!({"id":id,"evidence":evidence,"by":VERSION});
        crate::capture::append(&cache, format!("{row}\n").as_bytes()).is_ok()
    };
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
                // A different completion already accounted for this interval.
                Some(at) if look.marks[at].told => continue,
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
            let mut active = edits.overlapping(open.seen.at, after.at);
            active.extend(state.edited.iter().filter(|e| !e.open).cloned());
            match evidence(&git, open, &open.seen, after, &active) {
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
