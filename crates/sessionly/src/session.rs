//! The normalized session record: one per agent session.
//!
//! This is the contract between the local binary and any server. The JSON
//! Schema in `schema/session.schema.json` is generated from these types
//! (`sessionly schema`), and a test fails if the two drift apart.
//!
//! Content policy: the record carries metadata, sizes, hashes and short
//! previews. Full prompts and file contents stay in the raw capture on the
//! machine that produced them. The previews are still content: prompt text,
//! shell commands, search patterns, URLs and the start of error output. A
//! hosted upload path must strip or redact them, and the absolute paths.
//!
//! Compatibility: every field has a default, so a reader accepts records
//! written before a field existed. Unknown fields are ignored.

use chrono::{DateTime, NaiveDate, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Bump when the record changes in a way readers must know about.
pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Session {
    /// Version of this record format.
    pub schema_version: u32,
    /// Agent that produced the session, e.g. "claude-code".
    pub source: String,
    /// Version of the sessionly binary that built this record.
    pub collector_version: String,
    /// Random id of the sessionly installation that captured the session.
    /// Together with `source` and `session_id` it identifies the record.
    pub machine_id: String,
    /// Where the activity (prompts, tool calls, files) was read from.
    pub captured_by: CapturedBy,
    /// How much content the record carries. Records leave a machine only as
    /// `previews` or `metadata`.
    pub content: Content,
    pub session_id: String,
    pub title: Option<String>,
    /// Who ran the session: from git config on the machine that captured it,
    /// or, for a session that ran in the cloud, the person the platform says
    /// started it (git there is set up as the agent).
    pub user: Option<User>,
    /// Where the session ran, if not on a person's own machine.
    pub runtime: Option<Runtime>,
    pub started_at: Option<DateTime<Utc>>,
    pub ended_at: Option<DateTime<Utc>>,
    /// Wall-clock span from first to last activity. Includes idle time and gaps
    /// between resumes, so it can be days for a long-lived session.
    pub duration_ms: Option<i64>,
    /// Time the agent spent working on prompts (sum of prompt turn durations).
    pub active_ms: i64,
    /// Why the session last ended, as reported by the agent. Null while it is
    /// open, including after it has been resumed.
    pub end_reason: Option<String>,
    /// False when capture began partway through the session (the hooks were
    /// installed after it started). Prompts, tool calls and files then cover
    /// only the captured part, while cost and usage cover the whole session.
    pub captured_from_start: bool,
    /// Working directory the session ran in.
    pub cwd: Option<String>,
    pub repo: Option<Repo>,
    /// Version of the agent CLI.
    pub agent_version: Option<String>,
    /// First request including the first prompt and cached input.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub starting_context: Option<StartingContext>,
    /// How the agent was started, e.g. "cli" or "sdk-cli"; for a cloud
    /// session, what the platform says started it ("remote_mobile", "website").
    pub entrypoint: Option<String>,
    /// Models that answered at least one request, most used first.
    pub models: Vec<String>,
    /// Permission modes seen during the session, in order of first use.
    pub permission_modes: Vec<String>,
    /// Null when no transcript was available to read cost from.
    pub cost: Option<Cost>,
    /// Token usage per model, main thread and subagents combined.
    pub usage: Vec<ModelUsage>,
    pub counts: Counts,
    pub prompts: Vec<Prompt>,
    pub tool_calls: Vec<ToolCall>,
    /// Files read or changed through the agent's file tools, and by its shell
    /// commands where the hooks saw them: the working tree is compared before
    /// and after each command. In the cloud everything that changed counts.
    /// On a person's own machine that depends on `--shell-edits`: by default
    /// only what is sure to be the command's, with `all` everything that
    /// changed meanwhile, with `off` nothing.
    pub files: Vec<FileTouched>,
    pub subagents: Vec<Subagent>,
    /// Times a review command ran in the session (see `reviews`): the same
    /// in every content mode, since nothing of a run's arguments is kept but
    /// the effort and a pull request number.
    pub reviews: Vec<ReviewRun>,
    /// Instruction files (CLAUDE.md, rules) loaded into the session.
    pub instruction_files: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct User {
    pub name: Option<String>,
    pub email: Option<String>,
}

/// A session that a cloud platform ran in a sandbox of its own: a Claude Code
/// cloud session or a Cursor cloud agent. Such a record's `machine_id` is
/// "cloud", since the sandbox is new each time.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Runtime {
    pub kind: RuntimeKind,
    /// The platform's own id for the session (`cse_…`, `bc-…`), which is
    /// what its web pages and API go by.
    pub id: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeKind {
    #[default]
    Cloud,
    /// A value written by a newer version.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Repo {
    /// Repository root on the capturing machine.
    pub root: String,
    /// `origin` remote as host/owner/repo, without credentials.
    pub remote: Option<String>,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Cost {
    /// Best figure for the whole session, in USD.
    pub total_usd: f64,
    pub source: CostSource,
    /// Estimate from the token counts visible in the transcript.
    pub transcript_estimate_usd: f64,
    /// Requests the total leaves out: made on a model without a known price,
    /// outside any run the agent recorded a total for.
    pub unpriced_requests: u64,
    /// Spend the agent recorded that the transcript does not show. Null when
    /// it can't be worked out (no recorded total, or a model without a known price).
    pub untracked_usd: Option<f64>,
    /// How many of the session's prompts the figure covers, when it can't
    /// cover them all: an agent that reports usage only to hooks (Cursor) has
    /// none for turns that ran before the hooks were installed. Null when the
    /// figure covers the whole session.
    pub prompts_covered: Option<u64>,
    /// `total_usd` by the branch that was checked out when it was spent,
    /// where the agent says which with every response (Claude Code): a
    /// server then counts for a pull request what was spent on its branch
    /// and on the one it is based on, and not what was spent on others.
    /// Shared out as the estimates of the responses on each branch are; a
    /// branch of null is the responses that named none. Left out where
    /// that is not known, and of a session in the cloud, whose sandbox
    /// holds the one branch.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub by_branch: Vec<BranchCost>,
    /// `total_usd` by the day (UTC) it was spent on, in day order, where
    /// the agent says when each response was made (Claude Code, Codex): a
    /// server then puts a session that went on for days on each of them.
    /// Shared out as the estimates of the responses made on each day are;
    /// a response that says no time is put on the day the session
    /// started. Left out where that is not known.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub by_day: Vec<DayCost>,
}

/// What a session spent on one day.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct DayCost {
    /// The day, UTC, as `YYYY-MM-DD`.
    pub day: String,
    pub usd: f64,
}

impl DayCost {
    /// `total_usd` shared out between the days of `estimates` (what was
    /// estimated to be spent on each), as they are: what was recorded
    /// beyond the estimates is spread the same way. Empty when there is
    /// no estimate to share it out by.
    pub fn share_out(total_usd: f64, estimates: BTreeMap<NaiveDate, f64>) -> Vec<DayCost> {
        let all: f64 = estimates.values().sum();
        if all <= 0.0 {
            return Vec::new();
        }
        estimates
            .into_iter()
            .map(|(day, estimate)| DayCost {
                day: day.format("%Y-%m-%d").to_string(),
                // To a millionth of a dollar, as `by_branch` is.
                usd: (total_usd * estimate / all * 1e6).round() / 1e6,
            })
            .collect()
    }
}

/// What a session spent while one branch was checked out.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct BranchCost {
    pub branch: Option<String>,
    pub usd: f64,
}

impl Cost {
    /// An estimate from token counts: partial when it leaves out requests to
    /// models without a known price.
    pub fn estimate(total_usd: f64, unpriced_requests: u64) -> Cost {
        Cost {
            total_usd,
            source: if unpriced_requests > 0 {
                CostSource::PartialEstimate
            } else {
                CostSource::Estimated
            },
            transcript_estimate_usd: total_usd,
            unpriced_requests,
            untracked_usd: None,
            prompts_covered: None,
            by_branch: Vec::new(),
            by_day: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ModelUsage {
    /// The model's id as its maker names it (`claude-sonnet-4-5`), the same
    /// for every agent and whoever served it.
    pub model: String,
    /// Who served the model, where the agent records it: OpenCode's provider
    /// (`anthropic`, `openrouter`, `ollama`). Left out where it does not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub requests: u64,
    pub input_tokens: u64,
    /// Includes thinking tokens.
    pub output_tokens: u64,
    pub thinking_tokens: u64,
    pub cache_read_tokens: u64,
    /// Cache writes with a 5-minute lifetime (1.25x the input price).
    pub cache_write_5m_tokens: u64,
    /// Cache writes with a 1-hour lifetime (2x the input price).
    pub cache_write_1h_tokens: u64,
    /// Null when the model has no known price.
    pub estimated_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ShellCapture {
    pub starts: u64,
    pub missing_ends: u64,
    pub recovered: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Counts {
    /// Codex shell hooks observed locally. A missing end need not mean a lost edit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell_capture: Option<ShellCapture>,
    /// Raw hook events the record was built from.
    pub events: u64,
    pub prompts: u64,
    pub tool_calls: u64,
    pub tool_failures: u64,
    /// Times the user was asked to approve a tool call.
    pub permission_requests: u64,
    /// Tool calls refused by auto mode.
    pub permission_denials: u64,
    pub subagents: u64,
    /// Review runs: the length of `Session::reviews`. Left out where they
    /// could not be read: for an agent whose review commands are not read
    /// (none today), and for a Codex session whose rollout,
    /// which alone has them, was not there to read. Not known, which is not
    /// none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviews: Option<u64>,
    pub compactions: u64,
    /// Turns that ended in an API error.
    pub api_errors: u64,
    pub files_read: u64,
    pub files_changed: u64,
    pub lines_added: u64,
    pub lines_removed: u64,
}

/// A piece of text kept as hash, length and short preview.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Text {
    /// SHA-256 of the full text, hex.
    pub sha256: String,
    pub chars: u64,
    /// First characters of the text.
    pub preview: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Prompt {
    pub prompt_id: Option<String>,
    pub at: Option<DateTime<Utc>>,
    pub text: Text,
    /// When the agent finished responding. Null if the turn was interrupted
    /// or is still running.
    pub ended_at: Option<DateTime<Utc>>,
    /// Null if the turn was interrupted or is still running.
    pub outcome: Option<Outcome>,
    /// API error type when outcome is "api_error".
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ToolCall {
    pub tool_use_id: String,
    /// Prompt turn the call belongs to.
    pub prompt_id: Option<String>,
    /// Set when a subagent made the call.
    pub agent_id: Option<String>,
    pub tool: String,
    /// For a `Skill` call, the skill's name (`code-review`, `plugin:name`),
    /// without the slash it may be written with. A name, like the tool's, so it is kept in every
    /// content mode; its arguments are not.
    pub skill: Option<String>,
    /// Model that made the call. Null where the agent does not say: Grok, and
    /// Cursor turns the hooks did not see.
    pub model: Option<String>,
    pub at: Option<DateTime<Utc>>,
    pub status: ToolStatus,
    pub duration_ms: Option<u64>,
    /// File the call operated on, for file tools.
    pub file_path: Option<String>,
    /// SHA-256 of the full tool input (JSON), hex.
    pub input_sha256: String,
    /// SHA-256 of the exact shell command, or of the whole input (JSON)
    /// for other tools. Kept at every content level. Absent where attempts
    /// cannot be told apart, including Grok's file edits, and for Cursor,
    /// whose retries are not counted. A demo copy holds an HMAC of it
    /// keyed by the server's SESSIONLY_HASH_KEY instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(regex(pattern = "^[a-f0-9]{64}$"))]
    pub retry_key: Option<String>,
    /// Short human-readable summary of the input: the command, pattern, URL
    /// or description, depending on the tool.
    pub input_summary: Option<String>,
    /// Size of the tool's result as serialized JSON.
    pub output_bytes: Option<u64>,
    /// Start of the error message for failed calls. For shell commands this
    /// is the start of the command's output.
    pub error: Option<String>,
    pub lines_added: u64,
    pub lines_removed: u64,
    /// What a shell command was doing, as a model read it. Left out where
    /// no model looked at the command. It says nothing of the command but
    /// the names of its activities, so it is kept in every content mode.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<Activity>,
    /// The whole shell command, for a server to name its activity. Kept only
    /// for a session in the cloud whose environment asks for that
    /// (`SESSIONLY_COMMANDS=on`), and sent only to a server that says it
    /// reads commands. The server does not keep it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

/// What a shell command was doing: an answer a model gave, which can be
/// wrong. Nothing here is measured.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Activity {
    /// The activities, one at least: of `explore`, `edit`, `test`, `build`,
    /// `install`, `git`, `hosting`, `run`, `filesystem` and `lint` for the
    /// first model. Null when the model was not sure enough to say, or did
    /// not read the command (too long, or too slow for the server).
    pub labels: Option<Vec<String>>,
    /// How sure the model was of exactly this set, on its own scale: the
    /// first model answers from about 0.35 up, and is near 0.6 at its surest.
    /// Without labels, how sure it was of the set it would have given; 0 for a
    /// command it did not read.
    pub confidence: f64,
    /// The model that answered, and the rule its answers are given by.
    pub model: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct FileTouched {
    pub path: String,
    pub reads: u64,
    /// Successful write or edit calls.
    pub writes: u64,
    /// True if the agent created the file in this session.
    pub created: bool,
    pub lines_added: u64,
    pub lines_removed: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Subagent {
    pub agent_id: String,
    pub agent_type: Option<String>,
    pub description: Option<String>,
    pub started_at: Option<DateTime<Utc>>,
    pub ended_at: Option<DateTime<Utc>>,
    pub tool_calls: u64,
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub estimated_cost_usd: Option<f64>,
}

/// One run of a review command: `/code-review` and the like (the names are
/// in `reviews`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ReviewRun {
    /// The tool-use id of the Skill call; for a slash command, the turn's
    /// prompt id, or one made from its time where there is none.
    pub id: String,
    pub at: Option<DateTime<Utc>>,
    /// What was run, as written: "code-review", "ultrareview", "review",
    /// "security-review", or a plugin's "name:code-review".
    pub command: String,
    /// How it was started.
    pub via: ReviewVia,
    /// Where the review itself ran.
    pub ran: ReviewRan,
    /// The first argument when it is one of low, medium, high, xhigh, max
    /// or ultra. Else none.
    pub effort: Option<String>,
    /// A pull request number among the arguments: `621`, `#528` or a pull
    /// request's URL. Else none.
    pub pull_number: Option<u64>,
    /// What Codex's `/review` was pointed at: `base_branch` (the changes
    /// against a branch), `uncommitted_changes`, `commit` or `custom`. For
    /// the other agents, whose commands take a pull request:
    /// `other_repository` where a URL named one of another repository than
    /// the session's (which is not kept), else none.
    pub target: Option<String>,
    /// Set when a subagent ran it.
    pub agent_id: Option<String>,
    pub status: ToolStatus,
    /// From the start to the end of the last of its subagents, or the
    /// call's own duration where it had none.
    pub duration_ms: Option<u64>,
    /// Subagents that did the review: the one a skill forks to run in, and
    /// those started from the review's thread before the person's next
    /// prompt, with the subagents they started in turn.
    pub subagents: u64,
    /// Those subagents' estimated cost. A floor: the main thread's own
    /// tokens during the review are not in it. Null when none has a cost,
    /// and for a review that ran in the cloud, which is billed apart.
    pub estimated_cost_usd: Option<f64>,
    /// How many findings it reported, where that can be told: from a list
    /// the agent reports (`ReportFindings`, or Codex's own), or else from
    /// the reply that ends the review, where it says how many. Null when
    /// neither says: not known, which is not zero.
    pub findings: Option<u64>,
    /// Where its findings point, where it reported them as a list that
    /// says so (`ReportFindings`, or Codex's own), or else where the JSON
    /// list of findings in the reply that ends the review says (see
    /// `reviews::locations_in`): a file and a line each.
    /// Never what a finding says. One with no file or line is not here,
    /// and once uploaded neither is one in a file outside the repository,
    /// and the file is relative to the repository. Left out when neither
    /// says: where they point is then not known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locations: Option<Vec<FindingAt>>,
}

/// A file and line a review's finding is about.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct FindingAt {
    pub path: String,
    /// 1-based.
    pub line: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVia {
    /// The model called the `Skill` tool.
    #[default]
    Skill,
    /// The person typed the command.
    SlashCommand,
    /// Codex's `/review`.
    CodexReview,
    /// A value written by a newer version.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReviewRan {
    /// On the machine (or sandbox) the session ran in.
    #[default]
    Local,
    /// In the cloud: `/ultrareview`, `/code-review ultra`.
    Cloud,
    /// A value written by a newer version.
    #[serde(other)]
    Unknown,
}

/// How a tool call ended.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Ok,
    Failed,
    /// The user interrupted it.
    Interrupted,
    /// Refused by auto mode or a permission rule.
    Denied,
    /// The user declined the permission prompt. Known only for sessions read
    /// from a transcript; a hook-captured one shows `no_result` instead.
    Rejected,
    /// Attempted, but no result was captured: rejected by the user,
    /// interrupted, or still running.
    #[default]
    NoResult,
    /// A value written by a newer version.
    #[serde(other)]
    Unknown,
}

/// How a prompt turn ended.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Completed,
    ApiError,
    /// A value written by a newer version.
    #[serde(other)]
    Unknown,
}

/// Where a session's cost figure comes from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CostSource {
    /// The agent's own total, covering every message in the transcript.
    Recorded,
    /// The agent's total for one run, combined with our estimates for
    /// messages outside that run.
    RecordedAndEstimated,
    /// Our estimate from token counts only. A lower bound: it misses calls
    /// that never reach the transcript.
    #[default]
    Estimated,
    /// An estimate that leaves out requests to models without a known price.
    PartialEstimate,
    /// A value written by a newer version.
    #[serde(other)]
    Unknown,
}

impl CostSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            CostSource::Recorded => "recorded",
            CostSource::RecordedAndEstimated => "recorded_and_estimated",
            CostSource::Estimated => "estimated",
            CostSource::PartialEstimate => "partial_estimate",
            CostSource::Unknown => "unknown",
        }
    }
}

/// How much content a record carries.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, JsonSchema, clap::ValueEnum,
)]
#[serde(rename_all = "snake_case")]
pub enum Content {
    /// As built on the capturing machine: previews and absolute paths. Never uploaded.
    #[default]
    #[value(skip)]
    Local,
    /// Previews kept (the first 200 characters of prompts, shell commands,
    /// search patterns, URLs and error output). Paths are made relative.
    Previews,
    /// Counts, sizes, timings, tool names, relative file paths and retry
    /// keys. Prompt, command and output text is omitted. A cloud session
    /// can separately opt in to sending whole shell commands (`command`).
    Metadata,
}

