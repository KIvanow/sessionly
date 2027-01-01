// Shapes of the server's answers to the dashboard. Shared by the server,
// which produces them, and the web app, which reads them.
import type { NStatus } from "./compare.ts";
import type { FindingAt, ReviewRun, Upload } from "./upload.ts";

/**
 * `ci` is for the GitHub Action: it can report pull requests and nothing
 * else. `env` is for a cloud agent's environment, which several people start
 * sessions in: it can upload sessions and nothing else, and a cloud session
 * it uploads is filed under the person the platform says started it.
 */
export type Role = "admin" | "member" | "ci" | "env" | "viewer";

export interface Me {
  ok: true;
  /** The organisation the token belongs to: "default" on a self-hosted install. */
  org: string;
  email: string;
  name: string | null;
  role: Role;
  /** The organisation's name. From `/me` only. */
  org_name?: string;
  /** Whether the token is a person's own: they signed in, or it is for their machines. */
  signed_in?: boolean;
  /**
   * The owner of the organisation. True when this person signed in and is
   * the owner, and for the bootstrap admin token of a server that is not
   * hosted. A token for a machine is not, even the owner's.
   */
  owner: boolean;
  /**
   * The dashboard of a server of your own, opened without signing in. There
   * is no signing out of it: it is opened again. From `/me` only.
   */
  opened?: boolean;
}

/** A service people sign in with. */
export type SignInProvider = "google" | "github";

/** What a server offers someone who is not signed in (`/auth/options`). */
export interface AuthOptions {
  /** A service many organisations share. */
  hosted: boolean;
  /**
   * A server of your own: the dashboard opens as its admin, with nobody
   * signing in (`POST /auth/open`). Not there from a server from before.
   */
  noSignIn?: boolean;
  /** What people can sign in with. Empty: by token only. */
  providers: SignInProvider[];
  /** Anyone can create an organisation. */
  signup: boolean;
  /** Signing up needs an invitation code. */
  inviteCode: boolean;
  /**
   * The one address people sign in at (`https://app.example.com`), if signing
   * in is set up. Not there from a server from before it was said.
   */
  publicUrl?: string | null;
}

/**
 * Where the dashboard counts which of its pages are opened (`/telemetry`),
 * or null when whoever runs the server has turned that off.
 */
export interface Telemetry {
  /** A PostHog project's public key. */
  key: string;
  /** PostHog's address for events, e.g. `https://eu.i.posthog.com`. */
  host: string;
  /** A service many organisations share, rather than a team's own server. */
  hosted: boolean;
}

/** An organisation someone who has signed in can go on to (`/auth/check`). */
export interface Membership {
  user_id: string;
  /** The organisation's id, which unlike its name is its own. */
  org_id: string;
  org_name: string;
  /** The address they are in it under. */
  email: string;
  /** The person has not signed in to this organisation before. */
  first_time: boolean;
  /**
   * Who added them to it, if they have not signed in to it before and it
   * was someone who had signed in: that address is the adder's own.
   */
  invited_by: string | null;
  /**
   * How they were added: by a person who had signed in, or with a token,
   * which says nothing of who held it. Null if that was not recorded.
   */
  invited_via: "sign_in" | "token" | null;
  /**
   * Set if this organisation was signed in to before with another account
   * than the one just signed in with: the provider of that account. Only
   * that account gets in.
   */
  other_account: SignInProvider | null;
  /** The organisation a repository is shown in, open to anyone who signs in, as a viewer who can change nothing. */
  demo?: boolean;
}

/** Who a provider said someone is, and where they can sign in (`/auth/check`). */
export interface Arrival {
  provider: SignInProvider;
  /** The addresses the provider vouches for, the main one first. */
  emails: string[];
  /** They came to create an organisation. */
  create: boolean;
  /**
   * The organisations they have signed in to before, and then the ones they
   * were added to and have not, newest first: a few of those at a time,
   * from the `shown`th on that was asked for (when it is not 0, only those).
   */
  orgs: Membership[];
  /** How many more they were added to, beyond the ones listed. */
  more: number;
  /**
   * They came to view the demo (the website's Demo button): the organisation
   * it is in, to be taken into straight away when it is among `orgs`.
   */
  demo_org?: string;
}

/** What signing in to an organisation, or creating one, gives (`/auth/verify`). */
export interface SignedIn {
  token: string;
  org: { id: string; name: string };
  email: string;
  role: Role;
  expires_at: string;
  /** True if this created the organisation. */
  created: boolean;
}

/** A person of an organisation (`/users`). */
export interface UserInfo {
  id: string;
  email: string;
  role: "owner" | "admin" | "member" | "viewer";
  created_at: string;
  removed_at: string | null;
  /**
   * Whose account they sign in with here. Null until they have signed in,
   * and again once their account was forgotten. Not there from an older server.
   */
  signed_in_with?: SignInProvider | null;
}

/** How much of what the agent wrote is still in the files. */
export interface RewriteTotals {
  files_measured: number;
  /** Files where under half of the agent's lines survive, or that are gone. */
  files_rewritten: number;
  lines_added: number;
  lines_surviving: number;
}

/**
 * How much of what the agent wrote was still in the files at a fixed age
 * after each session ended, over the sessions measured at that age. A
 * session is measured at an age by the first sync at or after it, so a
 * session that is younger, or was not synced since, is not among them.
 */
export interface KeptAt {
  /** Tracked lines those sessions added, and how many were there at that age. */
  lines_added: number;
  lines_surviving: number;
  /** Sessions measured at that age. */
  sessions_reached: number;
  /** Sessions with measured lines at all: what `sessions_reached` is out of. */
  sessions_total: number;
}

/**
 * What later commits did to the agents' lines by a fixed age after each
 * session ended, over the sessions counted at that age (an upload's
 * `outcomes`). Read on each machine from the repository's history: the
 * branch checked out and the remote's default branch.
 */
export interface OutcomesAt {
  /** Sessions counted at that age. */
  sessions_reached: number;
  /**
   * What `sessions_reached` is out of: sessions with measured lines, as
   * `KeptAt.sessions_total`, and those with outcomes counted without (a
   * rewrite measurement not sent); so it may be the larger of the two.
   */
  sessions_total: number;
  /** Tracked lines those sessions added. */
  lines_tracked: number;
  /**
   * Sessions whose lines a commit with a fix subject changed, and those
   * commits. "Changed by a fix": mostly the fix was of something else, so
   * this does not say the agent's lines were wrong. `likely_fix_commits` are
   * those where at least half of what the commit removed was the agent's.
   */
  sessions_with_fix: number;
  fix_commits: number;
  likely_fix_commits: number;
  lines_fixed: number;
  /** Sessions reverted by then, and not relanded; and the revert commits. */
  sessions_reverted: number;
  revert_commits: number;
  lines_reverted: number;
  /** Commits that changed the agents' lines and say neither. */
  rework_commits: number;
  lines_reworked: number;
  /**
   * Of the commits above, those that were another agent session's own, by
   * that session's agent, as each machine saw them: only sessions on the
   * machine a session was on are known. The rest were by no agent known.
   */
  by_agent: OutcomesBy[];
}

/** Of later commits, those another agent's sessions made. */
export interface OutcomesBy {
  source: string;
  fix_commits: number;
  likely_fix_commits: number;
  lines_fixed: number;
  revert_commits: number;
  lines_reverted: number;
  rework_commits: number;
  lines_reworked: number;
}

export interface Totals {
  key: string;
  sessions: number;
  cost_usd: number;
  /** Sessions with no cost figure; `cost_usd` leaves them out. */
  sessions_without_cost: number;
  /** Sessions whose cost is an estimate, or includes one. */
  sessions_with_estimated_cost: number;
  /**
   * Of the sessions with a cost figure, those that leave requests out (to models without a known price): `cost_usd` is then a floor.
   * In a summary by day, of the day's money as `cost_usd` is: those with a part of their cost on that day.
   */
  sessions_with_cost_partial: number;
  /**
   * `cost_usd` by where the work went, every dollar in one of the three:
   * charged to pull requests that are merged or open (see `PullCost`), to
   * ones closed without merging, or to none. The last is the sessions whose
   * work has not reached a pull request: exploration, abandoned branches,
   * work whose pull request is not open yet, and what a Claude Code session
   * spent on other branches than its pull requests' and the ones those are
   * based on. The three add up to `cost_usd`.
   */
  in_pr_usd: number;
  closed_unmerged_usd: number;
  not_in_pr_usd: number;
  active_ms: number;
  /**
   * The active time of the sessions that have a cost figure, and the cost of
   * the sessions that have active time: the cost of an active hour is the
   * second over the first in hours (`active_ms_with_cost / 3_600_000`), both
   * then of the sessions with a cost and a time.
   */
  active_ms_with_cost: number;
  cost_usd_active: number;
  prompts: number;
  tool_calls: number;
  tool_failures: number;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  input_tokens: number;
  output_tokens: number;
  /**
   * Review runs (`/code-review` and the like) in the sessions that count
   * them; `sessions_reviews_unknown` are from a collector that did not, or
   * are Codex sessions whose rollout was not there to read.
   */
  review_runs: number;
  sessions_reviews_unknown: number;
  /** Pooled across calls that could be checked, null when there were none. */
  unchanged_retries_per_100: number | null;
  retry_calls: number;
  retry_coverage: RetryCoverage;
  /** The agents the sessions ran in (`claude-code`, `cursor`, `grok`, `codex`, `opencode`), in name order. */
  tools: string[];
  /** The main model of each session, in name order. Agents that record none add nothing. */
  models: string[];
  /** As last measured, whenever that was: a session that just ended and one from last month together. */
  rewrite: RewriteTotals;
  /** As measured 1, 7 and 30 days after each session ended. */
  kept_1d: KeptAt;
  kept_7d: KeptAt;
  kept_30d: KeptAt;
  /** What later commits did, by 1, 7 and 30 days after each session ended. */
  outcomes_1d: OutcomesAt;
  outcomes_7d: OutcomesAt;
  outcomes_30d: OutcomesAt;
}

