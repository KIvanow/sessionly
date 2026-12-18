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
    // Each word, and whether it opens its line.
    let (mut raw, mut opens_line): (Vec<&str>, Vec<bool>) = (Vec::new(), Vec::new());
    for line in head.lines() {
        for (k, word) in line.split_whitespace().enumerate() {
            raw.push(word);
            opens_line.push(k == 0);
        }
    }
    let clean = |word: &str| {
        word.trim_matches(|c: char| !c.is_alphanumeric())
            .to_ascii_lowercase()
    };
    let number = |at: usize| -> Option<u64> {
        let word = raw[at];
        // A pull request's number, or an item's (`1.`, `**2)` opening a
        // line); "(1)" is a number.
        if word.starts_with('#') || (opens_line[at] && marks_an_item(word)) {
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
        let at = match number(i - 1) {
            Some(_) => i - 1,
            None if i >= 2 && !NOT_A_KIND.contains(&clean(raw[i - 1]).as_str()) => i - 2,
            None => continue,
        };
        let Some(count) = number(at) else {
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

/// True for a word that is the number of an item of a list: `1.`, `2)`,
/// `**3.`.
fn marks_an_item(word: &str) -> bool {
    let word = word
        .trim_start_matches(['*', '_'])
        .trim_end_matches(['*', '_']);
    let after_number = word.trim_start_matches(|c: char| c.is_ascii_digit());
    after_number.len() < word.len() && matches!(after_number, "." | ")")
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
/// place named twice is here twice (see `reviews::measure`). Where the reply
/// says how many findings it has (`findings_in`), only that many findings
/// are kept, the first, so a place after them (one checked and found fine)
/// is none even where one of them names no place.
///
/// None where the reply names no place, and where it is not clear which
/// places are its findings' (see `named_in`).
pub fn locations_in(reply: &str) -> Option<Vec<FindingAt>> {
    let found: Vec<FindingAt> = match listed_in(reply) {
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
        None => {
            let mut found = named_in(reply)?;
            if let Some(n) = findings_in(reply) {
                found.truncate(usize::try_from(n).unwrap_or(usize::MAX));
            }
            found.into_iter().flatten().collect()
        }
    };
    (!found.is_empty()).then_some(found)
}

/// The JSON list of findings in the reply, if it has one: the last fenced
/// `json` block that is a list of them, each with a `file` or a `path` and a
/// `line` (an earlier one may be an example or a fixture the review quotes).
/// An empty list is none of them: a reply may quote one (a response body)
/// between its findings. A reply that is an empty list and nothing else has
/// none found (see `findings_in`). A line written as a string of digits is
/// read as the number.
fn listed_in(reply: &str) -> Option<Vec<Value>> {
    let mut rest = reply;
    let mut found = None;
    while let Some(start) = rest.find("```json") {
        let block = &rest[start + "```json".len()..];
        // It ends at a fence that closes a list: a finding may quote one.
        let mut ends = block.match_indices("```").map(|(end, _)| end);
        let parsed = ends.find_map(|end| match serde_json::from_str(block[..end].trim()) {
            Ok(Value::Array(list)) => Some((list, end)),
            _ => None,
        });
        let Some((list, end)) = parsed else {
            rest = block;
            continue;
        };
        rest = &block[end..];
        if !list.is_empty() && list.iter().all(|f| line_of(f).is_some() && named(f)) {
            found = Some(list);
        }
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

/// Words of a section's title that say what is under it is findings
/// ("Issues", "Must fix", "Blocking"), unless it says there are none ("No
/// issues").
const FINDING_TITLES: &[&str] = &[
    "finding",
    "findings",
    "issue",
    "issues",
    "bug",
    "bugs",
    "problem",
    "problems",
    "concern",
    "concerns",
    "vulnerability",
    "vulnerabilities",
    "vuln",
    "vulns",
    "defect",
    "defects",
    "blocker",
    "blockers",
    "blocking",
    "must fix",
    "should fix",
    "nit",
    "nits",
];

/// Words of a section's title that say what is under it is not findings:
/// what the review checked and found fine, what it read, what it advises.
const OTHER_TITLES: &[&str] = &[
    "summary",
    "overview",
    "overall",
    "overall assessment",
    "strength",
    "strengths",
    "positive",
    "positives",
    "positive observations",
    "positive aspects",
    "observations",
    "what's good",
    "looks good",
    "verified",
    "verified fixes",
    "verified correct",
    "checked",
    "fine",
    "tests",
    "tests added",
    "test plan",
    "testing",
    "testing performed",
    "files reviewed",
    "reviewed",
    "scope",
    "recommendation",
    "recommendations",
    "suggested fix",
    "suggested fixes",
    "suggestion",
    "suggestions",
    "next steps",
    "notes",
    "context",
    "background",
    "approach",
    "how i reviewed",
    "what i checked",
    "coverage",
    "conclusion",
    "verdict",
];

/// Words that say a title's findings are none ("No issues", "Bugs: none").
const NONE_TITLES: &[&str] = &["no", "none", "without"];

/// Words the title of one finding opens with, before its number, its letter
/// or a `:` ("Issue 2", "Finding A:", "Bug:").
const ONE_FINDING: &[&str] = &[
    "finding",
    "issue",
    "bug",
    "problem",
    "vuln",
    "vulnerability",
    "concern",
];

/// How deep a title that is a line of its own ("Verified:") is, and a
/// finding that opens with a bold title: under any heading.
const LEAD_DEPTH: usize = 7;

/// What a section of a reply holds, as its title says.
#[derive(Clone, Copy, PartialEq)]
enum Holds {
    /// Findings: "Issues", "Must fix".
    Findings,
    /// No findings: "Summary", "Verified", "Tests", "No issues found".
    Other,
    /// Not said ("Code review", "Details"): what the section it is in holds.
    Unsaid,
}

/// The places the reply's text names, one for each finding: of each, the
/// place it names first, or none where it names none. What a finding says
/// after that (another file that calls the same code, a failure scenario on
/// a line of its own) is no finding. None where it is not clear where the
/// findings are: a wrong place is worse than none.
///
/// Only some of the reply is read. A heading that is not one finding's own,
/// and a short line of its own that ends in a `:` or is bold all through
/// ("Verified:", "**Strengths**"), is the title of a section. Where a title
/// says its section is findings (`FINDING_TITLES`), only such sections are
/// read. Otherwise every section is read but those whose title says they
/// are not (`OTHER_TITLES`, or findings that are none: "No issues found",
/// "Bugs: none"). A section with neither in its title is the one it is in,
/// and what comes before any title is none of them. Nothing in a fenced
/// block of code is read.
///
/// A finding starts where the reply lays one out, in one of these ways: a
/// heading or a line that opens with a bold title that is one finding's own
/// (`### 1.`, `## Issue 2:`, `**1.`, `**Finding A:`, or a heading that names
/// a place), an item of a numbered list, an item of a list of bullets, or a
/// row of a table (of a list, the least indented items not in a finding
/// already: what is under one is its own). A finding is the line it starts
/// at and the lines under it, up to the next start, a heading as high, or a
/// section not read. A section's title is never a finding's start.
///
/// Where one of these ways gives places, it is what the findings are. Where
/// more than one does and they differ, or a section whose title says
/// nothing ("### SQL injection") names a place outside the findings (so it
/// may be one), it is not clear, and so none. Where findings are laid out but
/// none names a place, none either. Only a reply with no heading, list or
/// table at all has every place the sections read name, each as a finding of
/// its own.
fn named_in(reply: &str) -> Option<Vec<Option<FindingAt>>> {
    let mut fenced = false;
    let lines: Vec<(&str, bool)> = reply
        .lines()
        .map(|line| {
            let fence = line.trim_start().starts_with("```");
            fenced ^= fence;
            (line, fenced || fence)
        })
        .collect();
    let n = lines.len();
    // What the section each line is in holds: the titles over it, as deep
    // as each is. And the titles that say nothing of what is under them.
    let mut over: Vec<(usize, Holds)> = Vec::new();
    let mut holds = Vec::with_capacity(n);
    let mut unsaid = vec![false; n];
    for (i, (line, code)) in lines.iter().enumerate() {
        if !code {
            if let Some((depth, title)) = title_of(line) {
                over.retain(|(d, _)| *d < depth);
                let own = match holds_of(title) {
                    Holds::Unsaid => {
                        unsaid[i] = true;
                        over.last().map_or(Holds::Unsaid, |(_, h)| *h)
                    }
                    own => own,
                };
                over.push((depth, own));
            } else if let Some(depth) = one_finding_at(line) {
                // A finding's own title ends a section of no findings it
                // follows ("## Summary" and then "### 1. …").
                over.retain(|(d, h)| *d < depth && *h != Holds::Other);
            }
        }
        holds.push(over.last().map_or(Holds::Unsaid, |(_, h)| *h));
    }
    let any = holds.contains(&Holds::Findings);
    let read: Vec<bool> = holds
        .iter()
        .map(|h| match h {
            Holds::Findings => true,
            Holds::Other => false,
            Holds::Unsaid => !any,
        })
        .collect();
    // A line read that is no code, as `is` says.
    let text = |i: usize, is: &dyn Fn(&str) -> bool| read[i] && !lines[i].1 && is(lines[i].0);
    let indent = |i: usize| lines[i].0.len() - lines[i].0.trim_start().len();
    let blank = |i: usize| lines[i].0.trim().is_empty();
    let is_rule = |i: usize| lines.get(i).is_some_and(|(line, _)| is_a_rule(line));
    // Where each way's findings are, in turn: a line in one already is no
    // start of a later way's.
    let mut taken = vec![false; n];
    let mut ways: Vec<Vec<std::ops::Range<usize>>> = Vec::new();
    // A finding's own title: up to the next, a heading as high, or a
    // section not read.
    let titled: Vec<_> = (0..n)
        .filter_map(|i| {
            let depth = text(i, &|line| one_finding_at(line).is_some())
                .then(|| one_finding_at(lines[i].0))??;
            let end = (i + 1..n)
                .find(|&j| {
                    !read[j]
                        || (!lines[j].1
                            && (one_finding_at(lines[j].0).is_some()
                                || heading_of(lines[j].0).is_some_and(|(d, _)| d <= depth)))
                })
                .unwrap_or(n);
            Some(i..end)
        })
        .collect();
    ways.push(titled);
    // An item of a list: up to the next as little indented, a title, or a
    // paragraph as little indented after an empty line.
    for numbered in [true, false] {
        for found in ways.last().into_iter().flatten() {
            taken[found.clone()].fill(true);
        }
        let at: Vec<usize> = (0..n)
            .filter(|&i| !taken[i] && text(i, &|line| item_of(line) == Some(numbered)))
            .collect();
        let least = at.iter().map(|&i| indent(i)).min();
        let items = at
            .into_iter()
            .filter(|&i| Some(indent(i)) == least)
            .map(|i| {
                let end = (i + 1..n)
                    .find(|&j| {
                        let (line, code) = lines[j];
                        !read[j]
                            || (!code
                                && !blank(j)
                                && (is_a_heading(line)
                                    || title_of(line).is_some()
                                    || one_finding_at(line).is_some()
                                    || (indent(j) <= indent(i)
                                        && (item_of(line).is_some() || blank(j - 1)))))
                    })
                    .unwrap_or(n);
                i..end
            })
            .collect();
        ways.push(items);
    }
    for found in ways.last().into_iter().flatten() {
        taken[found.clone()].fill(true);
    }
    // A row of a table, not its header or the rule under that.
    let rows = (0..n)
        .filter(|&i| {
            !taken[i]
                && text(i, &|line| line.trim_start().starts_with('|'))
                && !is_rule(i)
                && !is_rule(i + 1)
        })
        .map(|i| i..i + 1)
        .collect();
    ways.push(rows);
    let placed = |found: &[std::ops::Range<usize>]| -> Vec<Option<FindingAt>> {
        found
            .iter()
            .map(|lines_of| {
                lines_of
                    .clone()
                    .filter(|&i| text(i, &|_| true))
                    .find_map(|i| places_in(lines[i].0).into_iter().next())
            })
            .collect()
    };
    let flat = |found: &[Option<FindingAt>]| found.iter().flatten().cloned().collect::<Vec<_>>();
    let mut given = ways
        .iter()
        .map(|found| (found, placed(found)))
        .filter(|(_, at)| at.iter().any(Option::is_some));
    let Some((chosen, found)) = given.next() else {
        let laid_out = ways.iter().any(|found| !found.is_empty())
            || lines.iter().any(|(line, code)| {
                !code
                    && (is_a_heading(line)
                        || item_of(line).is_some()
                        || line.trim_start().starts_with('|'))
            });
        if laid_out {
            return None;
        }
        let places = (0..n)
            .filter(|&i| text(i, &|_| true))
            .flat_map(|i| places_in(lines[i].0))
            .map(Some)
            .collect();
        return Some(places);
    };
    if given.any(|(_, other)| flat(&other) != flat(&found)) {
        return None;
    }
    // A title that says nothing of what is under it may be a finding's: so
    // it is where a place under it is in no finding, nor in the line that
    // leads into a list of them ("Most of src/a.rs:10 is fine, but:").
    let in_one = |i: usize| chosen.iter().any(|found| found.contains(&i));
    let leads_in = |i: usize| {
        lines[i]
            .0
            .trim()
            .trim_end_matches(['*', '_'])
            .ends_with(':')
            && (i + 1..n)
                .find(|&j| !blank(j))
                .is_some_and(|j| chosen.iter().any(|found| found.start == j))
    };
    let ends_a_title = |j: usize| {
        let line = lines[j].0;
        !lines[j].1
            && (is_a_heading(line) || title_of(line).is_some() || one_finding_at(line).is_some())
    };
    for title in (0..n).filter(|&i| unsaid[i] && read[i]) {
        let end = (title + 1..n).find(|&j| ends_a_title(j)).unwrap_or(n);
        if (title + 1..end)
            .any(|i| text(i, &|line| !places_in(line).is_empty()) && !in_one(i) && !leads_in(i))
        {
            return None;
        }
    }
    Some(found)
}

/// The title of a section the line is, and how deep: a heading that is not
/// one finding's own, as deep as its `#`s, or a short line of its own, not
/// indented, that ends in a `:` or is bold all through ("Verified:",
/// "**Strengths**"), under any heading.
fn title_of(line: &str) -> Option<(usize, &str)> {
    if let Some(heading) = heading_of(line) {
        return one_finding_at(line).is_none().then_some(heading);
    }
    let text = line.trim_end();
    let bare = text.trim_matches(['*', '_']).trim();
    let bold = text.len() > 4 && text.starts_with("**") && text.ends_with("**");
    let short = (1..=8).contains(&bare.split_whitespace().count());
    let lead = line == line.trim_start()
        && short
        && (bold || bare.ends_with(':'))
        && item_of(line).is_none()
        && !line.starts_with('|')
        && !opens_bold(line)
        && places_in(line).is_empty();
    lead.then_some((LEAD_DEPTH, bare))
}

/// A title in lower case, its words, and what it is with no markup, number
/// or `:` around it.
fn words_of(title: &str) -> (Vec<String>, String) {
    let title = title.to_lowercase().replace('’', "'");
    let words = title
        .split(|c: char| !c.is_alphanumeric() && c != '\'')
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect();
    let bare = title
        .trim_matches(|c: char| matches!(c, '*' | '_' | '`' | ':') || c.is_whitespace())
        .trim_start_matches(|c: char| c.is_ascii_digit())
        .trim_start_matches(['.', ')'])
        .trim_matches(|c: char| matches!(c, '*' | '_' | '`') || c.is_whitespace())
        .to_string();
    (words, bare)
}

/// True where the bare title is `word` or opens with it and then a `:`, a
/// dash, a bracket, "and", "of", "for" or "to" ("Summary of changes",
/// "Notes for the author").
fn opens_with(bare: &str, word: &str) -> bool {
    bare == word
        || bare.strip_prefix(word).is_some_and(|rest| {
            [
                ":", " -", " —", " –", " (", ",", " /", " &", " and ", " of ", " for ", " to ",
            ]
            .iter()
            .any(|then| rest.starts_with(then))
        })
}

/// What a section's title says it holds. It says findings where it has one
/// of `FINDING_TITLES` anywhere, and none of `NONE_TITLES`; with one of
/// those too, it says there are none ("No issues found", "Bugs: none"),
/// which is other things. It says other things where one of `OTHER_TITLES`
/// is what it is about: all of it ("Tests"), its last words where it is
/// short ("Executive summary"), or its first before a `:`, a dash, a
/// bracket, "and", "of", "for" or "to" ("Summary of changes"). "Tests miss
/// the retry path" and "Context leak" are findings'.
fn holds_of(title: &str) -> Holds {
    let (words, bare) = words_of(title);
    let said = format!(" {} ", words.join(" "));
    let has = |of: &[&str]| of.iter().any(|w| said.contains(&format!(" {w} ")));
    let about =
        |w: &&str| opens_with(&bare, w) || (words.len() <= 3 && said.ends_with(&format!(" {w} ")));
    if has(FINDING_TITLES) {
        if has(NONE_TITLES) {
            Holds::Other
        } else {
            Holds::Findings
        }
    } else if OTHER_TITLES.iter().any(about) {
        Holds::Other
    } else {
        Holds::Unsaid
    }
}

/// True for a title numbered as a finding is that is a section's: after its
/// number, one of `FINDING_TITLES` or `OTHER_TITLES` is all of it or what it
/// opens with ("2. Findings", "1. Overview", "3. Recommendations"), or it
/// says the findings are none. "1. Missing tests" is a finding's.
fn names_a_section(title: &str) -> bool {
    let (_, bare) = words_of(title);
    FINDING_TITLES
        .iter()
        .chain(OTHER_TITLES)
        .any(|w| opens_with(&bare, w))
        || (holds_of(title) == Holds::Other
            && FINDING_TITLES
                .iter()
                .any(|w| format!(" {bare} ").contains(&format!(" {w} "))))
}

/// How deep the line is where it is the title of one finding: a heading, as
/// deep as its `#`s, that is one (see `titles_one`) or names a place and
/// says nothing of what is under it; or a line that opens with a bold one,
/// under any heading.
fn one_finding_at(line: &str) -> Option<usize> {
    if let Some((depth, title)) = heading_of(line) {
        let own = title.strip_prefix("**").unwrap_or(title);
        let placed = !places_in(title).is_empty() && holds_of(title) == Holds::Unsaid;
        return (titles_one(own) || placed).then_some(depth);
    }
    opens_bold(line).then_some(LEAD_DEPTH)
}

/// A Markdown heading's depth (its `#`s) and title: one to six `#` and a
/// space, after any indent.
fn heading_of(line: &str) -> Option<(usize, &str)> {
    let line = line.trim_start();
    let hashes = line.len() - line.trim_start_matches('#').len();
    ((1..=6).contains(&hashes) && line[hashes..].starts_with(' '))
        .then(|| (hashes, line[hashes..].trim()))
}

/// True for a Markdown heading.
fn is_a_heading(line: &str) -> bool {
    heading_of(line).is_some()
}

/// True for a line that opens with the bold title of one finding: `**1.`,
/// `**1)`, `**Finding 2:`, `**Issue A**`.
fn opens_bold(line: &str) -> bool {
    line.trim_start().strip_prefix("**").is_some_and(titles_one)
}

/// True for text that opens as the title of one finding does: a number and
/// a `.` or `)` ("1. Title", not "2. Findings", see `names_a_section`), or
/// one of `ONE_FINDING` and then its number or letter ("Issue 2", "Finding
/// #3", "Bug A") or a `:` ("Bug:").
fn titles_one(text: &str) -> bool {
    let after_number = text.trim_start_matches(|c: char| c.is_ascii_digit());
    if after_number.len() < text.len() {
        return after_number.starts_with(['.', ')']) && !names_a_section(text);
    }
    let text = text.to_ascii_lowercase();
    ONE_FINDING.iter().any(|word| {
        let Some(rest) = text.strip_prefix(word) else {
            return false;
        };
        if rest.starts_with(':') {
            return true;
        }
        let Some(rest) = rest.strip_prefix(' ') else {
            return false;
        };
        let rest = rest.strip_prefix('#').unwrap_or(rest);
        let mark = &rest[..rest
            .find(|c: char| !c.is_ascii_alphanumeric())
            .unwrap_or(rest.len())];
        !mark.is_empty() && (mark.len() == 1 || mark.bytes().all(|b| b.is_ascii_digit()))
    })
}

/// True for the rule under a table's header: `|---|:--:|`.
fn is_a_rule(line: &str) -> bool {
    let line = line.trim();
    line.starts_with('|')
        && line.contains('-')
        && line.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '))
}

/// Where the line is an item of a list, whether it is numbered: `1.` or
/// `1)` (true), or `-`, `*` or `+` (false), and a space, after any indent.
fn item_of(line: &str) -> Option<bool> {
    let line = line.trim_start();
    let after_number = line.trim_start_matches(|c: char| c.is_ascii_digit());
    let numbered = after_number.len() < line.len();
    let marker = if numbered {
        after_number.strip_prefix(['.', ')'])
    } else {
        line.strip_prefix(['-', '*', '+'])
    };
    marker
        .is_some_and(|rest| rest.starts_with(' '))
        .then_some(numbered)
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
        // An empty list in the text is no list of findings, last or not.
        assert_eq!(
            findings_in("I found 2 issues.\n```json\n[]\n```\nSee ```json\n[{\"n\": 1}]\n```"),
            Some(2)
        );
        assert_eq!(
            findings_in("I found 2 issues.\n```json\n[{\"file\":\"a.rs\",\"line\":1}]\n```\n```json\n[]\n```"),
            Some(1)
        );
    }

    #[test]
    fn an_empty_list_a_finding_quotes_counts_no_findings() {
        // A response body the first finding quotes, as the reply's last `json` block.
        let reply = "I found 2 issues.\n1. src/a.ts:3 the handler returns\n```json\n[]\n```\n\
            instead of a 404.\n2. src/b.ts:9 leaks";
        assert_eq!(findings_in(reply), Some(2));
        assert_eq!(
            locations_in(reply),
            Some(vec![at("src/a.ts", 3), at("src/b.ts", 9)])
        );
        // A reply that is the empty list and nothing else has none.
        assert_eq!(findings_in("```json\n[]\n```"), Some(0));
        assert_eq!(locations_in("```json\n[]\n```"), None);
    }

    #[test]
    fn section_headings_are_no_findings() {
        // Under a title that says findings, only those sections are read.
        let review = "## Code Review\n### Summary\nLooks fine overall.\n### Issues\n\
            1. `src/a.ts:12` bug\n2. `src/b.ts:30` bug\n### Strengths\n- `tests/a.test.ts:5` good";
        assert_eq!(
            locations_in(review),
            Some(vec![at("src/a.ts", 12), at("src/b.ts", 30)])
        );
        let verified = "I found 3 issues.\n## Findings\n1. `src/a.ts:12` x\n2. `src/b.ts:20` y\n\
            3. `src/c.ts:30` z\n## Verified\n- src/d.ts:1 fine";
        assert_eq!(
            locations_in(verified),
            Some(vec![
                at("src/a.ts", 12),
                at("src/b.ts", 20),
                at("src/c.ts", 30)
            ])
        );
        let advised = "## Summary\nThe worst is in src/a.ts:12.\n## Findings\n\
            1. `src/a.ts:12` x\n2. `src/b.ts:20` y\n3. `src/c.ts:9` z\n\
            ## Recommendation\nFix src/c.ts:9 first.";
        assert_eq!(
            locations_in(advised),
            Some(vec![
                at("src/a.ts", 12),
                at("src/b.ts", 20),
                at("src/c.ts", 9)
            ])
        );
        // A finding's own heading ends a summary before it.
        let titled = "## Summary\nNames src/x.ts:1.\n### 1. Title\nIn `src/a.ts:2`.\n\
            ### 2. Title\nIn `src/b.ts:3`.";
        assert_eq!(
            locations_in(titled),
            Some(vec![at("src/a.ts", 2), at("src/b.ts", 3)])
        );
        // So does one that opens with what it is, or names its place.
        let named = "## Overview\nsrc/x.ts:1\n## Issue 1: Leak\nsrc/a.ts:2\n\
            ## `src/b.ts:3` races\nmore";
        assert_eq!(
            locations_in(named),
            Some(vec![at("src/a.ts", 2), at("src/b.ts", 3)])
        );
        // A heading under the findings that says nothing is theirs.
        let graded = "## Issues\n### High\n1. `src/a.ts:1` x\n### Low\n2. `src/b.ts:2` y\n\
            ## Tests\n- `tests/a.test.ts:5`";
        assert_eq!(
            locations_in(graded),
            Some(vec![at("src/a.ts", 1), at("src/b.ts", 2)])
        );
        // A line of its own that ends in a `:` is a title too.
        for lead in [
            "Verified:",
            "Tests:",
            "Checked and fine:",
            "Files reviewed:",
            "**Strengths**",
        ] {
            let reply =
                format!("1. `src/a.ts:1` x\n2. `src/b.ts:2` y\n\n{lead}\n- `src/c.ts:3` ok");
            assert_eq!(
                locations_in(&reply),
                Some(vec![at("src/a.ts", 1), at("src/b.ts", 2)]),
                "{lead}"
            );
        }
        // With no list, only what the sections read name.
        assert_eq!(
            locations_in("The bug is in src/a.rs:3.\n\nVerified:\nsrc/b.rs:9 is fine."),
            Some(vec![at("src/a.rs", 3)])
        );
        assert_eq!(locations_in("## Summary\nAll good, see src/a.rs:3."), None);
    }

    #[test]
    fn a_finding_with_no_place_keeps_its_place_in_the_count() {
        // Two findings said, the first with no place: the third item is not one.
        let reply = "I found 2 issues.\n1. Missing tests\n2. `src/b.ts:2` leaks\n\
            3. `src/c.ts:3` handles null";
        assert_eq!(locations_in(reply), Some(vec![at("src/b.ts", 2)]));
        let verified = "I found 2 issues.\n1. Missing tests (no line)\n2. src/b.ts:2\n\n\
            Verified:\n- src/c.ts:3 handles null";
        assert_eq!(locations_in(verified), Some(vec![at("src/b.ts", 2)]));
        // In words alone, each place is a finding of its own.
        assert_eq!(
            locations_in("I found 1 issue: src/a.rs:3, called from src/b.rs:9."),
            Some(vec![at("src/a.rs", 3)])
        );
    }

    #[test]
    fn findings_written_as_paragraphs_are_not_a_later_list() {
        let paragraphs = "I found 2 issues.\n\n**Finding 1: Off by one** (src/a.ts:3)\n\
            The loop stops early.\n\n**Finding 2: Leak** (src/b.ts:9)\nThe handle stays open.\n\n";
        for after in [
            "Files reviewed:\n- src/a.ts:1\n- src/c.ts:1\n- src/d.ts:1",
            "Tests:\n- tests/a.test.ts:4\n- tests/b.test.ts:8",
            "## Scope\n| File | Lines |\n|---|---|\n| src/c.ts:1 | 10 |\n| src/d.ts:2 | 20 |",
            "Files reviewed:\n\n| File | Lines |\n|---|---|\n| src/c.ts:1 | 10 |\n| src/d.ts:2 | 20 |",
        ] {
            assert_eq!(
                locations_in(&format!("{paragraphs}{after}")),
                Some(vec![at("src/a.ts", 3), at("src/b.ts", 9)]),
                "{after}"
            );
        }
        // Lettered, with the place on a line of its own.
        let lettered = "**Issue A**\nIn `src/a.ts:3`.\n\n**Issue B**\nIn `src/b.ts:9`.\n\n\
            Tests:\n- `tests/a.test.ts:4`";
        assert_eq!(
            locations_in(lettered),
            Some(vec![at("src/a.ts", 3), at("src/b.ts", 9)])
        );
    }

    #[test]
    fn findings_under_headings_that_only_name_them_are_not_clear() {
        // A heading that says nothing of what is under it ("### SQL
        // injection") is no finding's start: under such headings, a list or a
        // table that gives other places than theirs is not clear, so none.
        for reply in [
            "### SQL injection\n**File:** src/db.ts:42\n### Missing await\n\
             **File:** src/api.ts:10\n- Also affects src/api.ts:30",
            "I found 2 issues.\n### SQL injection\n**File:** src/db.ts:42\n\
             - Reached from src/routes.ts:7\n### Missing await\n**File:** src/api.ts:10\n\
             - And from src/cli.ts:9",
            "### 🔴 Critical: SQL injection\nsrc/db.ts:42 builds the query from input.\n\
             - caller src/x.ts:1\n### 🟡 Minor: Missing await\nsrc/api.ts:10 drops it.\n\
             - caller src/y.ts:2",
            "### Off by one\nThe loop in src/a.ts:3 stops early.\n### Leak\n\
             The handle in src/b.ts:9 stays open.\n\n| File | Result |\n|---|---|\n\
             | src/x.ts:1 | checked |",
            "I found 2 issues.\n### Context not cancelled\nThe worker in a.go:10 leaks.\n\
             ### Missing nil check\nb.go:20 panics on an empty body.\n### Looked at\n\
             - c.go:5 fine",
            // With no list at all, never one of the two.
            "I found 2 issues.\n# Code Review\n### Race in scheduler\nsrc/sched.go:120 locks twice.\n\
             ### Leaky goroutine\nsrc/worker.go:45 never returns.",
        ] {
            assert_eq!(locations_in(reply), None, "{reply}");
        }
        // Numbered, each is a finding's own, and a list under it is its.
        for reply in [
            "### 1. SQL injection\n**File:** src/db.ts:42\n### 2. Missing await\n\
             **File:** src/api.ts:10\n- Also affects src/api.ts:30",
            "I found 2 issues.\n### 1. SQL injection\n**File:** src/db.ts:42\n\
             - Reached from src/routes.ts:7\n### 2. Missing await\n**File:** src/api.ts:10\n\
             - And from src/cli.ts:9",
        ] {
            assert_eq!(
                locations_in(reply),
                Some(vec![at("src/db.ts", 42), at("src/api.ts", 10)]),
                "{reply}"
            );
        }
        // Such headings over a list, each of whose places is in it, are
        // sections of it.
        assert_eq!(
            locations_in("## Code Review\n1. `src/a.ts:1` x\n2. `src/b.ts:2` y"),
            Some(vec![at("src/a.ts", 1), at("src/b.ts", 2)])
        );
        let graded = "### High\n1. `src/a.ts:1` x\n2. `src/b.ts:2` y\n### Low\n3. `src/c.ts:3` z";
        assert_eq!(
            locations_in(graded),
            Some(vec![
                at("src/a.ts", 1),
                at("src/b.ts", 2),
                at("src/c.ts", 3)
            ])
        );
        let kinds = "### Correctness\n1. src/a.rs:1 x\n2. src/b.rs:2 y\n### Performance\n\
            1. src/c.rs:3 z\n2. src/d.rs:4 w";
        assert_eq!(
            locations_in(kinds),
            Some(vec![
                at("src/a.rs", 1),
                at("src/b.rs", 2),
                at("src/c.rs", 3),
                at("src/d.rs", 4)
            ])
        );
        // The line that leads into the list is no finding.
        let led = "I found 3 issues.\n### Error handling\nMost of src/http.ts:10 is fine, but:\n\
            - src/http.ts:44 drops the error\n- src/http.ts:60 retries forever\n### Security\n\
            - src/auth.ts:12 logs the token";
        assert_eq!(
            locations_in(led),
            Some(vec![
                at("src/http.ts", 44),
                at("src/http.ts", 60),
                at("src/auth.ts", 12)
            ])
        );
        let by_file =
            "### src/auth.ts\n- src/auth.ts:12 logs the token\n- src/auth.ts:30 no expiry\n\
            ### `src/db.ts`\n- src/db.ts:5 builds SQL from input";
        assert_eq!(
            locations_in(by_file),
            Some(vec![
                at("src/auth.ts", 12),
                at("src/auth.ts", 30),
                at("src/db.ts", 5)
            ])
        );
    }

    #[test]
    fn sections_that_say_there_are_none_are_not_read() {
        for reply in [
            "## Review of PR #12\n### No issues found\nI traced the retry through src/http.ts:44 \
             and src/queue.ts:9 and both hold.\n### Verdict\nApprove.",
            "## Bugs: none\nThe guard in src/a.rs:5 works.",
            "## Issues: none found\nThe guard in src/a.rs:5 works.",
            "### ✅ No issues found\nsrc/a.rs:5 is fine.",
            "## No problems detected\nsrc/a.rs:5 is fine.",
            "**No bugs found**\nsrc/a.rs:5 is fine.",
        ] {
            assert_eq!(locations_in(reply), None, "{reply}");
        }
        for after in [
            "## Positive observations",
            "## Positive aspects",
            "### Verified fixes",
            "### Verified correct",
            "### Looks good to me",
            "### Tests added",
            "### Testing performed",
            "### Notes for the author",
            "### Recommendations for follow-up",
            "## Overview",
            "## Overall assessment",
        ] {
            let reply = format!(
                "1. src/a.rs:1 leaks\n2. src/b.rs:2 races\n{after}\n- src/c.rs:3 handles the retry"
            );
            assert_eq!(
                locations_in(&reply),
                Some(vec![at("src/a.rs", 1), at("src/b.rs", 2)]),
                "{after}"
            );
        }
        // A heading numbered as a finding is that only says what the section is.
        let numbered = "I found 2 issues.\n## 1. Overview\nThe change in src/config.ts:5 moves \
            the defaults.\n## 2. Findings\n- src/a.ts:1 x\n- src/b.ts:2 y\n\
            ## 3. Recommendations\nSplit src/c.ts:3.";
        assert_eq!(
            locations_in(numbered),
            Some(vec![at("src/a.ts", 1), at("src/b.ts", 2)])
        );
        // A finding's own suggested fix is no finding, and nor is what the
        // assessment after the findings names.
        let fixed = "### 1. Password compared in plain (src/login.py:14)\nIt uses `==`.\n\
            #### Suggested fix (api/users.py:20)\nHash it as api/users.py:20 does.\n\
            ### Overall assessment\nThe rest, as src/app.py:3, is fine.";
        assert_eq!(locations_in(fixed), Some(vec![at("src/login.py", 14)]));
    }

    #[test]
    fn findings_laid_out_two_ways_that_differ_have_no_places() {
        // A numbered list and a list of bullets after it.
        assert_eq!(
            locations_in("1. src/a.rs:1 leaks\n2. src/b.rs:2 races\n\nAlso:\n- src/c.rs:3 nit"),
            None
        );
        // A table and a list.
        assert_eq!(
            locations_in(
                "| # | Where |\n|---|---|\n| 1 | src/a.rs:1 |\n\n1. src/b.rs:2 x\n2. src/c.rs:3 y"
            ),
            None
        );
        // Headings and bold titles that are findings' own are one way.
        assert_eq!(
            locations_in("### 1. Leak (src/a.rs:1)\n**2. Race (src/b.rs:2)**"),
            Some(vec![at("src/a.rs", 1), at("src/b.rs", 2)])
        );
        // Findings laid out that name no place: the words around them say
        // none either.
        assert_eq!(
            locations_in("I found 1 issue. For context, see src/x.rs:9.\n1. Missing tests"),
            None
        );
        // Nor does code: no start, no place.
        assert_eq!(
            locations_in(
                "1. src/a.rs:1 leaks\n```md\n2. src/x.rs:9 quoted\n- src/y.rs:3\n```\n2. src/b.rs:2 races"
            ),
            Some(vec![at("src/a.rs", 1), at("src/b.rs", 2)])
        );
        assert_eq!(locations_in("```\nsrc/a.rs:1\n```"), None);
    }

    #[test]
    fn a_findings_own_title_wins_over_a_list_under_it() {
        for reply in [
            "I found 1 issue.\n**1. Missing guard**\nsrc/a.rs:1\n- Called from src/b.rs:2\n\
             - Covered by src/c.rs:3",
            "### 1. Missing guard (src/a.rs:1)\n- Called from src/b.rs:2\n- Covered by src/c.rs:3",
            "I found 2 issues\n### 1. Missing guard\nThe check in src/a.rs:1 is gone.\n\
             - src/b.rs:2\n- src/c.rs:3\n### 2. Slow loop\nIt runs twice.",
        ] {
            assert_eq!(
                locations_in(reply),
                Some(vec![at("src/a.rs", 1)]),
                "{reply}"
            );
        }
    }

    #[test]
    fn a_title_is_of_no_findings_only_where_that_is_what_it_is_about() {
        for (title, holds) in [
            ("Tests", Holds::Other),
            ("Tests:", Holds::Other),
            ("Executive summary", Holds::Other),
            ("Summary of changes", Holds::Other),
            ("Checked and fine", Holds::Other),
            ("Verdict: approve", Holds::Other),
            ("Tests miss the retry path", Holds::Unsaid),
            ("Context leak", Holds::Unsaid),
            ("Background job retries forever", Holds::Unsaid),
            ("Notes field is dropped", Holds::Unsaid),
            ("Also looked at", Holds::Unsaid),
            ("No issues found", Holds::Other),
            ("Bugs: none", Holds::Other),
            ("Positive observations", Holds::Other),
            ("Notes for the author", Holds::Other),
            ("Suggested fix", Holds::Other),
            ("Race in scheduler", Holds::Unsaid),
        ] {
            assert!(holds_of(title) == holds, "{title}");
        }
        for (title, section) in [
            ("2. Findings", true),
            ("1. Overview", true),
            ("3. Recommendations", true),
            ("1. No issues found", true),
            ("1. Missing tests", false),
            ("2. Tests miss the retry path", false),
            ("1. Context leak", false),
        ] {
            assert_eq!(names_a_section(title), section, "{title}");
        }
        let reply =
            "I found 2 issues.\n\n**Tests miss the retry path**\nsrc/a.rs:1 retries once.\n\n\
            **Race**\nsrc/b.rs:2 reads before the lock.\n\n**Also looked at**\nsrc/c.rs:3";
        assert_eq!(
            locations_in(reply),
            Some(vec![at("src/a.rs", 1), at("src/b.rs", 2)])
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
            - **`src/run.ts:42`** — the lock is never released.\n\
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
            4. **src/e.rs:1-3** and src/f.rs:8\n";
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
        assert_eq!(findings_in("I found (1) issue."), Some(1));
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
            // a pull request's number is no count, nor is an item's
            "This closes #12 issues aside.",
            "**1. `src/a.ts:12`** bug\n**2. `src/b.ts:20`** bug",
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
