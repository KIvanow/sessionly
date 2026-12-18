//! How many findings a review's reply says it has, and where: read on the
//! machine, and only the number and each place's file and line kept. A guess
//! at a few known wordings, where not knowing is the safe side: a reply
//! worded another way has no count.

use serde_json::Value;

use crate::session::FindingAt;

/// How far into a reply its number of findings is looked for: its first lines.
const FINDINGS_WITHIN: usize = 400;

/// How many findings a review's reply says it has, where it says so in a way
/// that can be relied on: a JSON list of them (the whole reply, or the last
/// fenced `json` block in it of objects that each have a `file` or `path`
/// and a `line`, as `/code-review` ends with, whatever the words before it
/// say), or in its first lines a
/// number of findings, issues, problems or bugs that the reply opens a sentence with or
/// says it found, kept or has ("15 findings, most severe first", "I reviewed
/// PR #50 and found 4 issues", "there are no findings"). Read here on the
/// machine; only the number is kept.
///
/// None when the reply words it another way, and when it is not clear which
/// number is meant: "the two earlier findings are fixed" counts nothing, two
/// different numbers are none unless one is what was kept, and none of one
/// kind ("no blocking bugs", "no bugs that crash anything", "no bugs found,
/// but 3 style issues", "No issues. However, two nits.") is not none at all.
pub fn findings_in(reply: &str) -> Option<u64> {
    let reply = reply.trim();
    if let Some(block) = reply.strip_prefix("```json") {
        let list = block.rsplit_once("```").map_or(block, |(list, _)| list);
        return match serde_json::from_str::<Value>(list.trim()).ok()? {
            Value::Array(found) => Some(found.len() as u64),
            _ => None,
        };
    }
    if let Some(list) = listed_in(reply) {
        return Some(list.len() as u64);
    }
    const THINGS: &[&str] = &[
        "finding", "findings", "issue", "issues", "problem", "problems", "bug", "bugs",
    ];
    // What says that the number after it is this review's.
    const FRAMES: &[&str] = &[
        "found",
        "kept",
        "keeping",
        "are",
        "is",
        "has",
        "have",
        "with",
        "reports",
        "reporting",
    ];
    const NOT_A_KIND: &[&str] = &["of", "the", "in", "and", "or", "to", "for", "on", "from"];
    const WORDS: &[&str] = &[
        "no",
        "one",
        "two",
        "three",
        "four",
        "five",
        "six",
        "seven",
        "eight",
        "nine",
        "ten",
        "eleven",
        "twelve",
        "thirteen",
        "fourteen",
        "fifteen",
        "sixteen",
        "seventeen",
        "eighteen",
        "nineteen",
        "twenty",
    ];
    let head: String = reply.chars().take(FINDINGS_WITHIN).collect();
    let raw: Vec<&str> = head.split_whitespace().collect();
    let clean = |word: &str| {
        word.trim_matches(|c: char| !c.is_alphanumeric())
            .to_ascii_lowercase()
    };
    let number = |word: &str| -> Option<u64> {
        if word.starts_with('#') {
            return None;
        }
        let word = clean(word);
        match WORDS.iter().position(|w| *w == word) {
            Some(n) => Some(n as u64),
            None => word.parse().ok().filter(|_| word.len() <= 4),
        }
    };
    let (mut kept, mut counts): (Vec<u64>, Vec<u64>) = (Vec::new(), Vec::new());
    for (i, word) in raw.iter().enumerate() {
        if !THINGS.contains(&clean(word).as_str()) || i == 0 {
            continue;
        }
        // "4 issues", or with what kind between: "4 blocking issues".
        let at = match number(raw[i - 1]) {
            Some(_) => i - 1,
            None if i >= 2 && !NOT_A_KIND.contains(&clean(raw[i - 1]).as_str()) => i - 2,
            None => continue,
        };
        let Some(count) = number(raw[at]) else {
            continue;
        };
        // None of a kind says nothing of the other kinds, and nor does
        // none that is then narrowed ("no bugs that block it", "no bugs
        // found, but several smaller problems").
        if count == 0 && (at != i - 1 || narrowed(&raw, i)) {
            continue;
        }
        let before = at.checked_sub(1).map(|b| raw[b]);
        let frame = before.map(clean).unwrap_or_default();
        let opens = before.is_none_or(|b| b.ends_with(['.', ':', '!', '?']));
        if frame == "kept" || frame == "keeping" {
            kept.push(count);
        } else if opens || FRAMES.contains(&frame.as_str()) {
            counts.push(count);
        }
    }
    let one = |of: &[u64]| of.first().copied().filter(|n| of.iter().all(|m| m == n));
    one(&kept).or_else(|| one(&counts).filter(|_| kept.is_empty()))
}