/**
 * `runtime` groups by where sessions ran: `local` or `cloud`. `agent_version`
 * by the agent and the version of it they ran on, as `claude-code 2.1.302`:
 * the agent, a blank, and the version, or `(unknown)` for sessions that
 * name none.
 */
export type GroupBy = "user" | "repo" | "model" | "tool" | "day" | "runtime" | "agent_version";

export interface Summary {
  /** Largest cost first; days oldest first. */
  groups: Totals[];
  total: Totals;
}

/**
 * What `GET /compare` sets side by side: each agent, each agent and the
 * session's main model, or each agent and the version of it a session ran on.
 */
export type CompareBy = "tool" | "tool_model" | "tool_version";

/**
 * One figure of a group, with how many observations it is over (`n`: of
 * this figure, not the group's sessions). The value is the mean, or for a
 * share the pooled share; the median and quartiles are of each session's
 * own. All four are null below `MIN_N`, and any of them that has nothing to
 * be worked out from (no kept lines to divide by).
 */
export interface CompareStat {
  n: number;
  value: number | null;
  median: number | null;
  p25: number | null;
  p75: number | null;
  status: NStatus;
}

/** A group's sessions, side by side with the other groups'. */
export interface CompareSessions {
  sessions: number;
  /** People and repositories the sessions are of. */
  people: number;
  repos: number;
  /** Of the sessions, those that ran in the cloud, and those of the group's most common repository: null with none. */
  share_cloud: number | null;
  top_repo_share: number | null;
  /** What the sessions with a cost figure cost, in USD, and how many have none. */
  spend_usd: number;
  sessions_without_cost: number;
  /** Sessions by where their cost is from: the agent's own figure, an estimate (or one in part), or none. */
  cost_basis: { recorded: number; estimated: number; none: number };
  /** USD, over the sessions with a cost figure. */
  cost_per_session: CompareStat;
  /** Lines added, over every session: how large the work was, not how good. */
  task_size_lines: CompareStat;
  /** First input including the first prompt. Quartiles only. */
  starting_context: CompareStat;
  /** Share of tracked lines still there at the age asked for, over the sessions measured then with lines. */
  kept: CompareStat;
  /** The same as last measured, whenever that was: ages differ. */
  kept_now: CompareStat;
  /**
   * USD per tracked line kept at the age, over the sessions measured then
   * with lines whose cost covers the whole session: the cost and the lines
   * of the same sessions. `zero_kept` of them kept none, which the pooled
   * figure has and the median leaves out; `excluded_floor` were left out
   * for a cost that covers only part of the session.
   */
  cost_per_kept_line: CompareStat & { zero_kept: number; excluded_floor: number };
  /** Share of measured files rewritten, over sessions that ended 7 days ago or more. */
  rewrite_rate: CompareStat;
  unchanged_retries_per_100: CompareStat;
  retry_coverage: RetryCoverage;
}

export interface CompareGroup {
  /** Tells groups apart; read `tool`, `model` and `version` for what one is. */
  key: string;
  tool: string;
  /** By `tool_model`, the sessions' main model; null there for sessions that name none, and by anything else. */
  model: string | null;
  /** By `tool_version`, the version the sessions ran on; null there for sessions that name none, and by anything else. */
  version: string | null;
  sessions: CompareSessions;
  /** Reserved for the pull requests the group's lines are in. Always null so far. */
  pulls: null;
}

export interface Compare {
  generated_at: string;
  by: CompareBy;
  /** The age lines are counted as kept at. */
  age: "1d" | "7d" | "30d";
  /** Below `min_n` a figure is null; below `low_n` it is a low sample. */
  thresholds: { min_n: number; low_n: number };
  cohort: {
    /** Sessions in the groups: after every filter and control. */
    sessions: number;
    /** The same before `common_users` and `common_repos`. */
    sessions_before_controls: number;
    /** Lines added a third and two thirds of the way up, before the size filter: null with no sessions. */
    lines_added_tertiles: [number, number] | null;
    /**
     * How many of those sessions are in each third as the dashboard cuts
     * them, in whole lines (`sizeCuts`): small, medium, large. After
     * `common_users` and `common_repos`, applied to the sessions of each
     * size alone, as choosing the size would. One can be none, where many
     * sessions added exactly as many lines. Null with no sessions.
     */
    lines_added_sizes: [number, number, number] | null;
    /** The agents of the sessions before `tools` and the size filter, in name order. */
    tools_present: string[];
  };
  /** The most sessions first, then by key. Never by a figure. */
  groups: CompareGroup[];
  notes: CompareNote[];
}

/**
 * Something about the figures that is not a figure. `cost_floor`: an
 * agent's sessions left out of cost per kept line for a partial cost.
 * `single_agent`: the groups are of one agent, and nothing is beside it.
 * `context_pending`: sessions whose first request the server has not read
 * yet, just after an upgrade, and that count as not known until then.
 */
export type CompareNote =
  | { code: "cost_floor"; tool: string; sessions: number }
  | { code: "single_agent" }
  | { code: "context_pending"; sessions: number };

/**
 * Which agents, and which versions of them, people and machines run
 * (`GET /inventory`): of the sessions the one asking may see, by the version
 * each started on. Nothing of a session but its agent, version, person,
 * machine and times is in it.
 */
export interface Inventory {
  generated_at: string;
  /** How many days a version has been seen for before a machine on an older one is behind it. */
  grace_days: number;
  /** After how many days without a session an agent on a machine is no longer in use there. */
  inactive_days: number;
  /** Sessions whose version the server has not read yet, just after an upgrade: in none of the rest. */
  pending_sessions: number;
  agents: InventoryAgent[];
  /** One for each person's machine, and one for each person's cloud sessions. Those behind first. */
  machines: InventoryMachine[];
  /** Where an agent on a machine went from one version to another, newest first: no more than `events_limit` (50, at most 500). */
  events: VersionEvent[];
}

export interface InventoryAgent {
  /** `claude-code`, `cursor`, `grok`, `codex` or `opencode`. */
  agent: string;
  /**
   * The newest version seen, on a person's machine or in the cloud, which
   * the others are measured against: of releases, or of versions from
   * before a release where there is no other. Null where none can be put in
   * order. Not of every version there is: of those these sessions ran on.
   */
  newest: string | null;
  newest_first_seen: string | null;
  /** People with a session on it. */
  newest_seen_by: number;
  /** Every version seen, the newest first; those that cannot be put in order after, the last seen first. */
  versions: InventoryVersion[];
  /** Sessions that name no version. */
  unversioned_sessions: number;
}

export interface InventoryVersion {
  version: string;
  sessions: number;
  people: number;
  machines: number;
  first_seen: string;
  last_seen: string;
}

export interface InventoryMachine {
  owner_email: string;
  /** Made up by `sessionly` on the machine, and no name of it; `cloud` for all of a person's cloud sessions. */
  machine_id: string;
  /** The name of the token the machine last uploaded with that has one (a sign-in's is none); null where none has, and for the cloud. */
  name: string | null;
  runtime: "cloud" | null;
  last_active: string;
  /** Each agent with a session there, by name. */
  agents: InventoryInstall[];
}

/**
 * - `current`: on the newest version, or a newer one, or an older one while every newer one is new (`grace_days`).
 * - `behind`: a version newer than its own has been seen for `grace_days` or more.
 * - `inactive`: no session going for `inactive_days`, whatever it is on: not said to be behind.
 * - `unknown_order`: its version cannot be put in order (`latest`).
 * - `unrecorded`: no session there names a version.
 * - `cloud`: run by a platform, which chooses the version: never behind.
 */
export type InstallStatus = "current" | "behind" | "inactive" | "unknown_order" | "unrecorded" | "cloud";

/** An agent on a machine, as of its last session there that names a version. */
export interface InventoryInstall {
  agent: string;
  /** The version the last session that names one started on; null where none does. */
  version: string | null;
  status: InstallStatus;
  /** How many newer versions were seen, on people's machines or in the cloud; null where it cannot be told, or is not asked (cloud). */
  behind_by: number | null;
  /** The first and last sessions on this version, on this machine, and how many there were: however the version is written. */
  first_seen: string;
  last_seen: string;
  sessions: number;
  /** The version before this one and when this one was first seen after it; null where there was none. */
  previous_version: string | null;
  upgraded_at: string | null;
}

export interface VersionEvent {
  at: string;
  owner_email: string;
  machine_id: string;
  agent: string;
  from: string;
  to: string;
  /** `changed` where the two cannot be put in order. The same version written another way is no event. */
  direction: "upgrade" | "downgrade" | "changed";
}

/** Sessions and people by version over time (`GET /inventory/timeline`), the oldest first. Days and weeks (from Monday) are UTC's. */
export interface VersionTimeline {
  bucket: "day" | "week";
  buckets: {
    /** The day it starts on, `2026-11-09`. */
    start: string;
    /** `version` null for sessions that name none. */
    versions: { agent: string; version: string | null; sessions: number; people: number }[];
  }[];
}

/** Why a call could not be checked for retries. */
export type RetryReason = "cursor" | "grok_edit" | "missing_command_key" | "missing_input" | "missing_turn" | "patch_part" | "no_calls";

export interface RetryCounts {
  /** Both counts are null when no call could be checked. */
  unchanged: number | null;
  after_change: number | null;
  /** Calls with enough information to check that succeeded or failed, including first attempts. */
  calls: number;
  /** Nonempty for a partial count too. */
  reasons: RetryReason[];
}

export interface SessionRetries extends RetryCounts {
  by_tool: Record<string, RetryCounts>;
  by_activity: Record<string, RetryCounts>;
}

export interface RetryCoverage {
  /** Sessions contributing no calls, including those still waiting to be counted. */
  uncounted: number;
  pending: number;
  /** Sessions contributing only some of their calls. */
  partial: number;
}