/// Where a session's activity was read from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CapturedBy {
    /// Hook events, as they happened.
    #[default]
    Hooks,
    /// Reconstructed afterwards from the agent's transcript.
    Transcript,
}

/// How much of a session's changes is still in the files, measured later.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct RewriteMeasurement {
    pub measured_at: Option<DateTime<Utc>>,
    /// Branch and commit that were checked out when measuring.
    pub branch: Option<String>,
    pub head: Option<String>,
    pub files_measured: u64,
    /// Files where less than half of the agent's lines survive, or that are gone.
    pub files_rewritten: u64,
    /// Lines the agent added that are tracked (not blank or punctuation-only).
    pub lines_added: u64,
    /// How many of them are still in the files.
    pub lines_surviving: u64,
    pub files: Vec<RewriteFile>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct RewriteFile {
    pub path: String,
    pub lines_added: u64,
    pub lines_surviving: u64,
    pub exists: bool,
}

/// How much of a session's changes was still in the files at a fixed age
/// after it ended: the first measurement taken at or after that age. Counts
/// and times only. Once taken it is kept as it is.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct RewriteCheckpoint {
    /// The age it is for: `1d`, `7d` or `30d` after the session ended.
    pub checkpoint: String,
    /// Lines the agent added that are tracked, when this was measured.
    pub added: u64,
    /// How many of them were in the files then.
    pub surviving: u64,
    pub measured_at: Option<DateTime<Utc>>,
    /// How long after the session ended it was measured, which is the age
    /// or more: a machine that was off on the day measures later.
    pub age_seconds: u64,
    /// When the session had ended, as that age was counted. A checkpoint
    /// belongs to this end: of a session that has another end now (it went
    /// on since), it is a checkpoint no more.
    pub ended_at: Option<DateTime<Utc>>,
}