/// True where the none said of the noun at `i` ("no bugs") is then narrowed:
/// by the word straight after it, by one further on in its sentence, or by
/// the word the next sentence opens with.
fn narrowed(raw: &[&str], i: usize) -> bool {
    // Straight after "no bugs": what makes it none of some, not none at all.
    const STRAIGHT: &[&str] = &["that", "which", "worth", "of"];
    // The same anywhere in the rest of the sentence ("no bugs found, but 3
    // style issues"), and as what the next one opens with ("No issues.
    // However, two nits.").
    const LATER: &[&str] = &[
        "but",
        "except",
        "beyond",
        "other",
        "apart",
        "aside",
        "though",
        "although",
        "however",
        "only",
        "just",
        "besides",
        "save",
        "exception",
        "far",
        "yet",
        "still",
    ];
    // Short forms that end in a full stop and end no sentence.
    const SHORT: &[&str] = &["e.g.", "i.e.", "etc.", "vs."];
    // A word may have another stuck to it ("found,but").
    let parts = |word: &str| -> Vec<String> {
        word.split(|c: char| !c.is_alphanumeric())
            .filter(|part| !part.is_empty())
            .map(str::to_ascii_lowercase)
            .collect()
    };
    let ends = |word: &str| {
        let word = word.trim_end_matches(['"', '\'', ')', '*', '_', '`', '”', '’']);
        let short = word.trim_start_matches(['(', '"']).to_ascii_lowercase();
        // "found... but" goes on.
        word.ends_with(['.', '!', '?']) && !word.ends_with("..") && !SHORT.contains(&short.as_str())
    };
    let last = (i..raw.len())
        .find(|at| ends(raw[*at]))
        .unwrap_or(raw.len() - 1);
    let rest = &raw[i + 1..=last];
    let first = |word: &&str| parts(word).into_iter().next();
    let is = |of: &[&str], word: Option<String>| word.is_some_and(|w| of.contains(&w.as_str()));
    is(STRAIGHT, rest.first().and_then(first))
        || rest
            .iter()
            .flat_map(|word| parts(word))
            .any(|w| LATER.contains(&w.as_str()))
        || is(LATER, raw.get(last + 1).and_then(first))
}

/// Kinds of file a name with no `/` in it is taken to be by how it ends
/// (`Cargo.toml:12`): anything else with no `/` is too like a host
/// (`example.com:443`) to be one. A path with a `/` ends in any kind.
const KINDS: &[&str] = &[
    "astro", "bash", "c", "cc", "cfg", "cjs", "conf", "cpp", "cs", "css", "cts", "dart", "ex",
    "exs", "fish", "go", "gradle", "graphql", "h", "hcl", "hpp", "html", "ini", "java", "js",
    "json", "jsonc", "jsx", "kt", "kts", "less", "lock", "lua", "md", "mdx", "mjs", "mts", "php",
    "pl", "plist", "proto", "ps1", "py", "rb", "rs", "sass", "scala", "scss", "sh", "sql",
    "svelte", "swift", "tf", "toml", "ts", "tsx", "txt", "vue", "xml", "yaml", "yml", "zig", "zsh",
];