export interface SessionRow {
  machine_id: string;
  /** The agent the session ran in: `claude-code`, `cursor`, `grok`, `codex` or `opencode`. */
  source: string;
  session_id: string;
  /**
   * Whose session it is: the owner of the token that uploaded it, or for a
   * cloud session uploaded with an `env` token, the person who started it.
   */
  owner_email: string;
  /** `cloud` for a session a cloud platform ran in its own sandbox, else null. */
  runtime: string | null;
  repo: string | null;
  branch: string | null;
  title: string | null;
  /** Empty unless the record was uploaded with previews. */
  first_prompt: string | null;
  started_at: string | null;
  duration_ms: number | null;
  active_ms: number;
  cost_usd: number | null;
  cost_source: string | null;
  /** Requests to models without a known price: `cost_usd` leaves them out, and is then a floor. */
  unpriced_requests: number;
  primary_model: string | null;
  prompts: number;
  tool_calls: number;
  tool_failures: number;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  /** Review runs (`/code-review` and the like). Null when the collector that sent it did not count them, or for a Codex session whose rollout was not there to read. */
  review_runs: number | null;
  unchanged_retries: number | null;
  /** Null until the session has been counted. */
  retry_reasons: RetryReason[] | null;
  content: string;
  captured_by: string | null;
  rewrite: RewriteTotals | null;
  updated_at: string;
}

export interface SessionList {
  sessions: SessionRow[];
  /** How many sessions match, before paging. */
  total: number;
}

export interface SessionDetail {
  /** Null until counted. A counted session can still have no usable calls. */
  retries: SessionRetries | null;
  owner_email: string;
  updated_at: string;
  upload: Upload;
}

/** One file agents changed, summed over the sessions that changed it. */
export interface FileRow {
  /** Relative to the repository (or `~/…`, or absolute, for files outside it). */
  path: string;
  /** Sessions that changed the file. */
  sessions: number;
  lines_added: number;
  lines_removed: number;
  /** An agent created the file. */
  created: boolean;
  /** When a session that changed it last started. */
  last_changed: string | null;
  /** The agents whose sessions changed it, in name order. */
  tools: string[];
  /** Null if no session's changes to this file were measured. */
  rewrite: {
    /** Lines agents added that are tracked (not blank or punctuation-only). */
    lines_added: number;
    lines_surviving: number;
    /** False if the file was gone when last measured. */
    exists: boolean;
  } | null;
}

export interface FileList {
  /** Most lines added first. */
  files: FileRow[];
  /** How many files match, before the limit. */
  total: number;
}

export interface FilterOptions {
  users: string[];
  repos: string[];
  models: string[];
  tools: string[];
  /** Where the sessions ran: `local`, `cloud`, or both. */
  runtimes: string[];
}

/** Repositories this person stopped submitting (`GET /repos/excluded`). */
export interface ExcludedRepos {
  repos: string[];
  /**
   * How many times this person allowed a repository again. A machine that
   * sees a number it has not seen asks which of its sessions the server
   * still has (`GET /sessions/held`), and sends the others again.
   */
  allowed_again: number;
}

/** The sessions of this person the server has from one machine (`GET /sessions/held?machine=`). */
export interface HeldSessions {
  sessions: { source: string; session_id: string }[];
}

/**
 * Stopping one repository (`PUT /repos/excluded`): sessions of theirs already
 * submitted from it are deleted, and later uploads are not stored.
 */
export interface ExcludedRepo {
  repo: string;
  /** How many of their sessions were deleted. */
  sessions_removed: number;
  /** A path: directories inside it are stopped too. A remote is only itself. */
  covers_folders: boolean;
}

