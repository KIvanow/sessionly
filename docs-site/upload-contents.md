---
title: What an upload contains
nav_order: 3
parent: Data and privacy
---

# What an upload contains

Nothing is uploaded unless you connect a server (see [Uploading](uploading.md)). You can see
the payload for any session, connected or not:

```sh
sessionly export <session>                     # what would be sent
sessionly export <session> --content previews  # the same, with previews kept
sessionly schema upload                        # its JSON Schema
```

`export` goes by the saved settings (whole commands aside: below). Where `SESSIONLY_CONTENT`, `SESSIONLY_LINE_HASHES` or
`SESSIONLY_OUTCOMES` is set in the environment, as in a [cloud sandbox](cloud-sessions.md), an upload follows those
instead, and `export --content` shows that level. `SESSIONLY_OUTCOMES` also decides whether a
command reads the history at all. With `SESSIONLY_COMMANDS=on` in a cloud sandbox an upload also
carries each shell command whole (see [What commands were doing](command-activity.md#in-a-cloud-session)), and `export` shows
them too: when the server it is connected to reads them, or when it is connected to none.

The payload ([schema/upload.schema.json](https://github.com/KIvanow/sessionly/blob/main/schema/upload.schema.json)) is the session record plus
the latest rewrite measurement, and that measurement as it was 1, 7 and 30 days after the
session ended (`checkpoints`: counts and times, see [Rewrite rate](rewrite-rate.md#at-1-7-and-30-days)),
and what later commits did to the agent's lines by those ages (`outcomes`: counts of reverts,
fixes and rework, how many of its lines a commit read had landed (`lines_landed`), and times, and of those how many another agent's session made, by agent
(`by_agent`); no commit SHA, subject, path or session id, see
[Later commits](rewrite-rate.md#later-commits-reverts-and-fixes)). `sessionly settings --outcomes off`
leaves `outcomes` out of uploads from then on; what a server has of them stays, and so do the
counts on your machine.
Before a record leaves the machine:

- **Paths are made relative** to the repository. The working directory and the repository's
  folder are only shortened to `~/…`. No absolute path under your home directory is sent, but
  as written in a whole shell command of a [cloud session](command-activity.md#in-a-cloud-session)
  that sends them.
- **The working directory and the repository's folder are sent only under the home
  directory.** Anywhere else (a scratch directory in `/tmp`, whose name can hold your user
  name and the repository's folder, or a checkout or worktree in one, or `/srv/web`) the
  working directory is not sent, and the repository's folder is sent by its last name
  (`wt`, `web`): the remote, when there is one, still names the repository. With no remote,
  the name is followed by the first six hex digits of the SHA-256 of the folder's full path
  (`wt-9d1964` for `/tmp/a/wt`), so that two checkouts of one name in two places are two
  repositories, not one. A folder named `~` (`/srv/~`) is always sent that way (`~-0e38c3`),
  remote or not, never as `~`, which reads as the home directory. Stopping a
  repository on your machine still goes by its full path (see
  [Stopping a repository](uploading.md#stopping-a-repository)).
- **A cloud session's are sent as they are** (`/workspace`, `/tmp/notes`, and `~/…` under the
  sandbox's home directory): a sandbox holds nothing of yours, and the server needs where it
  ran to stop it, since an environment's token cannot read what you stopped.
- **Only the repository's files are sent.** A file outside the repository and its worktrees
  (a scratch file in `/tmp`, a plan in Claude Code's scratchpad, a note in `~/Downloads`, your
  own `~/.claude/CLAUDE.md`) is left out of the files, the rewrite figures and the instruction
  files, and the counts of files and lines are of those sent. A tool call that named one is
  sent without its path. A path that goes above the repository on the way
  (`src/../../secret.txt`) is outside it. The line hashes of a file under the home directory
  are sent all the same, by its `~/…` path: it may be a worktree or a clone of the repository
  this machine does not know (removed before a sync saw it, made before worktrees were kept,
  or another agent's), and a server matches them to a pull request by what the path ends in.
  Those of a path from the root of the file system, or one that goes above the home directory,
  are not. A session in no repository is sent with no files, tool call paths, instruction
  files, rewrite figures or line hashes, however its agent named them (`hello.py`), and a home
  directory kept in git is no repository (a cloud sandbox's home directory that is its
  checkout is: it is sent as `~`). A server stores an upload from an earlier
  Sessionly the same way, working directory too (but for a cloud session's, kept as it was
  sent), but for its line hashes under the home
  directory (`~/…`): they are not shown, and are how a worktree's copy of a file is matched to
  a pull request. Those of a path from the root of the file system are not kept. A server reads
  a path that goes above the repository partway (`a/../../x`) as text, not on the disk, as
  outside it, and keeps no file, line hash or rewrite figure of a session in no repository,
  nor a count of files changed or lines, whatever its paths, and whether it lists its files or
  only their counts. What a server
  stored before it did so is made the same once it has started, a few sessions at a time;
  until it has come to a session, what the dashboard shows of it leaves those files out. What
  a server from before it stores while the two run side by side is made the same within the hour.
- **A file in another worktree of the repository is the repository's file:** one an agent
  edited in a worktree of its own (in a scratch directory, `.claude/worktrees/<name>`,
    anywhere) is sent by its path in the repository, as a pull request names it. Which
  worktree a file is in, and of which repository, is noted as each tool's hook event is
  captured, while the worktree surely exists, for the files the tool writes and those a
  shell command changed, and kept in `worktrees/` beside the capture (see
  [Files](files.md)). A session is then sent the same once its worktrees are removed, and
  after the ledger is rebuilt. A session that ran in a worktree removed since has, once the
  ledger is rebuilt, no repository of its own on your machine (or only a folder kept in git
  around where the worktree was): it is sent under the repository kept for it, as its
  checkout, with the remote that checkout has if it is still there, and the branch only if
  one was recorded for it. Each time a sync builds a session it looks too: for what
  read-only tools were given, for sessions captured before this, and for OpenCode, whose
  capture names no files, so that an OpenCode session's worktrees are known only if a sync
  builds it while they exist. A worktree removed before then is not known, and its files,
    outside the repository, are left out, except one in the checkout's `.claude/worktrees`,
    which is inside it. A
  session none of whose paths, read, searched or written, was in a worktree other than its
  repository's checkout is sent as before. A file edited in two worktrees is sent once,
    with what was done in each: its counts, line hashes and rewrite figures add up both. A
  copy in a worktree removed since is measured as the file is in the repository's checkout.
  Where a copy is there, one that was measured as gone is left out, so a file is never
  measured more often than it was changed.
- **The content level is applied** and written into the record's `content` field:

| Level | What is sent |
|---|---|
| `metadata` (default) | Counts, sizes, timings, tool names and skill names, statuses, review runs (command, effort, pull request number, where it ran, subagents, cost, findings count, and the file and line each finding points at), relative file paths, models, tokens, cost (for Claude Code also by branch, and for Claude Code and Codex by day), rewrite figures, later-commit counts (reverts, fixes, rework), git user, remote and branch, the working directory (under the home directory only, as `~/…`) and repository folder (as `~/…` under the home directory, by its last name elsewhere, with a short hash of its path when it has no remote; both as they are for a cloud session), the agent's version and how it was started, its permission modes, and the paths of the repository's instruction files it loaded (`CLAUDE.md`, rules). **No text** from prompts, commands, search patterns, URLs, errors or titles. Includes tool call retry keys (below). |
| `previews` | The above, plus the 200-character previews, prompt hashes and `input_sha256` for tool calls. A preview can contain anything you typed or ran, including secrets. |

**Retry keys** are sent at both levels. To count [retries](dashboard.md#retries),
the collector adds a `retry_key` to each tool call where it can distinguish attempts.
This is the SHA-256 hash in hexadecimal of the exact command text for a shell call,
or of the full JSON input for another tool. When Codex records a script inside
a shell argument list such as `["bash", "-lc", "make"]`, the collector hashes
the exact script text (`make`). For other argument lists the collector hashes
the list as JSON to keep argument boundaries.

Codex and OpenCode can record one patch as several file edits. They share the
whole input hash. Each file edit is kept, and only the first can count as a
retry of the patch. Grok file edits and MCP calls with only an arguments file
have no key. Cursor calls have no key either: Sessionly does not count Cursor's retries. A key adds no command or input text. Equal inputs give equal hashes, and someone with
the hash can check a guess such as a short or common command. Older servers
ignore this optional field when computing figures.

**What a shell command was doing** (`explore`, `test`, `git`…), where [a model on the
machine](command-activity.md) said, is sent at both levels: the names of the activities, how
sure the model was and which model it was. Nothing of the command itself. A server keeps only
that of an answer, and none that does not look like one.

**Whole shell commands are a separate switch, off by default, and only for cloud sessions.**
With `SESSIONLY_COMMANDS=on` in a cloud environment, each shell command of a session there is
sent whole, at either level, to a server that says it names activities. The server does not
keep it. A whole command can contain anything that was run, including file contents and secrets. See [What commands were doing](command-activity.md#in-a-cloud-session).

**Line hashes are a separate switch, off by default.** `sessionly settings --line-hashes on`
adds, per changed file and model, a hash of every line the agent added (the first 8 bytes of
the SHA-256 of the line without the whitespace at its ends; blank lines and lines without a
letter or digit are left out). A server needs them to tell which lines of a pull request an
agent wrote (see [Pull requests](pull-requests.md)). A hash does not give the line back, but a
short or common line can be guessed and checked against it, so treat them as you would the
names of the files.

Each installation has a random `machine_id` (in `~/.sessionly/config.json`, created on first
use). A session is identified by machine id, agent and session id, so uploading it again
replaces the earlier copy. The git name and email in a record are a label taken from git
config, not a verified identity. A session that ran in the cloud has the machine id `cloud`,
a `runtime` block, and as its user the person the platform named.

Fields with a fixed set of values are enums in the schema. A reader maps a value it doesn't
know to `unknown`, and ignores fields it doesn't know.

| Field | Values |
|---|---|
| a tool call's `status` | `ok`, `failed`, `interrupted`, `denied`, `rejected`, `no_result`, `unknown` |
| a prompt's `outcome` | `completed`, `api_error`, `unknown` |
| `cost.source` | `recorded`, `recorded_and_estimated`, `estimated`, `partial_estimate`, `unknown` |
| `content` | `metadata`, `previews`; `local` is the record on your machine, which a server refuses |
| `captured_by` | `hooks`, `transcript` |
| `runtime.kind` | `cloud`, `unknown` |
| a review run's `via` | `skill`, `slash_command`, `codex_review`, `unknown` |
| a review run's `ran` | `local`, `cloud`, `unknown` |
| a review run's `target` | For Codex: `base_branch`, `uncommitted_changes`, `commit`, `custom`. `other_repository` for a run that named a pull request of another repository (which one is not kept) |

An outcome's `scope` is plain text in the schema: `head_and_default` (the branch checked out and
the remote's default branch were read) or `head_only`. A server shows any other value, or none,
as `unknown`.

The agent (`source`) and a tool's name are plain text: `claude-code`, `cursor`, `grok`,
`codex` or `opencode`, and whatever the tool is called. So is a skill's name (`code-review`, or a plugin's
`plugin:name`), which leaves the machine in every content mode, as an MCP tool's name does: a
team's own skills are named by it. A review run's arguments do not: only the effort and a pull
request number parsed from them are sent, never their text, and never the findings themselves,
nor the reply their number is read from. Of a finding reported as a list (`ReportFindings`, or
Codex's own) its file and line are sent: the path relative to the repository, and none at all
for a file outside it. Where there is no such list, the file and line of each finding in the
JSON list of findings the review's reply ends with (as Claude Code's `/code-review` does) are
read from that reply on your machine and sent the same way: path and line only, never a word of
the reply. A reply without such a list sends no places. That is what lets the server say which
findings a later commit followed ([review value](pull-requests.md#review-value))
(see [Review runs](session-record.md#review-runs)).

A background run also asks GitHub, at most once a day, for the address of the newest
release (or asks `SESSIONLY_RELEASE_LATEST`, if that is set). The request carries the binary's
version (as its `User-Agent`) and no account, machine id, or session; GitHub does see the
address the connection comes from. `sessionly settings --update-check off` stops that. The
capture hooks do not ask, and neither does a machine that is not connected to a server or
has automatic sync off.

## MCP and starting context

Every content mode sends [MCP](mcp.md) server and tool names in plain text. From 0.13.0
this includes names resolved for Grok, Cursor and OpenCode. A server name can reveal which
services your team uses. Sessionly omits the remote input summary. The starting context
measurement includes token counts for the first request including your first prompt, cache
reads and the measurement basis. It adds no prompt text.