/// Files known by a name with no kind (`Dockerfile:4`).
const NAMES: &[&str] = &[
    "Dockerfile",
    "Makefile",
    "Justfile",
    "Rakefile",
    "Gemfile",
    "Procfile",
    "Containerfile",
];

/// Characters of a path as a reply writes one. No `:` (a URL's scheme, a
/// drive) and no `\` (Windows).
fn of_a_path(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | '@' | '+' | '~')
}

/// Where a review's reply says its findings are, file and line only: read
/// here on the machine, and nothing else of the reply is kept.
///
/// A list of findings as JSON in the reply (the last fenced `json` block of
/// objects that each have a `file` or `path` and a `line`, as `/code-review`
/// ends with) is what it says. Without one, the `path:line` each finding the
/// text has names first (see `named_in`):
/// `src/a.ts:12`, in backticks or not, in a table or a list; of a range
/// (`a.ts:12-30`) its first line, as a finding reported as a list has one
/// line; `a.ts:12:5` is line 12. A path has a `/` in it, or ends in a known
/// kind of file (`KINDS`, `NAMES`). Not one: a URL (`https://host:443/…`, or
/// a file at the end of one), a time (`10:30`), a version or an address
/// (`1.2.3:4`, `127.0.0.1:8080`), a host and port (`db.example.com:5432`),
/// line 0, a path stuck to more text (`a.rs:12abc`), and Windows paths. A
/// place named twice is here twice (see `reviews::measure`).
///
/// None where the reply names no place.
pub fn locations_in(reply: &str) -> Option<Vec<FindingAt>> {
    let found = match listed_in(reply) {
        // A list's file is the repository's, as `ReportFindings`'s is: one
        // at its top is said to be there (`./README.md`), where a name alone
        // in words is only a name (see `reviews::placed`).
        Some(list) => super::located(&list)
            .into_iter()
            .map(|mut at| {
                if !at.path.contains(['/', '\\']) {
                    at.path = format!("./{}", at.path);
                }
                at
            })
            .collect(),
        None => named_in(reply),
    };
    (!found.is_empty()).then_some(found)
}

/// The JSON list of findings in the reply, if it has one: the last fenced
/// `json` block that is a list of them, each with a `file` or a `path` and a
/// `line` (an earlier one may be an example or a fixture the review quotes).
/// An empty list is one only as the reply's last `json` block: none found.
/// A line written as a string of digits is read as the number.
fn listed_in(reply: &str) -> Option<Vec<Value>> {
    let mut rest = reply;
    let (mut found, mut empty) = (None, false);
    while let Some(start) = rest.find("```json") {
        let block = &rest[start + "```json".len()..];
        // It ends at a fence that closes a list: a finding may quote one.
        let mut ends = block.match_indices("```").map(|(end, _)| end);
        let parsed = ends.find_map(|end| match serde_json::from_str(block[..end].trim()) {
            Ok(Value::Array(list)) => Some((list, end)),
            _ => None,
        });
        let Some((list, end)) = parsed else {
            empty = false;
            rest = block;
            continue;
        };
        rest = &block[end..];
        empty = list.is_empty();
        if !empty && list.iter().all(|f| line_of(f).is_some() && named(f)) {
            found = Some(list);
        }
    }
    if empty {
        return Some(Vec::new());
    }
    found.map(|list| {
        list.into_iter()
            .map(|mut f| {
                f["line"] = line_of(&f).into();
                f
            })
            .collect()
    })
}

/// True for a finding of a list that names its file.
fn named(finding: &Value) -> bool {
    finding["file"].is_string() || finding["path"].is_string()
}

/// A finding's line: a number above 0, or a string of digits that is one.
fn line_of(finding: &Value) -> Option<u64> {
    match &finding["line"] {
        Value::Number(n) => n.as_u64(),
        Value::String(s) if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) => {
            s.parse().ok()
        }
        _ => None,
    }
    .filter(|line| *line > 0)
}