/// What the binary sends to a server for one session. Sending the same
/// session again replaces what the server has: the key is
/// (`session.machine_id`, `session.source`, `session.session_id`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Upload {
    /// Version of the session record format.
    pub schema_version: u32,
    pub session: Session,
    /// Latest rewrite measurement. Null if the session changed no files or
    /// they could not be measured.
    pub rewrite: Option<RewriteMeasurement>,
    /// The lines the agent added, as hashes, so a server can tell which lines
    /// of a pull request an agent wrote. Sent only when that is switched on
    /// (`sessionly settings --line-hashes on`); empty otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<AddedLines>")]
    pub lines: Option<Vec<AddedLines>>,
    /// The rewrite measurement as it was 1, 7 and 30 days after the session
    /// ended, for each of those ages it has reached and was measured at.
    /// Left out while there is none.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub checkpoints: Vec<RewriteCheckpoint>,
    /// What later commits did to the agent's lines, at 1, 7 and 30 days after
    /// the session ended, read from the repository's history on this machine.
    /// Counts only. Left out while there is none, and when it is switched off
    /// (`sessionly settings --outcomes off`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub outcomes: Vec<OutcomeCheckpoint>,
}

/// What commits after a session did to the lines its agent added, up to a
/// fixed age after it ended. A commit touches the session when it removes or
/// changes at least two of those lines and is not one that brought them in.
/// Counts and times only; once taken it is kept as it is.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct OutcomeCheckpoint {
    /// The age it is for: `1d`, `7d` or `30d` after the session ended.
    pub checkpoint: String,
    /// Lines the agent added that are tracked, in the repositories whose
    /// history was read.
    pub lines_tracked: u64,
    /// Of those, the most that a commit in the history read had landed: 0
    /// when none did (never committed, or not on the branches read), so
    /// that no later commit could change them. Null from a build that did
    /// not note it.
    pub lines_landed: Option<u64>,
    /// Commits whose subject says they fix something and that changed the
    /// agent's lines: "changed by a fix". Most such fixes are of something
    /// else; this does not say the agent's lines were wrong.
    pub fix_commits: u64,
    /// Of those, the ones where at least half of the lines the commit removed
    /// were the agent's.
    pub likely_fix_commits: u64,
    /// The agent's lines those commits removed or changed. A line several
    /// sessions wrote is shared among them, so this may be fractional.
    pub lines_fixed: f64,
    /// Commits that changed the agent's lines and say neither.
    pub rework_commits: u64,
    pub lines_reworked: f64,
    /// Commits that reverted the session's own commits, or took out most of
    /// its lines with a subject that says revert.
    pub revert_commits: u64,
    pub lines_reverted: f64,
    /// Every revert in this age was itself reverted in it.
    pub relanded: bool,
    pub computed_at: Option<DateTime<Utc>>,
    /// How long after the session ended it was counted: the age, or more.
    pub age_seconds: u64,
    /// When the session had ended, as the age was counted.
    pub ended_at: Option<DateTime<Utc>>,
    /// Counted a day or more after the age was reached.
    pub late: bool,
    /// Which branches were read: `head_and_default` (the one checked out and
    /// the remote's default branch) or `head_only`. A server shows any other
    /// as `unknown`.
    pub scope: String,
    /// Of the commits above, those that were another agent session's own
    /// (it added lines in them), by that session's agent. Only sessions on
    /// the same machine are known; the rest are not by any agent known here.
    /// One entry for each agent.
    pub by_agent: Vec<OutcomeBy>,
}

