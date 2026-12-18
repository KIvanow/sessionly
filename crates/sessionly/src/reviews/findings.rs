//! How many findings a review's reply says it has, and where: read on the
//! machine, and only the number and each place's file and line kept. The
//! number is a guess at a few known wordings, where not knowing is the safe
//! side: a reply worded another way has no count. The places are only ever
//! those of a JSON list of findings in the reply: its words name too many
//! places, in too many ways, to tell which are its findings'.

use serde_json::Value;

use crate::session::FindingAt;

/// How far into a reply its number of findings is looked for: its first lines.
const FINDINGS_WITHIN: usize = 400;

/// How many findings a review's reply says it has, where it says so in a way
/// that can be relied on: a JSON list of them (the whole reply, or the last
/// fenced `json` block in it of objects that each have a `file` or `path`
/// and a `line`, as `/code-review` ends with, whatever the words before it
/// say), or in its first lines a number of findings, issues, problems or
/// bugs that the reply opens a sentence with or says it found, kept or has
/// ("15 findings, most severe first", "I reviewed PR #50 and found 4
/// issues", "there are no findings"). Read here on the machine; only the
/// number is kept.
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

/// Where a review's reply says its findings are, file and line only: read
/// here on the machine, and nothing else of the reply is kept. Only a JSON
/// list of findings in the reply says so (see `listed_in`), as `/code-review`
/// ends with; a file with no `/` in it is at the top of the repository
/// (`./README.md`), as a reported list's is. None where the reply has no
/// such list: what its words name (`src/a.ts:12`) may be a finding, or a
/// caller of one, or what it checked and found fine, and a wrong place is
/// worse than none.
pub fn locations_in(reply: &str) -> Option<Vec<FindingAt>> {
    let found: Vec<FindingAt> = super::located(&listed_in(reply)?)
        .into_iter()
        .map(|mut at| {
            if !at.path.contains(['/', '\\']) {
                at.path = format!("./{}", at.path);
            }
            at
        })
        .collect();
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
        // What the text names is no place: only the list's are kept.
        assert_eq!(
            locations_in(reply),
            Some(vec![at("src/a.ts", 2552), at("src/b.ts", 90)])
        );
        // As the whole reply. A list's file is the repository's, at its top
        // when it has no `/`.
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
        // A list that is not of findings is no list of them, and the text
        // names no place.
        assert_eq!(
            locations_in("See `src/a.rs:5`.\n```json\n{\"ok\": true}\n```\n```json\n[1, 2]\n```"),
            None
        );
        // Nor is one where a finding has no line.
        assert_eq!(
            locations_in(
                "See `src/a.rs:5`.\n```json\n[{\"file\":\"b.rs\",\"line\":3},{\"file\":\"c.rs\"}]\n```"
            ),
            None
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
        assert_eq!(locations_in(reply), None);
        // A reply that is the empty list and nothing else has none.
        assert_eq!(findings_in("```json\n[]\n```"), Some(0));
        assert_eq!(locations_in("```json\n[]\n```"), None);
    }

    #[test]
    fn a_reply_in_words_says_no_places() {
        for reply in [
            "I found 1 issue.\n\n1. src/a.ts:12 bug",
            "I found 2 issues.\n## Findings\n1. `src/a.ts:12` x\n2. `src/b.ts:20` y",
            "| # | Where |\n|---|---|\n| 1 | `src/a.rs:12-20` |",
            "The bug is in src/a.rs:3, called from src/b.rs:9.",
        ] {
            assert_eq!(locations_in(reply), None, "{reply}");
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