/// The places the reply's text names, in order: of each finding, the place
/// it names first. What a finding says after that (another file that calls
/// the same code, a failure scenario on a line of its own) is no finding.
///
/// Where each finding starts is read from how the reply is laid out: at a
/// heading, at a line that opens with a bold number (`**1.`), at an item of
/// the list (the least indented: what is under one is its own), or at a row
/// of a table, the first of these that gives more than one place, or else
/// the first that gives one. A finding is the line it starts at and the
/// lines under it, up to the next start. What comes before the first is
/// none, and nor is what is in a fenced block of code. Where none gives a
/// place, every place the reply names.
fn named_in(reply: &str) -> Vec<FindingAt> {
    let mut fenced = false;
    let lines: Vec<(&str, bool)> = reply
        .lines()
        .map(|line| {
            let fence = line.trim_start().starts_with("```");
            fenced ^= fence;
            (line, fenced || fence)
        })
        .collect();
    let indent = |line: &str| line.len() - line.trim_start().len();
    let least = lines
        .iter()
        .filter(|(line, code)| !code && is_an_item(line))
        .map(|(line, _)| indent(line))
        .min();
    let starts: [&dyn Fn(&str) -> bool; 4] = [
        &is_a_heading,
        &is_bold_numbered,
        &|line| is_an_item(line) && Some(indent(line)) == least,
        &|line| line.trim_start().starts_with('|'),
    ];
    let mut first = None;
    for starts in starts {
        let mut found: Vec<Option<FindingAt>> = Vec::new();
        for (line, code) in &lines {
            if !code && starts(line) {
                found.push(None);
            }
            if let Some(at @ None) = found.last_mut() {
                *at = places_in(line).into_iter().next();
            }
        }
        let found: Vec<FindingAt> = found.into_iter().flatten().collect();
        if found.len() > 1 {
            return found;
        }
        if first.is_none() && !found.is_empty() {
            first = Some(found);
        }
    }
    first.unwrap_or_else(|| places_in(reply))
}

/// True for a Markdown heading: one to six `#` and a space, after any indent.
fn is_a_heading(line: &str) -> bool {
    let line = line.trim_start();
    let hashes = line.len() - line.trim_start_matches('#').len();
    (1..=6).contains(&hashes) && line[hashes..].starts_with(' ')
}

/// True for a line that opens with a bold number: `**1.` or `**1)`.
fn is_bold_numbered(line: &str) -> bool {
    let Some(rest) = line.trim_start().strip_prefix("**") else {
        return false;
    };
    let after_number = rest.trim_start_matches(|c: char| c.is_ascii_digit());
    after_number.len() < rest.len() && after_number.starts_with(['.', ')'])
}

/// True for a line that is an item of a list: `1.`, `1)`, `-`, `*` or `+`
/// and a space, after any indent.
fn is_an_item(line: &str) -> bool {
    let line = line.trim_start();
    let after_number = line.trim_start_matches(|c: char| c.is_ascii_digit());
    let marker = if after_number.len() < line.len() {
        after_number.strip_prefix(['.', ')'])
    } else {
        line.strip_prefix(['-', '*', '+'])
    };
    marker.is_some_and(|rest| rest.starts_with(' '))
}