/// Of a session's later commits, those another agent's sessions made.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct OutcomeBy {
    /// The agent: `claude-code`, `cursor`, ….
    pub source: String,
    pub fix_commits: u64,
    pub likely_fix_commits: u64,
    pub lines_fixed: f64,
    pub rework_commits: u64,
    pub lines_reworked: f64,
    pub revert_commits: u64,
    pub lines_reverted: f64,
}

/// Lines an agent added to one file with one model. A line is hashed without
/// the whitespace at its ends; blank lines and lines without a letter or
/// digit are left out. The same line added twice is listed twice.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct AddedLines {
    /// As in the session's `files`.
    pub path: String,
    /// Null if the model is not known.
    pub model: Option<String>,
    /// First 8 bytes of each line's SHA-256, as 16 hex digits.
    pub hashes: Vec<String>,
}

fn pretty(schema: schemars::Schema) -> String {
    serde_json::to_string_pretty(&schema).expect("schema serializes") + "\n"
}

/// JSON Schema for [`Session`], pretty-printed with a trailing newline.
pub fn json_schema() -> String {
    pretty(schemars::schema_for!(Session))
}

/// JSON Schema for [`Upload`], the payload a server receives.
pub fn upload_json_schema() -> String {
    pretty(schemars::schema_for!(Upload))
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct StartingContext {
    pub input_tokens: u64,
    pub cache_read_tokens: u64,
    pub basis: StartingBasis,
}

impl StartingContext {
    pub fn first(input_tokens: u64, cache_read_tokens: u64) -> Self {
        Self {
            input_tokens,
            cache_read_tokens,
            basis: StartingBasis::FirstRequest,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum StartingBasis {
    FirstRequest,
    /// Grok's context includes the first response too.
    AfterFirstRequest,
    #[serde(other)]
    Unknown,
}

#[cfg(test)]
mod tests {
    #[test]
    fn checked_in_upload_schema_is_current() {
        let on_disk = include_str!("../../../schema/upload.schema.json");
        assert_eq!(
            on_disk,
            super::upload_json_schema(),
            "schema/upload.schema.json is stale; regenerate with: \
             cargo run -q -- schema upload > schema/upload.schema.json"
        );
    }

    #[test]
    fn unknown_enum_values_from_a_newer_version_still_parse() {
        let call: super::ToolCall =
            serde_json::from_str(r#"{"status":"paused","brand_new_field":1}"#).unwrap();
        assert_eq!(call.status, super::ToolStatus::Unknown);
        let cost: super::Cost = serde_json::from_str(r#"{"source":"audited"}"#).unwrap();
        assert_eq!(cost.source, super::CostSource::Unknown);
        let old: super::Session = serde_json::from_str("{}").unwrap();
        assert_eq!(old.content, super::Content::Local);
    }

    #[test]
    fn checked_in_schema_is_current() {
        let on_disk = include_str!("../../../schema/session.schema.json");
        assert_eq!(
            on_disk,
            super::json_schema(),
            "schema/session.schema.json is stale; regenerate with: \
             cargo run -q -- schema > schema/session.schema.json"
        );
    }
}
