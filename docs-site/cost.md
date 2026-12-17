---
title: Cost and transcripts
nav_order: 5
parent: Command line
---

# Cost and transcripts

## How cost is calculated

Where a session's cost comes from depends on the agent:

- **Claude Code:** its own recorded total, combined with an estimate from the tokens. The rest
  of this section is how.
- **Grok:** Grok's own cost figure.
- **Codex:** an estimate, its tokens at OpenAI's API list prices and not what a ChatGPT plan
  bills (see [Codex](codex.md)).
- **Cursor:** an estimate at API list prices, for the turns the hooks saw (see
  [Cursor and Grok](cursor-and-grok.md)).
- **OpenCode:** its own figure when a message recorded one, and an estimate from the tokens
  when that figure is 0 (see [OpenCode](opencode.md)).

Claude Code records its own cost total in the transcript, but only for one run of a session
(from the last start or resume until the total was last written). Sessionly combines that with
its own estimate from the token counts:

- **Inside the recorded run:** Claude Code's total, or our estimate if that is higher.
- **Before or after it** (earlier runs of a resumed session, or activity since the total was
  written): our estimate.
- **No recorded total** (session still running, or it crashed): estimate only, labelled as such.

The record says which of these a cost is, in `cost.source`: `recorded`,
`recorded_and_estimated`, `estimated`, or `partial_estimate` when some requests had no price
(see below). `list` and `summary` mark any cost that is or includes an estimate with `~`.

Every agent's estimates use the published API list prices in
[`pricing.rs`](https://github.com/KIvanow/sessionly/blob/main/crates/sessionly/src/pricing.rs):
Anthropic's, OpenAI's and those of Cursor's own models. For Claude Code, each API response is
counted once, with its
final token counts, even when it appears in several transcript files. A request made in fast
mode costs twice the usual, and a write to the cache 1.25 times the input price (kept five
minutes) or twice (kept an hour). Requests to a model that isn't in the price table are left
out of an estimate and counted in `unpriced_requests`, so an incomplete total is visible as
such. (Inside a recorded run they need no estimate: Claude Code's total covers them.) A session
none of whose requests could be priced has no cost figure, not a cost of $0.00. A response that
used no tokens cost $0.00 on a model with a price, and is priced so: a session (or subagent)
whose responses all used none has a cost of $0.00. On a model with no price it is not counted
either way, neither priced nor left out.

The dashboard shows a cost that leaves requests out as a floor: "at least ~$6.52". The
session's page names the models without a price. A total, a group or an average that includes
such a session reads "at least" too: the cost at the top of the Overview has "at least" above
it, and so do where that cost went and what a session cost in all beside its share of a pull
request. A server keeps no cost for a partial estimate that priced
nothing, which older collectors sent as $0.00, and clears it from the sessions it already holds.

**By branch.** Claude Code writes the branch that was checked out on every row of the
transcript, so the record also says how much of the cost was spent on each branch
(`cost.by_branch`): the total, shared out as the estimates of the responses made on each
branch are. A server uses it to count for a pull request what was spent on its branch and on
the one it is based on, and not what the session spent on others, where the branches
account for its lines
(see [Pull requests](pull-requests.md#how-to-read-it)). It is branch names and amounts,
nothing else, and it is left out for a session in the cloud, whose sandbox holds one branch,
and for a session whose transcript was gone before a version that keeps this read it. Other
agents record one branch for a session, or none.

**By day.** Claude Code and Codex write when each response was made, so the record also says
how much of the cost was spent on each day, UTC (`cost.by_day`): the total, shared out as the
estimates of the responses made on each day are, as by branch. A response that says no time
is put on the day the session started. A server uses it to put a session that went on for
days on each day it spent money on, and not all on the day it started (see
[Dashboard](dashboard.md)). It is days and amounts, nothing else. It is left out for
OpenCode, Cursor and Grok sessions, and for a session whose transcript was gone before a
version that keeps this read it: a server puts all of such a session's cost on the day it
started.

The table has Anthropic's models from the Claude 4 models on, OpenAI's models at their API list
prices (for [Codex](codex.md)), and Cursor's Composer models. A model's name is read without
what a provider adds to it (`anthropic.` in front, a date or `[1m]` behind). How each agent's
sessions get their cost is in [Agents](agents.md).

How close is it? On one machine with 97 transcripts, the estimate for a recorded run equalled
Claude Code's total to the cent in about a third of the sessions and was lower in most of the
rest: 23% of recorded spend ($536 of $2,359) does not appear in any transcript. Each session
reports its part of that as `untracked_usd` (the recorded total less the estimate for the same
run), and we have not yet identified what it is. An estimate without a recorded
total is therefore a lower bound.

## Reading a transcript

`sessionly transcript <session>` reads Claude Code's transcript directly: tokens and cost per
model, for the main thread and each subagent. It also accepts a path to a
transcript file, and works for any past session, including ones from before Sessionly was
installed. Transcripts are looked for under `~/.claude/projects`, or under
`$CLAUDE_CONFIG_DIR/projects`.

```
Session    5233c02a-28f3-4e87-9fc8-d43379292252
Time       2026-11-13 13:00:05Z → 13:00:28Z (22s)
Context    branch HEAD, Claude Code 2.1.302, via sdk-cli
Cost       $0.20 (recorded by Claude Code)

Main thread
  model                   reqs     input    output  cache read cache write  est. cost
  claude-opus-5-5            6        12       630      130.7K       12.8K      $0.14

Subagent aab436e5 (general-purpose): Echo hello from subagent
  model                   reqs     input    output  cache read cache write  est. cost
  claude-opus-5-5            2         4       106       24.5K       11.3K      $0.06
```