export interface TokenInfo {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** Returned once, when a token is created. */
export interface CreatedToken {
  id: string;
  token: string;
  email: string;
  name: string | null;
  role: Role;
}

/** Added lines of one file, as hashes (see `AddedLines` in the upload). */
export interface FileHashes {
  path: string;
  hashes: string[];
}

/**
 * What the GitHub Action sends each time something happens on a pull
 * request: where it stands, how review went so far, and the lines it adds.
 */
export interface PullReport {
  /** `github.com/owner/name` of the repository the pull request is in. */
  repo: string;
  /** The repository its branch is in, when that is a fork. */
  head_repo?: string | null;
  /**
   * Other names clones of the repository may still have as their origin,
   * for example from before it was renamed or moved to another owner.
   */
  aliases?: string[];
  /**
   * Email addresses its commits were made with. Sessions count toward the
   * pull request only if they are by one of these people (a session records
   * the email git is set up with, which is the one commits carry), or ran in
   * the cloud on the pull request's branch (there the commits are the
   * agent's). Used for matching; of each, only a hash is stored, to match the
   * lines again when more sessions are held. Without any, every session
   * in the repository is looked at.
   */
  commit_emails?: string[];
  number: number;
  title?: string | null;
  url?: string | null;
  /** Login of who opened it. */
  author: string;
  state: "open" | "merged" | "closed";
  draft?: boolean;
  head_ref?: string | null;
  base_ref?: string | null;
  /** The head commit as reported. Left out by an Action before 0.5.0. */
  head_sha?: string | null;
  /** Once merged, the commit it was merged as (the squash, rebase or merge commit). Left out by an Action before 0.5.0. */
  merge_commit_sha?: string | null;
  /**
   * What CI said of its head, of heads the server named as pending, and of
   * the commit it was merged as: at most 20. Left out by an Action before
   * 0.5.0, or with `ci: false`; what the server has then stays.
   */
  ci?: CiReport[];
  created_at: string;
  merged_at?: string | null;
  closed_at?: string | null;
  /** What prompted the report: `opened`, `synchronize`, `closed`, `review`, … */
  event: string;
  commits: number;
  /** Reviews submitted by anyone but the author, bots included. */
  reviews: number;
  /** Reviews that asked for changes. */
  changes_requested: number;
  /** Comments on the diff by people other than the author. */
  review_comments: number;
  /** Comments on the diff by bots (CodeRabbit and the like). */
  bot_review_comments: number;
  /** Times review feedback was followed by a new commit. */
  review_rounds: number;
  /**
   * For each of those rounds, oldest first, whose feedback it followed: at
   * most 300 rounds of at most 50 logins each and 2,000 in all, as many rounds as
   * `review_rounds`. Left out by an Action before 0.4.0, on a pull request
   * with more, and in the report `backfill` makes up of how a pull request
   * began: whose feedback its rounds followed is then not known. One that
   * does not fit is refused, with the report.
   */
  review_round_authors?: RoundAuthor[][];
  /** The lines the pull request adds, per file, as it is now. */
  files: FileHashes[];
  /** Changed files GitHub gave no diff for (too large, or binary). */
  files_without_diff?: number;
  /**
   * Its reviews and comments, oldest first: who, when, where, and a link to
   * each on GitHub. Left out by a version of the Action from before these
   * were sent; what the server has is then kept.
   */
  feedback?: PullFeedback[];
  /**
   * How many reviews and comments it has. More than are in `feedback` on a
   * pull request with more than the server takes: the latest are then sent.
   */
  feedback_total?: number;
  /**
   * Who sent the report. Left out, or null, by an Action from before this
   * was sent, and that report is stored with no name. A reporter that is
   * present but does not fit (not an object, or a name that is missing,
   * empty or longer than 50 characters) is stored as `unknown`, another
   * client, and is not read as that older Action. The name of one that
   * does fit is 1 to 50 characters. The version is `X.Y.Z`, each number at
   * most 9 digits, or that with a pre-release suffix (`-` and up to 50 of
   * `0-9`, `A-Z`, `a-z`, `.` or `-`). A version that is neither is left
   * out and the name is still kept. The version is stored only when the
   * name is `sessionly-action`. Another client is not compared with the
   * Action, and neither is a `sessionly-action` version this server cannot
   * read.
   */
  reporter?: { name: string; version?: string };
  /**
   * What followed each reviewer's comments on the diff that start a
   * thread, by login: anyone but the author, bots and people. Left out by
   * an Action before 0.7.0: not known then.
   */
  review_outcomes?: Record<string, CommentOutcomes>;
  /**
   * What followed the findings of the pull request's local review runs, by
   * the key the server gave each run (`GET /prs/findings`). Left out by an
   * Action before 0.7.0, and a run not named is not known.
   */
  run_outcomes?: Record<string, FindingOutcomes>;
}

/**
 * What followed a reviewer's comments on a pull request, counted by the
 * Action: a comment is **followed by a change** when a commit after it, in
 * the pull request, changed a line within 3 lines of the one it is on, in
 * the same file. A proxy: it says the code there changed, not that the
 * comment was right.
 */
export interface CommentOutcomes {
  /** Followed by a change someone made. */
  changed: number;
  /** Followed by a change the reviewer's own commit made (a committable suggestion applied): not in `changed`. */
  applied: number;
  unchanged: number;
  /**
   * Not known: the commit it was made on is no longer the pull request's
   * (a rebase or a force-push), GitHub no longer places it on a line, its
   * file's diff was too large to read, or there were more to look at than
   * the Action reads in one run.
   */
  unknown: number;
}

/** What followed a local review run's findings: as `CommentOutcomes`, from the commit the pull request had when it ran. */
export interface FindingOutcomes {
  changed: number;
  unchanged: number;
  /** Not known, as for a comment; and on the server, the findings that name no file and line. */
  unknown: number;
}

/**
 * The pull request's local review runs whose findings point somewhere,
 * for the Action to say what followed them (`run_outcomes`): where they
 * point and when each ran. Nothing a finding says.
 */
export interface FindingsToCheck {
  runs: {
    /** What the run is called in `run_outcomes`. */
    key: string;
    /** When it ran. Null when not known: its findings are then not known either. */
    at: string | null;
    locations: FindingAt[];
  }[];
}

/**
 * What a hosted review bot costs, as an admin entered it: by the seat each
 * month, or by the pull request. Never guessed: a bot with none has a cost
 * that is not known.
 */
export interface ReviewPrice {
  /** The bot's login, as GitHub names it: `coderabbitai[bot]`. */
  login: string;
  per: "seat_month" | "pull_request";
  /** In US dollars, for one seat for a month, or one pull request. */
  usd: number;
  /** How many seats, for a price by the seat. 1 when not said. */
  seats?: number | null;
  /** When the price was entered: it applies to every pull request shown, whenever it was opened. */
  since: string;
}

/** Who a row of `ReviewValueRow` is. */
export type ReviewValueReviewer =
  | { kind: "bot"; login: string }
  | { kind: "local"; command: string; effort: string | null }
  | { kind: "people" };

/**
 * What one reviewer did over the pull requests of a filter, and what it
 * cost: a hosted bot, a local review command at one effort, or all people.
 * Rows are never added up: a bot and a local run often find the same thing.
 */
export interface ReviewValueRow {
  reviewer: ReviewValueReviewer;
  /** Pull requests it reviewed. */
  pulls: number;
  /** Comments on the diff that start a thread, or findings. */
  items: number;
  /** Whether `items` is known: false for a command none of whose runs' findings could be counted. */
  items_known: boolean;
  /** Of `items`, those followed by a change (see `CommentOutcomes`). */
  changed: number;
  /** Of `items`, those followed by a change the bot made itself. Not in `changed`; 0 but for bots. */
  applied_suggestions: number;
  unchanged: number;
  /** Not known: an Action before 0.7.0, a finding with no file and line, a line GitHub dropped. */
  unknown: number;
  /** Rounds that followed its feedback alone, over the pull requests whose rounds are known. Null for local runs. */
  rounds_alone: number | null;
  /** Of `pulls`, those whose rounds are known: `rounds_alone` is over these. Null for local runs. */
  pulls_with_rounds_known: number | null;
  /** What it cost over `pulls`. Null when not known: a bot with no price, people, a run in the cloud. */
  cost_usd: number | null;
  cost_per_reviewed_pull_usd: number | null;
  /** A price by the seat, spread over every pull request opened in each month it reviewed one, in all repositories. Null otherwise. */
  cost_per_month_pull_usd: number | null;
  /** `cost_usd` over the changes that followed (`changed` and `applied_suggestions`). Null when either is not known or there is none. */
  cost_per_change_usd: number | null;
  /** The cost is a floor: a local run's is what its subagents cost, without the main thread's own tokens. */
  cost_is_floor: boolean;
  /** Fewer pull requests than the comparison takes (`MIN_N`): too few to rank it by. */
  too_few: boolean;
  /** For a bot with a price: when it was entered. */
  price_since: string | null;
}

/** Hours from opening to merging, of merged pull requests: those a bot reviewed and the others. */
export interface MergeHours {
  pulls: number;
  /** The median. Null with none. */
  median_hours: number | null;
}

/**
 * A review of a pull request, or a comment on it: who made it, when, on
 * which line, and where it is on GitHub. Never what it says.
 */
export interface PullFeedback {
  /** A review, a comment on a line of the diff, or one in the conversation. */
  kind: "review" | "inline" | "conversation";
  /** Its page on GitHub. */
  url: string | null;
  /** GitHub login of who made it. */
  author: string;
  bot: boolean;
  at: string;
  /** A review's outcome: `approved`, `changes_requested`, `commented` or `dismissed`. */
  state?: string | null;
  /** The file and line a comment on the diff is about. */
  path?: string | null;
  line?: number | null;
  /** A comment on the diff that answers another. */
  reply?: boolean;
}

/** Lines an agent wrote, by which agent and model. */
export interface LinesBy {
  /** The agent: `claude-code`, `cursor`, `grok`, `codex`, `opencode`. */
  tool: string;
  /** Null if the model is not known. */
  model: string | null;
  lines: number;
}

/**
 * Which of a pull request's lines agents wrote. Only tracked lines count
 * (not blank, not punctuation only), and only agents whose sessions were
 * uploaded with line hashes: everything else counts as not an agent's, so
 * the agent figures are a floor.
 */
export interface PullAttribution {
  /** Shell hooks in matched Codex sessions, counted once per session. */
  shell_capture?: { starts: number; missing_ends: number; recovered: number };
  /** As first reported (when it was opened, if the Action ran then). */
  first: { lines: number; agent_lines: number };
  /** Whether the first report was made when it was opened. */
  from_open: boolean;
  /** As last reported. */
  now: { lines: number; agent_lines: number; by: LinesBy[] };
  /** The agent lines at first report, and how many are still there now. */
  by: (LinesBy & { surviving: number })[];
  /**
   * Set when a cloud agent worked on the pull request. Absent on reports
   * stored before this was recorded.
   */
  cloud?: PullCloud | null;
}

/**
 * A pull request a cloud agent worked on: its commits are made as the agent
 * (`Claude <noreply@anthropic.com>`, `Cursor Agent <cursoragent@cursor.com>`),
 * or its branch is one a cloud session ran on.
 */
export interface PullCloud {
  /** The agents recognised by their commits or branch: `claude-code`, `cursor`. */
  agents: string[];
  /**
   * Cloud sessions uploaded for this repository and branch. With none, the
   * agent's lines cannot be told apart and count as not an agent's.
   */
  sessions: number;
}

/**
 * What was spent on a pull request: all of what the sessions that
 * contributed lines to it cost, whether or not those lines are still in it.
 * A session is charged to the pull requests it contributed lines to, split
 * between them by the lines it contributed to each at any time, at its
 * opening or in a later push; a line in several counts in the one that had
 * it first (merged first, or of those open, opened first; one closed without
 * merging last), so a later one is charged for what is new in it. Review taking
 * lines out does not lower it.
 * Having lines in a pull request is what makes a session pay for it,
 * whatever branch it began on: a session of an agent that names one branch
 * for all of it, or none, counts whole, so other work it did is charged
 * here too. Where the agent says which branch each turn ran on (Claude
 * Code), what was spent on the pull request's branch and on the one it is
 * based on counts, what was spent on turns that name no branch is shared
 * out by lines, and what was spent on other branches does not count; a pull
 * request on whose own branch such a session spent nothing is charged its
 * share of the whole session by lines, where that is more. It is the cost of
 * those sessions and not of the pull request's whole making: lines that are
 * not put down to a session carry none.
 */
export interface PullCost {
  /** Everything spent on it, review rounds included: the sum of what its sessions are charged here. Null when none of them has a cost figure, or there are none. */
  usd: number | null;
  /** Whether any of those charges is of a cost that is estimated, wholly or in part, or of a session whose split with other pull requests is unsure (see `sessions_unshared`). */
  estimated: boolean;
  /** Sessions that contributed lines to it, now or once, and how many of those have no cost figure or were deleted: `usd` is then a floor. */
  sessions: number;
  sessions_without_cost: number;
  /** How many of them have a cost that leaves requests out (to models without a known price): `usd` is then a floor too. */
  sessions_with_cost_partial: number;
  /**
   * How many of them have lines in several pull requests, in one of which
   * they were kept before which lines they are was: the same ones, perhaps,
   * counted in each. `usd` is then an estimate, until those are matched again.
   */
  sessions_unshared: number;
  /**
   * How many of those have such lines in a pull request that cannot be
   * matched again (see `matchable`): only a new report of it by the Action
   * says which lines they are.
   */
  sessions_unshared_for_good: number;
  /**
   * How many of those without a cost here have one, whose charge is not
   * known yet: after an upgrade the server charges the sessions it held to
   * their pull requests, and until it has, what one is charged here cannot
   * be said. Counted among `sessions_without_cost`.
   */
  sessions_uncounted: number;
  /**
   * What an agent line of it cost: `usd` for what the lines it has now of
   * the sessions charged count as, a line that is in several pull requests
   * counting in the one that had it first. Null when it has none of theirs now,
   * or none that is new in it. A
   * floor when one of those has a cost that leaves requests out.
   */
  per_agent_line_usd: number | null;
  /**
   * What its first version cost: what the sessions with lines among those it
   * was opened with are charged here, all of it. Never more than `usd`: a
   * session that only pushed review fixes is in that and not in this. There
   * when none of those lines is left too. Null on one not reported from the
   * moment it was opened, or last matched before its sessions of then were
   * kept.
   */
  opened_usd: number | null;
  /** Whether a session with lines among those has no cost figure, or one that leaves requests out: `opened_usd` is then a floor. */
  opened_is_floor: boolean;
  /** Whether any of that cost is an estimate, or of a session that is unshared (see `sessions_unshared`). */
  opened_estimated: boolean;
  /** How many of the agent lines it was opened with are still in it, whoever's session wrote them. Null where `opened_usd` is. */
  opened_surviving_lines: number | null;
  /**
   * What an agent line that survived review cost: `opened_usd` for each of
   * them still there, a line it was opened with together with other pull
   * requests counting in part, as its cost does, wherever it survived. Of
   * the sessions with a cost only. Review taking lines out raises it, and
   * lowers no cost. Null when none of those survived in this one.
   */
  per_surviving_line_usd: number | null;
  /** Whether a session with a cost among those leaves requests out: `per_surviving_line_usd` is then a floor. */
  per_surviving_line_is_floor: boolean;
}

/**
 * The review runs (`/code-review` and the like) of a pull request's
 * sessions, before and during review: those of the sessions matched to it,
 * those of a session in its repository that name its number, and those of
 * a session in its repository on its branch that name none (Codex's
 * `/review` never names one), a review-only session too. A run that names another pull request is that
 * one's. Each run counts once. Shown beside the reviews on GitHub, and
 * never added to them.
 */
export interface LocalReviews {
  runs: number;
  /** Of `runs`, those that ran in the cloud (`/ultrareview`, `/code-review ultra`). */
  cloud: number;
  /** Runs by the effort they were given (`xhigh`, `high`); a run given none, or one that is no effort, is in no entry. */
  by_effort: Record<string, number>;
  /** Findings reported, of the runs whose number of them is known. Null when none is. */
  findings: number | null;
  /**
   * What the runs' subagents cost: a floor, without the main thread's own
   * tokens, and already in the sessions' cost (not on top of it). Null when
   * none has a cost; a cloud run's is not known.
   */
  cost_usd: number | null;
  /**
   * Matched sessions that are deleted, from a collector that did not count
   * review runs, or Codex sessions whose rollout was not there to read:
   * theirs are not known.
   */
  sessions_unknown: number;
  /**
   * The most other pull requests a matched session that has a run naming
   * none is matched to: such a run is counted on each of them that was
   * not yet merged or closed when it ran. 0 when none.
   */
  shared_with: number;
  /** Each run, oldest first: the order the pull request was reviewed in. On a pull request's own page only. */
  each?: LocalReviewRun[];
}

/** One review run of a pull request's sessions (see `LocalReviews`), and the session it ran in. */
export interface LocalReviewRun {
  /** What it is called in a report's `run_outcomes`: the same for the same run in every pull request it is counted in. */
  key: string;
  at: string | null;
  /** What was run: "code-review", "ultrareview". */
  command: string;
  effort: string | null;
  /** Where the review itself ran. */
  ran: NonNullable<ReviewRun["ran"]>;
  /** "skill" (the agent ran it), "slash_command" (a person typed it) or "codex_review" (Codex's `/review`). */
  via: NonNullable<ReviewRun["via"]>;
  /** How it went. One that was refused before it began ("denied", "rejected") is not counted and not here. */
  status: NonNullable<ReviewRun["status"]>;
  /** What Codex's `/review` was pointed at: "base_branch", "uncommitted_changes", "commit", "custom". "other_repository" for a run that named a pull request of another repository. Null for the others. */
  target: string | null;
  /** False for a run that names no pull request, counted here because its session is matched to this one or is on its branch. */
  names_pull: boolean;
  subagents: number;
  /** What its subagents cost: a floor. Null when not known, as for a run in the cloud. */
  cost_usd: number | null;
  findings: number | null;
  /**
   * What followed its findings, as the Action last said; those that name
   * no file and line are not known. Null when how many it found is not
   * known.
   */
  outcomes: FindingOutcomes | null;
  machine_id: string;
  source: string;
  session_id: string;
}

/**
 * What one reviewer of a pull request did on GitHub: anyone in its reviews
 * and comments but its author. Counted from the reviews and comments that
 * are kept (`feedback`), so on a pull request with more than are kept, from
 * the latest.
 */
export interface PullReviewer {
  /** Login on GitHub. */
  author: string;
  /** As the Action reported it. */
  bot: boolean;
  /** Reviews submitted. */
  reviews: number;
  /** Of those, asking for changes. */
  changes_requested: number;
  /**
   * Comments on the diff that start a thread. Those that answer another are
   * `replies`: a bot that answers each of the author's replies has found no
   * more for it.
   */
  inline: number;
  /** Comments on the diff that answer another. */
  replies: number;
  /** Comments in the conversation. */
  conversation: number;
  /** The first and the last of any of these. */
  first_at: string;
  last_at: string;
}

/** Someone whose feedback a round of review followed. A login is a bot when anything of its is. */
export interface RoundAuthor {
  /** Login on GitHub. */
  author: string;
  bot: boolean;
}

/**
 * Who reviewed a pull request, and whose feedback its rounds of review
 * followed. Worked out on the server when a report is stored, from its
 * reviews and comments and from what the report says of its rounds: the
 * rounds are the Action's own, by the times of the commits.
 *
 * A round is review feedback followed by a new commit, as `review_rounds`
 * counts them: a review that comments or asks for changes, or a comment on
 * the diff, from anyone but the author. When the split is known its three
 * numbers add up to `review_rounds`.
 */
export interface ReviewSplit extends ReviewRounds {
  /** Bots first, then people; in each, most reviews and comments first, then by login. */
  reviewers: PullReviewer[];
  /**
   * What the author did in the same reviews and comments, counted the same
   * way: answers, not review, and so no reviewer's row. Null when nothing
   * kept is the author's.
   */
  author: PullReviewer | null;
  /** For each round, oldest first, whose feedback it followed, by login. Null when `rounds` is. */
  round_authors: RoundAuthor[][] | null;
}

/** The rounds of a pull request by whose feedback they followed: what a list has of its `ReviewSplit`. */
export interface ReviewRounds {
  /**
   * Rounds by whose feedback came before the commit: only bots', only
   * people's, or some of each. Null when it is not known (`unknown` says why).
   */
  rounds: { bots: number; people: number; both: number } | null;
  /**
   * Why the rounds are not known:
   * - `action_did_not_say`: its last report was from an Action before
   *   0.4.0, which counts the rounds and does not say whose feedback each
   *   followed. (One that counted no round is known to have none.)
   * - `not_kept`: its last report was from an Action that says, and nothing
   *   of what it said is kept: the report went to a server from before
   *   this was kept, was the one `backfill` makes up of how the pull
   *   request began. Its next report says. Or the pull request has more
   *   than a report may name (300 rounds, 50 logins in one, 2,000 in
   *   all): the Action then names none, in any report.
   * Null when `rounds` is known.
   */
  unknown: "action_did_not_say" | "not_kept" | null;
}

/**
 * What one review bot did over the pull requests of a filter, or what all
 * the people who reviewed them did together. To review is to submit a
 * review or to comment on the diff: one who only commented in the
 * conversation of a pull request has no part in it here.
 */
export interface ReviewerSummary {
  /** The bot's login. Null for the one row of all people. */
  author: string | null;
  /** Pull requests it reviewed, or has a round in. */
  pulls: number;
  /** Sums of what `PullReviewer` counts in each of those it reviewed. */
  reviews: number;
  changes_requested: number;
  inline: number;
  replies: number;
  conversation: number;
  /**
   * Rounds that followed its feedback and no one else's. For the people's
   * row: rounds that followed only people's.
   */
  rounds_alone: number;
  /**
   * Rounds that followed its feedback and someone else's, another bot's or
   * a person's. For the people's row: rounds that followed people's and a
   * bot's.
   */
  rounds_shared: number;
  /** Of `pulls`, those whose rounds are known (`ReviewSplit.rounds`): the two figures above are over these. */
  pulls_with_rounds_known: number;
}

export interface PullRow {
  repo: string;
  number: number;
  title: string | null;
  url: string | null;
  author: string;
  state: "open" | "merged" | "closed";
  created_at: string | null;
  merged_at: string | null;
  /** The event of the first report: `opened` if the Action saw it from the start. */
  first_event: string;
  commits: number;
  reviews: number;
  changes_requested: number;
  review_comments: number;
  bot_review_comments: number;
  review_rounds: number;
  /**
   * Whose feedback its rounds followed. Null while it is not worked out
   * from the pull request's last report: on one stored before this was,
   * or whose last report a server from before this stored, or worked out
   * by another version's rule, until the server has gone through it (when
   * it starts, and every hour). Its page (`PullDetail`) has who reviewed
   * it and who each round followed too.
   */
  review_split: ReviewRounds | null;
  files_without_diff: number;
  attribution: PullAttribution;
  /** Null on a pull request last reported before its sessions were kept. */
  cost: PullCost | null;
  /** Null when no session is matched to it and none names it. */
  local_reviews: LocalReviews | null;
  /** When the Action last reported it. */
  updated_at: string;
  /**
   * When its lines were last matched against the sessions held: at its last
   * report, or later if they were matched again since.
   */
  matched_at: string | null;
  /**
   * Of a merged one, what later commits did to its agent lines by 30 days
   * after merging, or 7 if 30 are not read yet; null before 7 days are read.
   * Left out by a server from before this.
   */
  later?: { age: "7d" | "30d"; reverted: boolean; fix_commits: number; likely_fix_commits: number } | null;
  /** Of a merged one, what CI said of the commit it was merged as, as `PullCi.state`; null when not read. Left out by a server from before this. */
  merge_ci_state?: CiState | null;
  /**
   * Whether its lines can be matched again without a new report. Not so for
   * one last reported before what it is matched by was kept.
   */
  matchable: boolean;
  /**
   * The version of the Sessionly Action that last reported it (`0.2.0`).
   * Null when that report named none, was not from the Action, or named a
   * version this server cannot read.
   */
  reporter_version: string | null;
  /**
   * This pull request was last reported by an older Action. A report from
   * another client is not, and neither is one whose reporter was present
   * but did not fit, nor a `sessionly-action` version this server cannot
   * read. A report that named no one still is.
   */
  reporter_older: boolean;
}

/** A pull request's lines matched again against the sessions held now. */
export interface PullMatch {
  attribution: PullAttribution;
  matched_at: string;
}

/** Several pull requests matched again, some at a time. */
export interface PullMatches {
  /** Matched by this request. */
  matched: number;
  /** Could not be matched by this request, and still among the remaining. */
  failed: number;
  /** Still to be matched: ask again with the same `started` until there are none. */
  remaining: number;
  /** Left as they were: only a new report from the Action can match them. */
  needs_report: number;
  /** When the first request of the run was made; later ones send it back. */
  started: string;
}

/** A file of a pull request: the tracked lines it adds, and how many an agent wrote. */
export interface PullFile {
  path: string;
  lines: number;
  agent_lines: number;
}

/**
 * A session that contributed lines to a pull request: ones it has now, or
 * ones review has taken out since. What is known of the session is null once
 * it has been deleted.
 */
export interface PullSession {
  machine_id: string;
  source: string;
  session_id: string;
  /** Lines of the pull request, as last reported, put down to this session. None when review took them all out. */
  lines: number;
  /** Lines it contributed to the pull request at any time: those, the ones it was opened with, and ones of a push between that are gone since. What its cost is split by. */
  contributed_lines: number;
  /** Line hashes the session uploaded: the lines of it that could be matched to any pull request. Null once it has been deleted, or while they are still to be counted after an upgrade. */
  hashed_lines: number | null;
  /**
   * What it is charged in this pull request: all of what it spent, or its
   * share of that by `contributed_lines` when it contributed to other pull
   * requests too (a line in several counting in the one that had it first). Of a
   * session whose turns name their branches (Claude Code), that is what it
   * spent on the pull request's branch and on the one it is based on, or
   * its share of all of it by lines where it spent nothing on the pull
   * request's own branch and that is more. It does not shrink when
   * lines are taken out. Null where the session has no cost figure, or has
   * been deleted, or is `uncounted`.
   */
  cost_share_usd: number | null;
  /**
   * It has a cost, and what it is charged here is not known yet: after an
   * upgrade the server charges the sessions it held to their pull requests,
   * and has not come to this one.
   */
  uncounted: boolean;
  /**
   * It contributed to other pull requests too, and in one of them which
   * lines they are was not kept: the same ones, perhaps, counted in each.
   * Its share here is then an estimate (see `PullCost.sessions_unshared`).
   */
  unshared: boolean;
  /**
   * Whether CI was red at the first head of the pull request that had one of
   * its lines (the push its lines arrived with). Null while that head's CI
   * is not known (pending, none, or from an Action before 0.5.0), or the
   * session has no lines in it now. Left out by a server from before this.
   */
  red_on_arrival?: boolean | null;
  session:
    | (Pick<
        SessionRow,
        "owner_email" | "runtime" | "title" | "started_at" | "active_ms" | "cost_usd" | "cost_source" | "primary_model" | "prompts"
      > & {
        /** Requests its cost leaves out, as `SessionRow`'s: its cost is then a floor. Left out by a server from before this. */
        unpriced_requests?: number;
      })
    | null;
}

/**
 * A session's lines in a pull request at one point in its history: which
 * session, and how many of the pull request's lines were put down to it.
 * No line hashes.
 */
export interface PullHistorySession {
  machine_id: string;
  source: string;
  session_id: string;
  lines: number;
}

/**
 * A session named in a change between two reports. `session` is what is
 * known of it now, and null once it has been deleted.
 */
export interface PullHistoryNamedSession extends PullHistorySession {
  session: PullSession["session"] | null;
}

/** A session still matched, whose line count changed. `lines` is the count now. */
export interface PullHistorySessionChange extends PullHistoryNamedSession {
  lines_before: number;
}

/**
 * What changed between one report and the one before it. The first report
 * kept has nothing before it: the before-fields and `reason` are null, and
 * the session lists are empty.
 */
export interface PullHistoryChange {
  lines_before: number | null;
  agent_lines_before: number | null;
  commits_before: number | null;
  /** Sessions matched now that were not before, with their lines. */
  sessions_added: PullHistoryNamedSession[];
  /** Sessions matched before that no longer are. */
  sessions_gone: PullHistoryNamedSession[];
  sessions_changed: PullHistorySessionChange[];
  /**
   * Why the figures moved, in a few words, chosen in this order: new
   * commits (`2 new commits`); fewer commits (`2 commits removed`); sessions
   * uploaded since (`1 session uploaded since: +17 agent lines`); sessions
   * no longer matched; a newer Action (`Action 0.2.0, was 0.1.0`, or
   * `Action 0.2.0` when the one before named no version); a session whose
   * line count changed (`1 session's lines changed: +1 agent lines`);
   * otherwise `matched again, nothing new`. Null on the first report.
   */
  reason: string | null;
}

/**
 * The figures a pull request had at one report, or when it was matched
 * again. Newest first on the page. At most 50 are kept.
 */
export interface PullHistory {
  /** When the figures were worked out. */
  at: string;
  /**
   * What prompted the report: `opened`, `settled` (again, a while after it
   * was opened), `synchronize`, `review`, `closed`, `manual`, or `match`
   * when the lines were matched again on the server.
   */
  event: string;
  commits: number;
  lines: number;
  agent_lines: number;
  /** The sessions matched then, and how many lines of the pull request each had. */
  sessions: PullHistorySession[];
  /**
   * The Action's version on the report that produced these figures. A later
   * report that names a newer one, and moves nothing else, is a later row.
   */
  reporter_version: string | null;
  change: PullHistoryChange;
}

/**
 * A merged pull request's agent lines counted again on the branch it was
 * merged into, 7 or 30 days after: the first count at or after that age.
 * Once made it is kept as it is.
 */
export interface PullAfterMerge {
  checkpoint: "7d" | "30d";
  /** The agent lines it was merged with, of the sessions whose lines are kept. */
  agent_lines: number;
  /** How many of them were in the same files on that branch. */
  surviving: number;
  /** When they were counted, and how long after merging that was: the age, or more. */
  at: string;
  age_seconds: number;
}

/** A merged pull request the Action is asked to count again (`GET /prs/due`). */
export interface PullDue {
  number: number;
  /** The branch it was merged into. */
  base_ref: string | null;
  /** The ages it has reached and has no count for. */
  checkpoints: ("7d" | "30d")[];
  /** The files its agent lines are in: the ones to read on that branch. */
  paths: string[];
}

/** What counting again takes (`PUT /prs/after-merge`): those files as they are on the branch now, as hashes. */
export interface PullAfterMergeReport {
  repo: string;
  number: number;
  /**
   * The ages the files were read for: the ones `GET /prs/due` named. Only
   * these are kept, so an age reached between the reading and the sending is
   * not counted from files read before it.
   */
  checkpoints: ("7d" | "30d")[];
  /** Every path asked for. A file that is gone has no hashes. */
  files: FileHashes[];
}

/**
 * One pull request, with what the list leaves out. `files`, `sessions` and
 * `feedback` are null on a pull request last reported before they were kept.
 */
export interface PullDetail extends PullRow {
  draft: boolean;
  head_ref: string | null;
  base_ref: string | null;
  closed_at: string | null;
  /** Files with tracked lines, most lines first. */
  files: PullFile[] | null;
  /** Most lines first. */
  sessions: PullSession[] | null;
  /** Oldest first. */
  feedback: PullFeedback[] | null;
  /**
   * With its reviewers, the author's own row, and who each round followed.
   * Always there: where none is stored of its last report, it is worked
   * out as the page is read. (Null only from a server from before this.)
   */
  review_split: ReviewSplit | null;
  /** How many there are on GitHub: more than `feedback` has when only the latest were kept. */
  feedback_total: number | null;
  /**
   * The repository's most recent report from the Action, or that named no
   * reporter, is from an older Action, and none from the last 30 days came
   * from the current Action or a newer one. A pull request another client
   * reported is skipped, including one whose reporter did not fit, and so
   * is one stored before a report said who sent it. A repository with no
   * such report is not old.
   */
  repo_reporter_older: boolean;
  /**
   * The version that most recent report named. Null when it named none, or
   * when the repository has no such report. The repository notice quotes
   * this, not this pull request's version.
   */
  repo_reporter_version: string | null;
  /** The version of the Action this server knows as current. */
  reporter_current: string;
  /**
   * What followed each reviewer's comments on the diff, by login, as its
   * last report said. Null when it did not say (an Action before 0.7.0).
   */
  review_outcomes: Record<string, CommentOutcomes> | null;
  /** Earlier figures, newest first, each with what changed against the one before it. */
  history: PullHistory[];
  /** Its agent lines 7 and 30 days after merging, the earlier first: those counted so far. */
  after_merge: PullAfterMerge[];
  /**
   * What later commits on the base branch did to its lines, on the merge
   * clock. Null for one not merged; left out by a server from before this.
   */
  outcomes?: PullOutcomes | null;
  /**
   * Each head commit it was reported at, oldest first (at most 100 are
   * kept), with what CI said of it. Left out by a server from before this.
   */
  heads?: PullHead[];
  /** What CI said of the commit it was merged as; null while not known, or not merged. Left out by a server from before this. */
  merge_ci?: PullCi | null;
  /** The commit it was merged as, as reported; null until an Action of 0.5.0 or later reports it merged, and its CI is then not known. Left out by a server from before this. */
  merge_commit_sha?: string | null;
  /** When that commit was first reported: its CI is asked for in the 7 days from then. Null with no merge commit known. Left out by a server from before this. */
  merge_known_at?: string | null;
}

/**
 * What CI said of a commit, from its check runs and commit statuses:
 * `failure` when any failed (timed out too), `success` when all that ran
 * came out well (neutral counts as well; skipped does not count at all),
 * `pending` while any is still running or waiting, `none` when there is
 * nothing to go by (no checks and no statuses, or every one cancelled).
 * Sessionly's own workflow runs and the checks its `ci-ignore` names are
 * left out first. `unknown` is
 * only served, never sent or kept: a head no run has read yet (the Action
 * reads no CI, or may not), which is not running and not aged into `none`.
 */
export type CiState = "pending" | "success" | "failure" | "none" | "unknown";

/** What the Action read of one commit's CI (`PullReport.ci`, `PullCiReport`). No check names unless asked for. */
export interface CiReport {
  sha: string;
  state: CiState;
  /** How many checks and statuses failed, how many there were, and how many were cancelled (not counted either way). */
  failed: number;
  total: number;
  cancelled: number;
  /**
   * The names of the failed checks (check run names and status contexts), at
   * most 20 of at most 100 characters: only with the Action's
   * `ci-check-names: true`, off by default, as names can carry the names of
   * clients, environments or systems.
   */
  failed_checks?: string[];
}

/** What CI said of a commit, as kept: the counts are null while nothing was said of it (`unknown`). */
export interface PullCi {
  state: CiState;
  failed: number | null;
  total: number | null;
  cancelled: number | null;
  /** When the Action last said; null while it never did. */
  checked_at: string | null;
  failed_checks?: string[];
}

/** A head commit a pull request was reported at, and what CI said of it. */
export interface PullHead {
  sha: string;
  /** When a report first named it. */
  first_reported_at: string;
  ci: PullCi;
}

/** `GET /prs/ci/due?repo=`: commits whose CI the Action is to read. No hashes. */
export interface PullCiDue {
  /** Heads whose CI is still pending, reported in the last 7 days: oldest first, 50 at most. */
  heads: { number: number; sha: string }[];
  /** The commits merged pull requests with agent lines were merged as, whose CI is not known yet, with the branch each was merged into: oldest merged first, 50 at most. */
  merges: { number: number; sha: string; base_ref: string | null }[];
}

/** `PUT /prs/ci`: what CI said of heads and merge commits. Only commits the server knows are kept; at most 100 of each. */
export interface PullCiReport {
  repo: string;
  heads: (CiReport & { number: number })[];
  merges: (CiReport & { number: number })[];
}

/** `PUT /prs/ci` answers how many of each were kept. */
export interface PullCiStored {
  heads: number;
  merges: number;
}

/** The ages outcomes are counted at, after merging (or, for a session, after it ended). */
export type OutcomeAge = "1d" | "7d" | "30d";

/** What a later commit is to a pull request's lines. */
export type OutcomeKind = "revert" | "fix" | "rework";

/**
 * A later commit on the base branch that removed or changed a merged pull
 * request's lines. The pull request's lines it removed are split over its
 * sessions as their lines are matched now, so the split follows matching.
 */
export interface PullOutcomeCommit {
  sha: string;
  url: string | null;
  kind: OutcomeKind;
  /**
   * Why it is that kind: `revert_sha` (its message names the commit the
   * pull request was merged as; a revert of one of its other commits comes
   * as `revert_pull`), `revert_pull` (its pull request says it reverts this one), `revert_bulk` (a revert subject, and
   * at least half the agents' lines still there went), and the fix signals
   * `fix_message`, `fix_conventional`, `fix_branch`, `fix_pr_title`, `bug_issue`.
   */
  signals: string[];
  /**
   * When it landed on the branch: the committer date of the branch's own
   * (first-parent) commit that brought it in, never before the pull request
   * was last read up to. Read by time (no tips), its own committer date.
   */
  landed_at: string;
  /** The pull request it was merged with, if any. */
  by_pull: number | null;
  /** Lines of the pull request it removed, the agents' or not. */
  lines: number;
  /** Of those, the agents' (shared copies split). */
  agent_lines: number;
  /**
   * It removed at least 2 of the agents' lines that are not common: what
   * makes it count. One that does not is listed and counted nowhere.
   */
  counted: boolean;
  /** A fix where at least half of what it removed was the agents'. */
  likely: boolean;
  /** A revert that a later commit reverted in turn (`Reapply "…"`): when. */
  relanded_at: string | null;
  /** Its agent lines by session. */
  sessions: { machine_id: string; source: string; session_id: string; lines: number }[];
}

/** One age of a merged pull request's outcomes. */
export interface PullOutcomeWindow {
  /** The age has passed and the branch was read up to it. */
  reached: boolean;
  /** Reverted by then, and not relanded by then. */
  reverted: boolean;
  revert_commits: number;
  agent_lines_reverted: number;
  /** "Changed by a fix": mostly the fix was of something else. */
  fix_commits: number;
  likely_fix_commits: number;
  agent_lines_fixed: number;
  rework_commits: number;
  agent_lines_reworked: number;
}

/** What later commits did to a merged pull request's lines (`PullDetail.outcomes`). */
export interface PullOutcomes {
  /** How far the base branch has been read for it; null while it never was. */
  scanned_until: string | null;
  windows: Record<OutcomeAge, PullOutcomeWindow>;
  /** Oldest first. */
  commits: PullOutcomeCommit[];
}

/** A merged pull request whose later commits are to be read (`GET /prs/outcomes/due`). */
export interface OutcomesDuePull {
  number: number;
  merged_at: string;
  /** The commit it was merged as, when a report said: later commits are those after it. */
  merge_commit_sha: string | null;
  /** Read already up to here: commits that landed after this are wanted. */
  since: string;
  /**
   * Read up to here: every later commit of it reachable from one of these
   * commits was sent already. Null when not known (never read, read by an
   * Action that sent none, or cleared): then it is read by time from `since`.
   * Left out by a server from before this.
   */
  tips?: string[] | null;
  /** The files its lines are in, and those later commits moved them to. */
  paths: string[];
}

/** One base branch's due pull requests: read its history from `since` to `until`. */
export interface OutcomesDueBranch {
  base_ref: string;
  since: string;
  until: string;
  pulls: OutcomesDuePull[];
}

/** `GET /prs/outcomes/due`. No line hashes: the Action sends the commits' own, and the server compares. */
export interface OutcomesDue {
  branches: OutcomesDueBranch[];
}

/** One later commit as the Action read it, in the files the server named (and where they moved). */
export interface OutcomeCommitReport {
  sha: string;
  /** Not sent by the Action since 0.5.0, and not used: the server makes the link from the repository and the SHA. */
  url?: string | null;
  /**
   * When it became reachable from the branch: the committer date of the
   * branch's own (first-parent) commit that brought it in (a merge commit's
   * for a merged branch's commits); for a pull request read from its tips,
   * later than its `since`. Read by time (no tips): the commit's own
   * committer date.
   */
  landed_at: string;
  /** The pull requests it belongs to (`/commits/{sha}/pulls`). */
  pulls: number[];
  /**
   * The due pull requests it is a later commit of, and new to: after their
   * merge commit in the history and, for one read from its tips, not
   * reachable from them. Only for those named `found` in
   * `PullOutcomesReport.pulls`; a commit not named so is not walked for one.
   */
  after?: number[];
  /** What its message and pull request say: ids only, never their text. */
  signals: string[];
  /** The commits its message says it reverts, and the pull requests its pull request says it does. */
  reverts: { shas: string[]; pulls: number[] };
  /**
   * It reverts a revert: lines it adds are put back, and the SHAs it names
   * and its subject revert nothing. Its pull request saying it reverts one
   * (`reverts.pulls`) still does.
   */
  reapply?: boolean;
  /** Tracked lines it removed in all its files, less those it moved; null when it was not read whole. */
  removed_total?: number | null;
  /** Its removed and added lines, as hashes, as often as they are there; lines it moved are in neither. */
  files: { path: string; removed: string[]; added: string[] }[];
  /** Lines it moved out of one of those files into another. */
  moves?: { from: string; to: string; hashes: string[] }[];
}

/** `PUT /prs/outcomes`: one base branch's later commits, oldest first, as git walks them. */
export interface PullOutcomesReport {
  repo: string;
  base_ref: string;
  /** The commit the branch was read at. */
  tip?: string | null;
  /** Read up to here: commits that landed by then are all in `commits` (of these and earlier reports). */
  scanned_until: string;
  /** The due pull requests read for. */
  pulls: {
    number: number;
    merge_commit_sha?: string | null;
    /** `after` names every commit to be walked for it: its merge commit is in the history, or it was read from its tips. */
    found: boolean;
    /**
     * The `tips` the due answer gave for it. When given and not the ones
     * kept now, another run moved it meanwhile: this report leaves it as it
     * is. Left out: not checked (an Action from before this).
     */
    from?: string[] | null;
    /** Read up to here with this report (see `OutcomesDuePull.tips`); left out or null, none are known. */
    tips?: string[] | null;
    /**
     * The files it was read in: the `paths` the due answer gave for it. When
     * its sessions have lines in another now (one matched meanwhile), this
     * report says nothing of that file and leaves it as it is. Left out: not
     * checked.
     */
    paths?: string[];
  }[];
  commits: OutcomeCommitReport[];
  /**
   * Pull requests merged into `base_ref` whose later commits cannot be read:
   * the branch is gone. They are not asked for again, and count nowhere.
   */
  gone?: number[];
  /**
   * Pull requests merged into `base_ref` that this run could not read: the
   * branch is not in the checkout, or its reading failed. They are asked
   * for after the others from then on, as if read now.
   */
  unread?: number[];
}

/** What `PUT /prs/outcomes` answers: the later commits kept, by pull request. */
export interface PullOutcomesStored {
  stored: { number: number; sha: string; kind: OutcomeKind }[];
  scanned_until: string;
}

/**
 * Merged pull requests' outcomes at one age, summed (merge clock). Commit,
 * pull request and session counts count once in each group whose lines they
 * changed, and once in the total: a commit by its repository and SHA,
 * however many pull requests it changed. Lines are split, so they add up.
 */
export interface PullOutcomesAt {
  /**
   * Merged pull requests with agent lines in the group that have reached the
   * age and were read up to it, and of how many: all of them whose later
   * commits can be read (a base branch that is not gone, merged since they
   * are read or read anyway), reached or not. The other counts are of those
   * reached only.
   */
  pulls_reached: number;
  pulls_total: number;
  /** The group's agent lines in the pull requests reached. */
  agent_lines: number;
  pulls_reverted: number;
  revert_commits: number;
  agent_lines_reverted: number;
  fix_commits: number;
  likely_fix_commits: number;
  agent_lines_fixed: number;
  /** Sessions whose lines a fix changed. */
  sessions_fixed: number;
  /** Pull requests a fix changed the group's lines of, and of which a likely fix (`likely`). Left out by a server from before this. */
  pulls_fixed?: number;
  pulls_likely_fixed?: number;
  rework_commits: number;
  agent_lines_reworked: number;
  /**
   * Fix and rework commits counted by the group's share of the lines each
   * changed (a commit that changed 1 of the group's lines and 19 of
   * another's counts 0.05 here): they add up across groups to the total,
   * which `fix_commits` and `rework_commits` (a commit once in each group
   * it touched) do not. For rates.
   */
  fix_commits_split?: number;
  rework_commits_split?: number;
  /** In the total, asked with `single`: pull requests of this age left out for having lines of more than one group. */
  pulls_mixed?: number;
}

export type PullOutcomesBy = "tool" | "model" | "user" | "repo" | "day";

/**
 * What CI said of merged pull requests' pushes and merges, summed: no age,
 * each is one moment. A head or a pull request counts once in each group
 * whose sessions had lines in the pull request, and once in the total; a
 * session once in its group. A commit with no CI to go by (`none`), or not
 * known yet, is in no denominator. CI failing is linked, not caused: tests
 * are flaky and systems go down.
 */
export interface PullOutcomesCi {
  /** Heads whose CI came out one way or the other, and of those the red ones (red pushes). */
  heads_with_ci: number;
  heads_failed: number;
  /** Sessions whose lines arrived at a head with CI known, and of those the ones where it was red (red on arrival). */
  sessions_with_ci: number;
  red_on_arrival_sessions: number;
  /**
   * The same of pull requests: those with a session whose lines arrived
   * where CI was known, and of those the ones where any such session's was
   * red. Sessions of one pull request go together, so this is the share to
   * compare. Left out by a server from before this.
   */
  pulls_arrival_known?: number;
  pulls_red_on_arrival?: number;
  /** In the total, asked with `single`: pull requests of the period left out for having lines of more than one group. */
  pulls_mixed?: number;
  /** Pull requests whose merge commit's CI is known, and of those the ones where the base branch went red. */
  pulls_merge_known: number;
  pulls_merge_failed: number;
  /** Merged pull requests whose merge commit's CI is not known: not read yet, pending, or none to go by. */
  pulls_ci_unknown: number;
}

export interface PullOutcomesGroup {
  key: string;
  outcomes_1d: PullOutcomesAt;
  outcomes_7d: PullOutcomesAt;
  outcomes_30d: PullOutcomesAt;
  /** Left out by a server from before this. */
  ci?: PullOutcomesCi;
}

/** `GET /prs/outcomes/summary?by=`. */
export interface PullOutcomesSummary {
  /** Most agent lines first; days oldest first. */
  groups: PullOutcomesGroup[];
  total: Omit<PullOutcomesGroup, "key">;
  /** Asked with `cohort`: when the pull requests of each age were merged, from (none: from the first) to before. */
  cohorts?: Record<OutcomeAge, { from: string | null; to: string }> | null;
  /** When the figures were made, and by which server version: for a figure that is shown elsewhere. */
  generated_at?: string;
  server_version?: string;
}

export interface PullList {
  /** Most recently created first. */
  pulls: PullRow[];
  total: number;
}

/**
 * Pull requests an agent and model had lines in, summed. A pull request with
 * lines from two models counts under both.
 */
export interface PullsByModel extends LinesBy {
  /** Pull requests it has lines in, as last reported; `lines` are those lines. */
  pulls: number;
  /**
   * Its lines in pull requests when they were opened. Only pull requests
   * reported from the moment they were opened count here: for the others
   * there is nothing to compare the end with.
   */
  opened_lines: number;
  /** Of `opened_lines`, still in the pull request at last report. */
  surviving: number;
  review_rounds: number;
  changes_requested: number;
  review_comments: number;
  bot_review_comments: number;
  /** Local review runs (see `LocalReviews`), over the `local_reviews_pulls` of its pull requests where they are known. */
  local_reviews: number;
  local_reviews_pulls: number;
}

export interface PullSummary {
  /** Most lines first. */
  by_model: PullsByModel[];
  /**
   * Who reviewed these pull requests on GitHub: one row for each bot, most
   * comments on the diff first, and after them one row for all people
   * together. Only those that reviewed at least one (a review, or a comment
   * on the diff), or that a round of one followed.
   */
  by_reviewer: ReviewerSummary[];
  /**
   * What each reviewer's comments or findings led to, and what it cost:
   * each bot, each local review command at each effort, then all people.
   */
  review_value: ReviewValueRow[];
  /** Hours from opening to merging: of those a bot reviewed, and of the others. */
  merge_hours: { bot_reviewed: MergeHours; not_bot_reviewed: MergeHours };
  /**
   * Pull requests in the filter that `by_reviewer` leaves out, as who
   * reviewed them is not worked out yet (`PullRow.review_split` is null):
   * the rows are then of the others only.
   */
  reviewers_pending: number;
  /**
   * Repositories that have a pull request in the filter and report with an
   * older Action: the most recent report from the Action, or that named no
   * reporter, is old, and none from the last 30 days came from the current
   * Action or a newer one.
   */
  older_actions: string[];
  total: {
    pulls: number;
    /** Pull requests with at least one agent line. */
    pulls_with_agent_lines: number;
    /** Tracked lines the pull requests add, as last reported, and how many an agent wrote. */
    lines: number;
    agent_lines: number;
    /** Pull requests reported from the moment they were opened. */
    pulls_from_open: number;
    /** Agent lines those had when opened, and how many are still there. */
    opened_agent_lines: number;
    agent_lines_surviving: number;
    /** Pull requests a cloud agent worked on, and how many of those have no session. */
    cloud_pulls: number;
    cloud_pulls_without_session: number;
    /**
     * What was spent on these pull requests (see `PullCost`): the sum of
     * theirs. Null when none has a cost. Those closed unmerged are in no
     * figure of cost here unless only they are asked for: what was spent on
     * them did not get merged.
     */
    cost_usd: number | null;
    cost_estimated: boolean;
    /**
     * Pull requests whose cost is a floor or not known: some session of
     * theirs has no cost figure or one that leaves requests out, or they
     * have agent lines and were last reported before their sessions were
     * kept. `cost_usd` is then a floor.
     */
    pulls_with_cost_missing: number;
    /** Pull requests closed without merging that have a cost, and are left out of the figures here. */
    pulls_closed_with_cost: number;
    /**
     * The agent lines that survived review of the pull requests reported from
     * the moment they were opened that have a cost, each counted once: a line
     * opened in several of them is one line between them, wherever it
     * survived (`agent_lines_surviving` counts it in each). To two decimals:
     * a line in a pull request left out of these counts only in part.
     */
    agent_lines_surviving_once: number;
    /**
     * Over those pull requests: what the agent lines they were opened with
     * cost (`opened_usd`), for each line `agent_lines_surviving_once` counts.
     * Null when none did.
     */
    per_surviving_line_usd: number | null;
    /** Whether the cost of a session of those lines leaves requests out. */
    per_surviving_line_is_floor: boolean;
    /** Whether any of what those lines cost is an estimate. */
    per_surviving_line_estimated: boolean;
  };
}

/**
 * What an organisation sets for every repository's Action (`GET /prs/policy`,
 * an ee feature): the words of a fix subject, the labels of a bug, and the
 * checks CI counts. A field left null is each repository's own (its
 * workflow's inputs). A server without it answers `{policy: null}`.
 */
export interface ReportingPolicy {
  fix_words: string[] | null;
  bug_labels: string[] | null;
  ci_ignore: string[] | null;
  ci_only: string[] | null;
  updated_at: string;
}

interface McpCounts {
  sessions: number;
  calls: number;
  failed: number;
  not_run: number;
  duration_ms: number | null;
  last_used: string;
}

export interface McpServerRow extends McpCounts {
  server: string;
  people: number | null;
  tools: number;
  by_agent: { source: string; sessions: number; calls: number }[];
}

export interface McpToolRow extends McpCounts {
  tool: string;
}

/**
 * MCP usage by server (`GET /mcp`). `pending_sessions` counts sessions the
 * server has not read the calls of yet, just after an upgrade: they are in
 * none of `servers`.
 */
export interface McpUsage {
  servers: McpServerRow[];
  pending_sessions: number;
}

/**
 * What needs a look in the sessions asked about (`GET /attention`): models
 * that have no price, and spending far above the usual. Each list empty when
 * there is nothing to say.
 */
export interface Attention {
  /** Most requests first. */
  unpriced_models: UnpricedModel[];
  sessions: SpendOutliers<CostlySession>;
  days: SpendOutliers<CostlyDay>;
}

/**
 * A model with requests that have no price: their cost is in no figure. A
 * price is added to the collector's table once its maker publishes one.
 */
export interface UnpricedModel {
  model: string;
  /** Requests with no price. */
  requests: number;
  sessions: number;
  /** The people whose sessions these are. Null for a member, who sees their own only. */
  people: number | null;
  /** When the last session with the model was last going. */
  last_seen: string;
}

/**
 * Sessions, or days, whose cost is far above the usual one: at least
 * `floor_usd`, and at least `times_median` times the median cost of the
 * sessions, or days, with a cost figure. A session with no cost figure is in
 * neither. With one session, or one day, the median is that one and nothing
 * is far above it.
 */
export interface SpendOutliers<T> {
  floor_usd: number;
  times_median: number;
  /** Null when no session has a cost figure. */
  median_usd: number | null;
  /** The larger of `floor_usd` and `times_median` times the median. Null with no median. */
  threshold_usd: number | null;
  /** How many are at the threshold or above it. */
  over: number;
  /** The costliest of them, at most five. */
  top: T[];
}

export interface CostlySession {
  machine_id: string;
  source: string;
  session_id: string;
  owner_email: string;
  title: string | null;
  repo: string | null;
  /** The UTC day it is counted on, as the cost chart has it. */
  day: string;
  cost_usd: number;
  /** The cost is an estimate, or includes one. */
  estimated: boolean;
  /** Some of its requests have no price, so it cost more than this: as `sessions_with_cost_partial` counts a session. */
  partial: boolean;
  files_changed: number;
  /** The cost over the median. */
  times_median: number;
}

export interface CostlyDay {
  /** The UTC day, `2026-11-09`. */
  day: string;
  /** What was spent on it, as the cost per day has it: a session that went on for days has its part on each. */
  cost_usd: number;
  /** The sessions with a cost figure that spent on it. */
  sessions: number;
  /**
   * The sessions counted on it, as choosing it on the cost chart lists them:
   * those that started on it, with a cost figure or not. 0 for a day spent on
   * only by sessions that started before it.
   */
  started: number;
  /** Of the sessions that spent on it, the one that spent the most on it, and what it spent on it. */
  top_session: { machine_id: string; source: string; session_id: string; cost: number };
  /** Some of the day's cost is an estimate. */
  estimated: boolean;
  /** Some of the day's sessions have requests with no price. */
  partial: boolean;
  times_median: number;
}
