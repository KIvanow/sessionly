---
title: Command reference
nav_order: 6
parent: Command line
---

# Command reference

Every command of the `sessionly` binary. `sessionly help <command>` prints the same from the
binary itself, and `sessionly --version` the version.

## Setting up

| Command | |
|---|---|
| `sessionly install` | Add the capture hooks to `~/.claude/settings.json`, to Codex's `hooks.json` where `~/.codex` exists, and the OpenCode plugin where `~/.config/opencode` exists. See [Install](install.md). |
| `sessionly install --project DIR` | Add them to `DIR/.claude/settings.json` instead. |
| `sessionly install --repo [DIR]` | Write the script and hook entries a repository carries for [cloud sessions](cloud-sessions.md), in `DIR` or here. `--checksums FILE` reads the release's `SHA256SUMS` from a file. |
| `sessionly uninstall` | Remove the hooks again. Takes `--project DIR` and `--repo [DIR]` like `install`. |
| `sessionly status` | Whether the hooks are installed, how much is captured, and what is set. When a newer release has been seen, it says so. Takes `--project DIR` and `--repo [DIR]`. |
| `sessionly update` | Move to the newest release. `--check` only says whether there is one; `--version VERSION` names one. See [Install](install.md#updating). |

## Looking at sessions

| Command | |
|---|---|
| `sessionly list` | Sessions, newest first. Filters, and `--limit N` (`-n`, default 30); `--json`. See [List, search and summary](sessions.md). |
| `sessionly summary` | Totals. The same filters, and `--by user` (default), `repo`, `model`, `tool` or `day`; `--json`. |
| `sessionly show <session>` | One session; `--json`. |
| `sessionly outcomes <session>` | The later commits that changed a session's lines: reverts, fixes and rework, and the counts at 1, 7 and 30 days; `--json`. See [Later commits](rewrite-rate.md#later-commits-reverts-and-fixes). |
| `sessionly transcript <session>` | Tokens and cost per model, read from Claude Code's transcript. Takes a session or a path to a transcript file; `--json`. See [Cost and transcripts](cost.md). |
| `sessionly watch` | Print hook events as they arrive. |
| `sessionly sync` | Bring the ledger up to date. `--force` rebuilds every session, not only those that changed. See [The session record](session-record.md). |
| `sessionly model`, `sessionly model install [--from FOLDER]`, `sessionly model remove` | The model that names what each shell command was doing, on this machine. See [What commands were doing](command-activity.md). |
| `sessionly import [SESSION…]` | Bring in sessions the agents still have files for: all of them, or those whose id starts with what is given. `--tool TOOL` (`claude-code`, `cursor`, `grok`, `codex` or `opencode`; may be given more than once) keeps to an agent. See [Past sessions](past-sessions.md). |

The filters of `list` and `summary`: `--repo`, `--user`, `--model`, `--tool`, `--file`,
`--search` (`-s`), `--since`, `--until` and `--min-cost`.

## A server

| Command | |
|---|---|
| `sessionly connect <URL>` | Save a server's address and a token for it. `--token TOKEN` gives the token (or `SESSIONLY_TOKEN`; otherwise it is asked for), `--content metadata\|previews` sets what is sent, `--no-check` saves without asking the server. See [Uploading](uploading.md). |
| `sessionly disconnect` | Stop uploading and forget the token. |
| `sessionly upload` | Send new and changed sessions now. `--dry-run` only counts them. |
| `sessionly exclude [REPO]` | Stop submitting a repository and delete what you already sent from it. With nothing after it, list the repositories you stopped. |
| `sessionly include <REPO>` | Submit a repository again. |
| `sessionly export <session>` | Print what would be uploaded for a session. `--content metadata\|previews` shows that level. See [What an upload contains](upload-contents.md). |
| `sessionly schema [session\|upload]` | Print the JSON Schema of the session record (the default) or of an upload. |
| `sessionly license status`, `sessionly license install <FILE>` | The license of the connected server. See [Editions and license](editions.md). |

## Settings

`sessionly settings` shows what is set. It lists [retry keys](dashboard.md#retries)
separately from line hashes. Retry keys are included at both content levels.
The line hash setting controls only the hashes used for pull request reports.

Options change the settings in `~/.sessionly/config.json` as follows.

| Option | Default | |
|---|---|---|
| `--auto-sync on\|off` | `on` | Whether the hooks bring the ledger up to date and upload by themselves. See [Automatic sync](cli.md#automatic-sync). |
| `--content metadata\|previews` | `metadata` | What an upload contains. See [What an upload contains](upload-contents.md). |
| `--line-hashes on\|off` | `off` | Whether an upload has a hash of each line the agent added, which [pull request](pull-requests.md) figures need. |
| `--shell-edits sure\|all\|off` | `sure` | How much of what shell commands change is counted as the agent's. See [Shell edits](shell-edits.md). |
| `--outcomes on\|off` | `on` | Whether the repositories' history is read for later reverts and fixes of agents' lines, and the counts uploaded. Off, the counts already made stay on this machine, and are not sent. See [Later commits](rewrite-rate.md#later-commits-reverts-and-fixes). |
| `--fix-words a,b,c` | | The words that make a commit subject a fix, each one word, in place of the defaults (see [Later commits](rewrite-rate.md#later-commits-reverts-and-fixes)); `default` for those. Only on this machine: a team's figures add every machine's. |
| `--update-check on\|off` | `on` | Whether a background upload asks once a day if a newer release is out. `status` says when one is, and so do `list` and `summary` in a terminal. See [Install](install.md#updating). |

## What the hooks run

These are run by the agents, not by you:

| Command | |
|---|---|
| `sessionly capture` | What every hook runs: it reads one event and stores it. It never prints and always exits 0, whatever follows it. See [Raw capture](raw-capture.md). |
| `sessionly auto` | The [automatic sync](cli.md#automatic-sync), which `capture` starts in the background. |
| `sessionly turn start`, `sessionly turn end` | What `.sessionly/hook.sh codex start` and `end` run in a [Codex cloud task](codex-cloud-tasks.md). Anywhere else they do nothing. |

## Environment variables

| Variable | |
|---|---|
| `SESSIONLY_HOME` | Where Sessionly keeps its files, in place of `~/.sessionly`. See [Files and settings](files.md). |
| `SESSIONLY_TOKEN` | The token for `connect`. With `SESSIONLY_URL`, a server to upload to where none is saved. |
| `SESSIONLY_URL` | With `SESSIONLY_TOKEN`, the server to upload to where none is saved. Not written to the settings. |
| `SESSIONLY_CONTENT` | `metadata` or `previews`: what uploads contain, in place of the saved setting. |
| `SESSIONLY_LINE_HASHES` | `on` or `off`: whether uploads have line hashes, in place of the saved setting. |
| `SESSIONLY_OUTCOMES` | `on` or `off`: whether history is read for later reverts and fixes, and the counts uploaded, in place of the saved setting. |
| `SESSIONLY_COMMANDS` | `on` or `off`: in a cloud session, whether each shell command is sent whole to a server that names what it was doing and does not keep it. Off by default, and never on a person's own machine. See [What commands were doing](command-activity.md#in-a-cloud-session). |
| `SESSIONLY_NO_AUTO` | Set to anything, the hooks start no automatic sync. |
| `SESSIONLY_RELEASE_BASE` | Where `update`, `install --repo` and `model install` download releases from, in place of this project's GitHub releases. |
| `SESSIONLY_MODEL_BASE` | Where `model install` downloads the model's files from, in place of its Hugging Face repository. They must be the files this release names. |
| `SESSIONLY_RELEASE_LATEST` | Where `update`, and the daily check, ask for the newest version. |
| `SSL_CERT_FILE` | A file of root certificates (PEM) to trust for the server, in place of the built-in ones. |
| `CLAUDE_CONFIG_DIR` | Where Claude Code's transcripts are looked for (`projects/` under it), in place of `~/.claude`. The hooks are written to `~/.claude/settings.json` all the same. |
| `CODEX_HOME` | Codex's folder, in place of `~/.codex`: its sessions and its `hooks.json`. |
| `GROK_HOME` | Grok's folder, in place of `~/.grok`. |
| `OPENCODE_DB` | OpenCode's database, in place of `opencode.db` in `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`. A path that is not absolute is under that folder, as OpenCode reads it. |
| `XDG_DATA_HOME` | Where OpenCode's database is looked for when `OPENCODE_DB` is not set. |
| `XDG_CONFIG_HOME` | Where OpenCode's config is looked for (`opencode/` under it), in place of `~/.config`. The plugin is written there when that directory exists. On Linux, also where the Cursor editor's database is looked for (`Cursor/User/globalStorage/state.vscdb` under it), for chats' names. |

The six that name a server and what is sent to it are meant for a
[cloud environment](cloud-sessions.md), and are followed by `upload`, `exclude`, `include` and
the automatic sync. `settings` shows what applies, these variables
included, and names the variable where one sets a value over the saved one. `export` and
`status` show the saved settings, but for `SESSIONLY_COMMANDS`, which is only ever set in the
environment: they show that it is on, and `export` shows the whole commands it would send
(asking the server named, as an upload does).
`SESSIONLY_OUTCOMES` also decides whether the history is read, by every command that brings the
ledger up to date first (`sync`, `list`, `show`, `export`, …).