/// Each `path:line` in `reply`, in order.
fn places_in(reply: &str) -> Vec<FindingAt> {
    let bytes = reply.as_bytes();
    let mut found = Vec::new();
    for (colon, _) in reply.match_indices(':') {
        if !bytes.get(colon + 1).is_some_and(u8::is_ascii_digit) {
            continue;
        }
        // The path: back from the colon, as far as it goes.
        let start = reply[..colon]
            .char_indices()
            .rev()
            .take_while(|(_, c)| of_a_path(*c))
            .last()
            .map_or(colon, |(i, _)| i);
        let path = &reply[start..colon];
        // Part of a URL (`https://`, `host:3000/a.ts:12`) or of more than a
        // path (`a:b.rs:3`).
        // A Windows path (`C:\work\a.rs:12`) is none either.
        if reply[..start].ends_with([':', '\\']) || path.starts_with("//") {
            continue;
        }
        // The line: digits, then nothing that makes it more than one.
        let digits = reply[colon + 1..]
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(reply.len() - colon - 1);
        let after = reply[colon + 1 + digits..].chars().next();
        if after.is_some_and(|c| c.is_alphanumeric() || c == '_') || digits > 7 {
            continue;
        }
        let Some(line) = reply[colon + 1..colon + 1 + digits]
            .parse::<u64>()
            .ok()
            .filter(|l| *l > 0)
        else {
            continue;
        };
        let path = path.trim_start_matches("./");
        if is_a_file(path) {
            found.push(FindingAt {
                path: path.to_string(),
                line,
            });
        }
    }
    found
}

