---
title: The session record
nav_order: 1
parent: Data and privacy
---

# The session record

`sessionly sync` builds one record per session from two sources: the captured hook events
(prompts, tool calls, files, subagents, errors) and the transcript (tokens, cost, models, git
branch). Records are stored in `~/.sessionly/ledger.db` (SQLite).

Claude Code deletes old transcripts, so after each read Sessionly saves what it needs from one
(cost, usage, models, branch, the session's name) under `~/.sessionly/transcript-facts/`. The ledger itself is
derived data: delete it and `sessionly sync --force` rebuilds it from the raw capture and those
saved facts. A normal sync never removes a session; `--force` also drops sessions whose raw
capture has been deleted. (The one exception: the thread of a Codex subagent that was first
taken for a session of its own goes once it is part of the session that started it.) An agent
that was opened and closed again, with nothing asked, no tool run and no cost, is not a
session and is left out. A session is rebuilt when its capture, its transcript or a subagent
transcript grows, or when Sessionly or its price table changes.

The record is the contract between this binary and any server it later uploads to. Its JSON
Schema is [schema/session.schema.json](https://github.com/KIvanow/sessionly/blob/main/schema/session.schema.json), generated from the Rust
types by `sessionly schema`; a test fails if the checked-in file is stale.

## What the record holds

The record holds metadata and short previews, not full content:

- **Prompts:** SHA-256, length and the first 200 characters.
- **Tool calls:** tool, status, duration, file path, SHA-256 of the input, size of the output,
  and a one-line summary (the shell command, search pattern or URL, cut to 200 characters).
  The optional `retry_key` hashes the exact shell command or the whole input for
  another tool, before shortening it for the record. See [Retries](dashboard.md#retries).
  A failed call also keeps the first 200 characters of its error, which for a shell command is
  the start of its output (for a command of Codex's, the end of it).
  A shell command may also have an `activity`: what a model said it was doing (`labels`, null
  when it was not sure enough to say, or did not read the command), how sure it was (`confidence`) and which model it was.
  See [What commands were doing](command-activity.md).
  In a cloud sandbox whose environment has `SESSIONLY_COMMANDS=on`, and only there, the record
  also keeps each shell command whole (`command`), for the server to read.
- **Files:** absolute path, read and write counts, lines added and removed.
- **Skills:** a `Skill` call keeps the skill's name (`code-review`, `plugin:name`), not its
  arguments. The agent writes that field: what is in it is kept only when it has the shape
  of a name (letters, digits, `_ - : .`, at most 100 characters).
- **Review runs** (`reviews`): see [below](#review-runs).
- **Title:** what the session is called, where the agent's own files say. `sessionly list`
  shows it in place of the first prompt, and the dashboard as the session's name. It is text
  like a preview: an upload at the default `metadata` level leaves it out.

  | Agent | Where the name comes from |
  |---|---|
  | Claude Code | The transcript: the name given with `/rename` or as the session started, else the one Claude Code gave it. The latest counts. Kept when the transcript is deleted. |
  | Codex | `session_index.jsonl` in Codex's folder: the thread's latest name. |
  | Cursor | The editor's database (`User/globalStorage/state.vscdb` in Cursor's settings folder), read without writing to it: the chat's name. Only that one value is read. A rename there is picked up at the next sync. The name is kept under `transcript-facts/`, so a chat deleted there keeps the one it had, also when the ledger is built again. |
  | Grok | Its session summary: the generated title, else the summary itself. |
  | OpenCode | The session's title. |
- Full prompts, file contents and successful command output stay in the raw capture.

The previews and paths are still sensitive: a command can contain a token, a path contains a
user name. The local record keeps them; what may leave the machine is decided separately (see
[What an upload contains](upload-contents.md)).

## Review runs

`reviews` lists each time a review command ran in a session, and `counts.reviews` how many.
A record without `counts.reviews` is from a Sessionly that did not count them, or is a Codex
session whose rollout was not there to read: not known, which is not none.

In Claude Code the commands are `/code-review`, `/review`, `/security-review` and
`/ultrareview` (a plugin's `anything:code-review` too). A run starts in one of three ways:

- the agent calls the `Skill` tool with one of them (`via: skill`),
- you type it (`via: slash_command`), or
- Claude Code runs its own command, `/ultrareview`.

A plugin's command whose name has a dot in it (`my.plugin:code-review`) is counted where Claude
Code names it: the `Skill` call, the hooks' record of a typed command, and the notice of a
fork. Where only the typed text is there to read, as in a transcript imported without hooks,
it is not: a file's name ends that way.

In Cursor and Grok a run is the command typed as a prompt (`/code-review #41`, `via:
slash_command`), on a machine or in Cursor's cloud. A prompt that opens with a path which
ends in a command's name (`/home/ann/notes.md:review`) is no command; nor, there, is a
plugin's command whose name has a dot in it, since a file's name ends that way. Cursor's
commands, and Grok's `/code-review`, run in the session's own thread: such a run has when it
ran and a pull request number, its findings where the reply says how many (seldom, in
practice), and no cost or subagents of its own. Grok's `/review` hands the review to a
reviewer subagent: that run also has the subagent, its cost and how long it took. The agent
choosing to review without the command being typed is not seen, even where it starts a
reviewer subagent: that subagent is the session's, and no review run.

In Codex it is `/review` (`via: codex_review`): the rollout says when review mode was entered
and left. Such a run has no effort and no pull request number. It has a `target`, the kind
of change it was pointed at (`base_branch`, `uncommitted_changes`, `commit` or `custom`; the
branch's name is not kept), the exact number of findings the reviewer returned, and as its
cost what the reviewer's thread spent, at API list prices like the rest of a Codex session.

Each run has:

- `command`, as written.
- `effort`: the first argument, when it is `low`, `medium`, `high`, `xhigh`, `max` or `ultra`.
  For a command typed without one, the effort Claude Code says it reused ("Reusing high
  effort, the level you typed last time"), where the transcript is there to say so.
- `pull_number`: a pull request number among the arguments: `#528` or a pull request's URL
  anywhere in them, a bare `621` only as the first or second argument. A number further on
  is a number in a sentence ("the last 3 commits") and is not taken for one, nor is one in
  a path (`/work/pull/42/diff.rs`). A URL of a pull request in a repository of another
  name than the session's gives none: that number is not one of this repository's. The
  run then has `target: other_repository`, so it is not taken for one that named no pull
  request. This holds where the session's own repository is known; where it is not (no
  clone, or one with no origin), the number is kept.
- `ran`: `cloud` for `/ultrareview` and for any review command given the effort `ultra`
  (`/code-review ultra`, `/security-review ultra`), else `local`.
- `agent_id`, when a subagent ran it.
- `status` and `duration_ms`: from the start to the end of the last of its subagents. A
  typed command went as its turn did: `failed` where the turn failed, and in Cursor and
  Grok `no_result` where it has no end (still running, or interrupted). In Claude Code a
  typed command forks and its own turn does not end, so only a failure is told. A Codex
  review that was never left has no duration, and one left with nothing returned was
  `interrupted`. Nor has a review whose fork has no end on record a duration. A typed command and a `Skill` call it led to are one run where the call is the
  first thing done in the turn; a call made after other work is the agent reviewing again.
- `subagents` and `estimated_cost_usd`: the subagents that did the review. That is the one a
  review skill forks to run in, or, where none is known, those started from the same thread
  before your next prompt, with the subagents they started in turn. A review that ran
  inside another review's subagent has its own subagents, cost and findings, which are not
  the outer one's too.
- `findings`: how many it reported, where that can be told: from a list it reports
  (`ReportFindings` calls that went through, or Codex's own), or else from the reply that ends the review, when that
  reply is a JSON list of findings or has one in it (the last fenced `json` block of objects
  that each have a `file` or `path` and a `line`, as `/code-review` ends with: the list wins
  over the words before it), or
  its first lines say how many it found, kept or has
  ("15 findings, most severe first", "I reviewed PR #50 and found 4 issues", "no
  findings"). The reply is read on your machine and only the number (and, for `locations`
  below, each place's file and line) is kept. It is the reply
  of the subagent a Claude Code review ran in. For one typed there that forked none, it is
  what the command printed when it ended, or else the last thing said in its turn. In
  Cursor and Grok it is the last thing said in the turn, except for Grok's `/review`, where
  it is what its reviewers' last replies say, added up (one reviewer for each pull request of
  a stack), and not known if any of them does not say. A reply that words its result
  another way, names two different numbers, or says there are none of one kind only ("no
  blocking bugs", "no bugs that crash anything"), has none (`null`), which is not zero.

- `locations`: where its findings point, as a `{path, line}` for each one with a file and a
  line, in the order they point. Never what a finding says. They come from the list the
  findings were reported as, when there was one that says so (`ReportFindings` calls that went
  through, or Codex's own), which always wins. Where a review did not report such a list, they
  are read on your machine from the JSON list of findings its reply ends with, as Claude Code's
  `/code-review` does: the same reply the number of findings is read from (above), and in it
  the last fenced `json` block whose entries each have a `file` (or `path`) and a `line`. An
  empty list is none (a finding may quote one). A list's `file` is the repository's, as a
  reported list's is, and a place it has twice is kept once. A reply without such a list keeps
  no places, whatever its words name (`src/a.ts:12` may be a finding, a caller of one, or what
  was checked and found fine, and a wrong place is worse than none), so its findings show a
  dash for **followed by a change**. Cursor's and Grok's replies have places only where they
  have such a list. At most 500 a run. Uploaded, the path is relative to the repository, and a
  finding in a file outside it is left out. Not there when neither says: where they point is
  then not known.

Nothing else of the arguments is kept: no free text, no path. A run is the same record in
every content mode.

Known limits:

- A review started with a prompt in words ("review this branch with medium effort") runs as
  plain subagents and leaves no command: it is not counted.
- Whether you typed the command or the agent chose the skill is told only where the transcript
  or the hooks show a typed command. Both are a review that ran.
- The cost of a run is its subagents' only, without the main thread's own tokens: a floor. It
  is already part of the session's cost.
- A review in the cloud is billed apart: its cost is not known (`null`).
- A team's own review skill under another name is not counted.
- A typed command's fork is known from the transcript, which is read for a session captured
  by the hooks too. Where the transcript is gone before it was read, the hooks alone do not
  say which subagent the command forked, and it is found by time.
- A transcript copied into a resumed session (`--fork-session`) may count the earlier runs in
  both sessions.
- A record built by a Sessionly that did not count review runs has none (`counts.reviews` is
  missing, which a server shows as "not known"). After an update, the next `sessionly sync`
  imports again the sessions that were imported before; `sessionly import` brings in the rest
  from their transcripts.

## Limits to know about

- Sessions from before the hooks were installed are not in the ledger until you run
  `sessionly import` (see [Past sessions](past-sessions.md)).
- If the hooks were installed partway through a session and it hasn't been imported, its record
  says so (`captured_from_start: false`): prompts, tools and files cover the captured part, cost
  covers the whole session.
- Files count as changed through the agent's file tools when the call succeeded. A session's
  count of failed tool calls has those that failed, not those that were interrupted, denied
  or declined.
- File changes made by shell commands (`sed`, `git apply`, generators) are attributed as far
  as they are sure to be the agent's; a long command's are mostly not (see
  [Shell edits](shell-edits.md)). In a [session in the cloud](cloud-sessions.md) all of what
  each shell command changed is counted.
- User name and email come from git config at sync time. They are a label, not verified identity.

## Starting context

`starting_context.input_tokens` counts the main thread's first request with usage, including
the system prompt, tool definitions, instructions, memory, attachments and your first prompt.
It includes cache reads (`cache_read_tokens`) and writes. Resuming keeps the original
figure. A fork or copy may include earlier history. Sessionly cannot detect that.

The basis is `first_request` for direct measurements. Grok's `after_first_request` estimate
also includes the first output and records zero for unknown cache reads. Missing measurements
stay unknown. See [MCP usage](mcp.md) for the naming of remote tools.