/// True for what reads as a file's path: a name that ends in a kind (one of
/// `KINDS` where the path has no `/`), or one of `NAMES`.
fn is_a_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or_default();
    if NAMES.contains(&name) {
        return true;
    }
    let Some((stem, kind)) = name.rsplit_once('.') else {
        return false;
    };
    let kind_ok = !kind.is_empty()
        && kind.chars().all(|c| c.is_ascii_alphanumeric())
        && kind.starts_with(|c: char| c.is_ascii_alphabetic());
    let stem_ok = stem.chars().any(|c| c.is_ascii_alphanumeric());
    kind_ok
        && stem_ok
        && (path.contains('/') || KINDS.contains(&kind.to_ascii_lowercase().as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(path: &str, line: u64) -> FindingAt {
        FindingAt {
            path: path.into(),
            line,
        }
    }

    #[test]
    fn a_replys_list_of_findings_says_where_they_are() {
        // As `/code-review` ends: what it found, then the list as JSON.
        let reply = "I reviewed PR #768 and found 2 issues. The worst is in `src/b.ts:90`.\n\n\
            ```json\n[\n  {\n    \"file\": \"src/a.ts\",\n    \"line\": 2552,\n    \
            \"summary\": \"Calls `x()` (see src/c.ts:4)\",\n    \"failure_scenario\": \"...\"\n  },\n  \
            {\n    \"file\": \"src/b.ts\",\n    \"line\": \"90\",\n    \"summary\": \"y\"\n  }\n]\n```\n";
        // The list wins over what the text names, and nothing of it is kept but these.
        assert_eq!(
            locations_in(reply),
            Some(vec![at("src/a.ts", 2552), at("src/b.ts", 90)])
        );
        // As the whole reply. A list's file is the repository's, at its top
        // when it has no `/`: said so, as a name alone in words is not.
        assert_eq!(
            locations_in(
                "```json\n[{\"path\":\"a/b.rs\",\"line\":3},{\"file\":\"README.md\",\"line\":4}]\n```"
            ),
            Some(vec![at("a/b.rs", 3), at("./README.md", 4)])
        );
        // A finding may quote a fence: the list ends at the one that closes it.
        assert_eq!(
            locations_in(
                "Two.\n```json\n[{\"file\":\"a/b.rs\",\"line\":3,\"summary\":\"```rs x``` c/d.rs:9\"},\
                 {\"file\":\"a/c.rs\",\"line\":4}]\n```\nDone, see e/f.rs:1."
            ),
            Some(vec![at("a/b.rs", 3), at("a/c.rs", 4)])
        );
        // A list that is not of findings is no list of them: the text is read.
        assert_eq!(
            locations_in("See `src/a.rs:5`.\n```json\n{\"ok\": true}\n```\n```json\n[1, 2]\n```"),
            Some(vec![at("src/a.rs", 5)])
        );
        // Nor is one where a finding has no line.
        assert_eq!(
            locations_in(
                "See `src/a.rs:5`.\n```json\n[{\"file\":\"b.rs\",\"line\":3},{\"file\":\"c.rs\"}]\n```"
            ),
            Some(vec![at("src/a.rs", 5)])
        );
    }

    #[test]
    fn a_replys_last_list_of_findings_is_its_list() {
        // An earlier list is a fixture the review quotes.
        let quoted = "I found 1 issue. The fixture\n```json\n\
            [{\"file\":\"x.rs\",\"line\":1},{\"file\":\"y.rs\",\"line\":2}]\n```\n\
            is read wrong.\n```json\n[{\"file\":\"src/a.rs\",\"line\":5}]\n```";
        assert_eq!(findings_in(quoted), Some(1));
        assert_eq!(locations_in(quoted), Some(vec![at("src/a.rs", 5)]));
        // A list of routes, with a `path` and no line, is no list of findings.
        let routes = "I found 3 issues in the routes below.\n```json\n\
            [{\"path\":\"/api/users\",\"method\":\"GET\"},{\"path\":\"/api/x\",\"method\":\"POST\"}]\n```";
        assert_eq!(findings_in(routes), Some(3));
        assert_eq!(locations_in(routes), None);
        // An empty list is none found where it is the last.
        assert_eq!(
            findings_in("I found 2 issues.\n```json\n[]\n```\nSee ```json\n[{\"n\": 1}]\n```"),
            Some(2)
        );
        assert_eq!(
            findings_in("I found 2 issues.\n```json\n[{\"file\":\"a.rs\",\"line\":1}]\n```\n```json\n[]\n```"),
            Some(0)
        );
    }

    #[test]
    fn a_reply_in_words_says_where_by_file_and_line() {
        let table = "I found 3 issues in PR #41.\n\n\
            | # | Where | Finding | Severity |\n|---|---|---|---|\n\
            | 1 | `apps/server/src/pulls.ts:120` | The count is off | High |\n\
            | 2 | apps/web/src/Review.tsx:88-104 | Stale state | Medium |\n\
            | 3 | `crates/sessionly/src/upload.rs:353–360` | Paths kept | Low |\n";
        assert_eq!(
            locations_in(table),
            Some(vec![
                at("apps/server/src/pulls.ts", 120),
                at("apps/web/src/Review.tsx", 88),
                at("crates/sessionly/src/upload.rs", 353),
            ])
        );
        let bullets = "Findings, most severe first:\n\n\
            1. **`src/run.ts:42`** — the lock is never released.\n\
            - src/lib/a.rs:7:15: an unwrap on user input\n\
            - In `./scripts/build.sh:3`, and again at src/run.ts:50.\n\
            - (Cargo.toml:12) is off.\n\
            - The README.md:9 example is wrong.\n\
            * `/home/ann/repo/src/x.py:31`\n\
            - Dockerfile:4 pins no version.\n";
        assert_eq!(
            locations_in(bullets),
            Some(vec![
                at("src/run.ts", 42),
                at("src/lib/a.rs", 7),
                at("scripts/build.sh", 3),
                at("Cargo.toml", 12),
                at("README.md", 9),
                at("/home/ann/repo/src/x.py", 31),
                at("Dockerfile", 4),
            ])
        );
        // As Claude Code prints `/code-review`'s findings: each opens with its
        // place, and what it says after may name others, which are not findings.
        let printed = "12 findings, most severe first:\n\n\
            1. `apps/cli/doctor.ts:206`: The check passes (see budget.ts:73).\n\n   \
            Failure scenario: it calls mcp.ts:227 again.\n\n\
            2. `apps/api/common.ts:174`: Runs twice, as in `apps/api/budget.ts:73`.\n\
            3. Off by one: `src/c.rs:9`, like src/d.rs:4\n\
            - **src/e.rs:1-3** and src/f.rs:8\n";
        assert_eq!(
            locations_in(printed),
            Some(vec![
                at("apps/cli/doctor.ts", 206),
                at("apps/api/common.ts", 174),
                at("src/c.rs", 9),
                at("src/e.rs", 1),
            ])
        );
        // Findings under headings: what a list under one names is part of it.
        let headed = "## Findings\n\n### 1. Title\n**Location:** `src/run.ts:42`\n\
            - Called from `src/main.ts:10`\n### 2. Title\n**Location:** `src/lib.rs:7`";
        assert_eq!(
            locations_in(headed),
            Some(vec![at("src/run.ts", 42), at("src/lib.rs", 7)])
        );
        // One heading over a list is a section of it: the list's items are the findings.
        assert_eq!(
            locations_in("## Findings\n\n1. `src/a.ts:1` x\n2. `src/b.ts:2` y"),
            Some(vec![at("src/a.ts", 1), at("src/b.ts", 2)])
        );
        // A heading in a block of code is none.
        assert_eq!(
            locations_in("1. `src/a.ts:1` x\n```sh\n# run src/c.ts:3\n```\n2. `src/b.ts:2` y"),
            Some(vec![at("src/a.ts", 1), at("src/b.ts", 2)])
        );
        // Findings that open with a bold number: a list after them is no finding.
        let bold = "**1. `src/a.ts:12`** bug\n**2. `src/b.ts:20`** bug\nTests:\n\
            - `tests/a.test.ts:40` covers it";
        assert_eq!(
            locations_in(bold),
            Some(vec![at("src/a.ts", 12), at("src/b.ts", 20)])
        );
        // What is under an item is its own.
        let nested = "1. `src/a.ts:206`: bug\n   - also reached from `src/b.ts:73`\n   \
            - and `src/c.ts:9`\n2. `src/d.ts:5` bug";
        assert_eq!(
            locations_in(nested),
            Some(vec![at("src/a.ts", 206), at("src/d.ts", 5)])
        );
        // In words alone, with no list: every place it names.
        assert_eq!(
            locations_in("The bug is in src/a.rs:3, called from src/b.rs:9.\nAlso lib/c.py:2."),
            Some(vec![
                at("src/a.rs", 3),
                at("src/b.rs", 9),
                at("lib/c.py", 2)
            ])
        );
        // The same place named twice is there twice: one run keeps it once.
        assert_eq!(
            locations_in("`a/b.go:3` and again a/b.go:3"),
            Some(vec![at("a/b.go", 3), at("a/b.go", 3)])
        );
    }

    #[test]
    fn what_only_looks_like_a_file_and_line_is_not_one() {
        for none in [
            // URLs, with a port or a path that ends like a file
            "See https://example.com:443/docs and http://localhost:3000/src/a.ts:12.",
            "Fetched //cdn.example.com:8080/x.js:5 here",
            // times, versions, hosts and ports
            "Ran at 10:30 and 12:00:00; node 18.3:4 is fine.",
            "Connects to db.example.com:5432 and redis:6379, also 127.0.0.1:8080.",
            "Upgrade to v1.2.3:4 later.",
            // no line, or line 0, or a number that is no line
            "In src/a.ts:0 and src/a.ts: nothing; src/a.ts:12345678901.",
            // a path with no slash and no known kind of file
            "In foo.bar:12 and notes:3.",
            // stuck to more text
            "Read a.rs:12abc and x_a.rs:3_4",
            // Windows
            "C:\\work\\a.rs:12",
            "I found no issues.",
            "",
        ] {
            assert_eq!(locations_in(none), None, "{none}");
        }
    }

    #[test]
    fn a_reply_says_how_many_findings_in_a_few_known_ways() {
        assert_eq!(
            findings_in("```json\n[{\"file\":\"a.rs\"},{\"file\":\"b.rs\"}]\n```"),
            Some(2)
        );
        assert_eq!(findings_in("```json\n[]\n```"), Some(0));
        assert_eq!(findings_in("```json\n{\"ok\":true}\n```"), None);
        assert_eq!(findings_in("I found 3 issues in PR #50."), Some(3));
        assert_eq!(findings_in("I found no problems in the diff."), Some(0));
        assert_eq!(
            findings_in("15 findings, most severe first:\n\n1. ..."),
            Some(15)
        );
        assert_eq!(findings_in("No findings."), Some(0));
        // A list of findings after the words: the list is what was found,
        // whatever the words say.
        let listed = "I found no bugs in the fixes. What is left is below.\n\n```json\n\
            [{\"file\": \"src/a.c\", \"line\": 3, \"summary\": \"x\"}, {\"file\": \"src/b.c\", \"line\": 9}]\n```";
        assert_eq!(findings_in(listed), Some(2));
        // A list of something else says nothing.
        assert_eq!(
            findings_in("I found 3 issues.\n```json\n[{\"n\": 1}]\n```"),
            Some(3)
        );
        // further into the first lines, said as found, kept or had
        for (reply, n) in [
            ("I reviewed PR #50 at high effort and found 4 issues.", 4),
            (
                "I reviewed PR 12 (`feat/x`, 9 files). There are 7 findings.",
                7,
            ),
            (
                "Review of PR #3 is done. Ten findings, most severe first.",
                10,
            ),
            ("I reviewed 14 files and found 3 confirmed problems.", 3),
            ("PR #77 has no issues.", 0),
            ("Of 20 candidates I verified each and kept 5 findings.", 5),
            (
                "I found 9 issues and, after checking each, kept 6 findings.",
                6,
            ),
        ] {
            assert_eq!(findings_in(reply), Some(n), "{reply}");
        }
        // None, and the sentence is over: what a later one says of other
        // things narrows nothing.
        for none in [
            "No issues found. The other files are fine.",
            "No issues. The other files are fine, though.",
            "**No issues found.** The other files are fine too.",
            "No issues found (e.g. in the parser). The rest is fine, but slow.",
            "I reviewed PR #9 and found no bugs.",
            "No issues",
        ] {
            assert_eq!(findings_in(none), Some(0), "{none}");
        }
        for other in [
            "I reviewed PR #50 at high effort and 3 things stand out.",
            "I found the 2 callers.",
            "2026 was a long year",
            // another review's findings
            "The two earlier findings are fixed.",
            "Both of the 3 issues from the last round are gone.",
            // two numbers, and nothing says which
            "I found 3 issues in the server. The CLI has 2 problems.",
            // a pull request's number is no count
            "This closes #12 issues aside.",
            // none of one kind is not none at all
            "PR #77 has no blocking bugs.",
            "I reviewed PR 740 and found no bugs that would block it. There are four smaller ones.",
            "I found no bugs, but the diff has several minor issues.",
            "There are no issues of substance.",
            "I found no blocking bugs, but the diff has several minor issues.",
            // narrowed further on in the sentence
            "No bugs found, but 3 style issues.",
            "No issues found other than two style nits.",
            "I found no problems in the diff, except for a typo in the README.",
            "There are no bugs here, though the tests are thin.",
            "No issues found (apart from the naming)!",
            "No issues found though.",
            "No bugs found, only 3 style nits.",
            "No bugs found; just two nits.",
            "No issues found besides a typo.",
            "No issues found, save for a typo.",
            "No bugs found, with the exception of a typo.",
            "No bugs found so far, still 3 files to go.",
            "No issues found yet; still reviewing.",
            // with no space before the word
            "No bugs found,but 3 nits.",
            // a full stop that ends no sentence
            "No bugs found, e.g. nothing crashed, but 3 style issues remain.",
            "No bugs found... but 3 nits",
            // narrowed by what the next sentence opens with
            "No issues. However, I found 2 nits.",
            "No bugs. But the tests are thin.",
            "I found no issues. Though the naming is off, that is a nit.",
            "There are no findings. Other than that, CI is red.",
            "No bugs.\n\nHowever, several style problems remain.",
            "\"No bugs found.\" But 3 issues",
            "",
        ] {
            assert_eq!(findings_in(other), None, "{other}");
        }
    }
}
