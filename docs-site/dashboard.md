---
title: Dashboard
nav_order: 3
parent: Server
---

# Dashboard

On a server of your own it opens without signing in, as its admin (see
[Server](server.md#nobody-signs-in)). On the hosted service you sign in with Google or GitHub,
or with a token. An admin sees the whole team; a member sees their own sessions. The dashboard has the website's look,
light or dark as the system is, and serves the same two typefaces itself, from
`apps/web/public/fonts/`.

## Pages

- **Overview:** total cost (with cost per session and per active hour, both over the sessions
  that have a cost figure, and the hour over those of them with active time recorded: the
  cost and the time of the same sessions; when none has a cost figure, the cost and the cost
  per session are a dash and there is no cost per hour; and, once the
  [Action](pull-requests.md) reports pull requests, where it went: **merged or open pull
  requests**, **closed without merging**, and **not in a pull request**, which is sessions
  whose work has not reached a pull request yet: exploration, abandoned branches, work whose
  pull request is not open yet, and what a Claude Code session spent on other branches than
  its pull requests' and the ones those are based on. Every dollar is in one of the three, and they add up to the total; see
  [how a pull request is charged](pull-requests.md#how-to-read-it)), sessions, active time,
  prompts, tokens, tool calls and failure rate, files changed, the share of files rewritten
  since and of agent lines kept at 7 days (see [Rewrite rate](rewrite-rate.md#at-1-7-and-30-days));
  cost per day (per week for long ranges, with a table
  view; choosing a column narrows the page to that day or week). A day's cost is what was
  spent on it: a Claude Code or Codex session that went on for days has its part on each day
  it spent money on (see [how cost is calculated](cost.md#how-cost-is-calculated)), and any other session all of it on the day it
  started. A session counts on the day it started, as do its other figures, and choosing a
  column narrows the page to the sessions that started in it: a column can have a cost with no
  session started on it, and the figures of a column chosen are of its sessions, all they cost
  whenever it was spent. The period is of the sessions that started in it too, so one that
  started before it is not in the chart, whatever it spent since; and the same totals by tool (with
  **Compare agents**, to the Compare page), person, repository and model. Sessions that ran in
  no repository (in `~/Downloads`, say) are one row, **no repository**, with no files. A repository's row names the agents and models that worked in
  it, and opens to compare those agents within it and to list the files they changed: which
  agents touched each file, sessions, lines added and removed, how many of the agents' lines
  are still there, and when it was last changed. Under the cost per day,
  [Needs attention](#needs-attention) shows when there is something in it.
- **Sessions:** a searchable, paged list, 50 to a page. A Reviews column appears when a
  session on the page has [review runs](session-record.md#review-runs); `?` is a session
  whose review runs are not known: captured by an older Sessionly, which did not count them,
  or a Codex session whose rollout was not there to read.
- **Versions:** which agents and which versions of them people and machines run, and who is on
  an older one: see [Agent versions](versions.md). An admin and a viewer see the organisation's,
  a member their own machines. It has filters of its own.
- **Compare:** the agents side by side on their sessions: what they cost, how large the work
  was, and how much of what they wrote was kept, each figure with its sample size and none
  below 10 (spend and the mix of sessions are shown at any size). See [Comparing agents](compare.md). An admin and a viewer compare the
  organisation's sessions, a member their own. Its link shows once there are sessions of two
  agents. It has filters of its own, kept in its address.
- **One session:** cost and tokens per model, prompts with how long each took and how it ended,
  how much of what the agent wrote in the whole session was still there 1, 7 and 30 days after
  it ended and is there now, files changed with how much of each survives as last measured,
  tools, what its shell commands were doing where a model said (see [What commands were
  doing](command-activity.md)), its review runs (when, which command, effort, where it ran,
  subagents, their cost, findings), and subagents.
- **Pull requests** (admins and viewers): see [Pull requests](pull-requests.md). Above the
  list, **By model** sums how the agents' lines fared in review; **Later commits** has what
  came of merged ones' agent lines and what CI said, by tool, model, person, repository or day,
  with **Compare two** and **Download CSV** (see [Comparing two groups](pull-requests.md#comparing-two-groups));
  and **Review bots** has a row for each bot that reviewed them and one for all people: pull
  requests, comments on the diff, and the
  [rounds that followed its feedback](pull-requests.md#rounds-by-who-asked), alone or shared;
  **Review value** has what each bot, each review command at each effort and all people led to
  and what each cost, with **Download CSV** (see [Review value](pull-requests.md#review-value)).
- **Team** (admins): add and remove people where they sign in with Google or GitHub, and create
  and revoke tokens for what cannot sign in: a cloud environment, CI, or a machine set up for
  someone; and enter what each hosted review bot costs, for [Review value](pull-requests.md#review-value).
  On a server of your own it also shows the [license](editions.md).
- **Connect:** a token of your own for each of your machines, with the commands to run. For
  admins it also has what to set up for cloud agents and for pull requests.

Period, person, repository, tool and model filters apply to both Overview and Sessions; a
session counts under its most used model. A repository is named in the filters as in the
tables (`acme/web`), with its full name (`github.com/acme/web`) when you point at it. Where two
would read the same (`github.com/acme/web` and `gitlab.com/acme/web`), both are named in full. Some of them are shown only when there is something
to choose:

- the person filter and the totals by person are an admin's: a member has one person to see;
- the tool filter and the totals by tool appear once there are sessions from more than one
  agent;
- a further filter separates sessions from the cloud from those on people's machines, once
  what you can see has both.

Someone signed in to more than one organisation in the same browser gets a switch between them.

## Retries

If an agent runs `cargo test`, it fails, and the same agent runs it again in the
same turn, the second call is a **retry**. It counts even if it succeeds. A success
ends the chain. Running the command again after that starts fresh.

- An **unchanged retry** has no recorded file change between the failure and the retry.
- A **retry after a change** follows a call that added or removed lines or a successful
  file write or edit. For example, the agent may have fixed a test before running it
  again. If that run also fails, the next retry is measured from that failure.

Sessionly checks each agent and subagent separately. A file change by either can
affect the next retry. Where timing is available, a failure must finish before
the next call starts. A command already running in parallel cannot be a retry
of that failure. Otherwise Sessionly uses the recorded order of calls.
A call recorded as denied, rejected, interrupted or unfinished neither
counts as a retry nor opens or closes a chain. A new turn starts fresh. A retry
can be reasonable, for example when a service was temporarily unavailable.

For a shell command the text must match exactly, including whitespace. Changing a
description or timeout makes no difference. For other tools, including MCP tools,
the whole input must match. A read with a different range is a different input.
The comparison uses the input alone. Two different MCP tools given identical
arguments in the same turn by the same agent can therefore match.
See [what an upload contains](upload-contents.md) for how the collector makes the key.

Open **Sessions** and select **Retries** to bring the most unchanged retries to
the top. Select it again to return to the newest sessions. In a session, **Tools**
and **Shell commands** show unchanged retries under **Retried**, with retries after
a change listed separately. A command with several activity labels contributes to
each of those rows and only once to the session total. Codex and OpenCode can
record a patch as several file edits. The retry counts and rate treat them as one
attempt under the first file's tool. All the file changes still count.

**Overview** and **[Compare](compare.md)** give unchanged retries per 100 tool calls.
They divide the total unchanged retries by the number of calls that could be checked,
then multiply by 100. Only calls that succeeded or failed are counted: a denied,
rejected, interrupted or unfinished call can never be a retry, so it would only
lower the rate. A partly counted session contributes only those calls. For
example, 3 unchanged retries across 600 such calls give a rate of 0.50.

A dash means there is no count. After an upgrade the server counts older sessions in
the background. Until it reaches a session, its retries are pending. Once counted,
a zero means the calls checked had no retries of that kind.

- Claude Code, Codex and OpenCode support shell and other tools. A missing input or
  turn identifier can still leave a call out. [OpenCode](opencode.md) records
  changes for a whole turn. Sessionly assigns unmatched changes to the last
  shell command, so an earlier shell edit can go undetected between attempts.
- Grok also supports both. File edits and MCP calls with only an arguments file
  have no key. [Grok records denials as failures](cursor-and-grok.md), so repeating
  a command Grok reported that way can count as a retry.
- Cursor does not reliably record failures, so Sessionly leaves its retries unknown.
- For older collectors the server uses the saved input hash for non-shell tools
  when available. Some older imports kept less detail. For example, two OpenCode
  reads of different ranges of one file can match if only the path was hashed.
  Shell commands need a command key. Older metadata uploads may have no usable
  hashes at all.

## Needs attention

On the Overview, under the cost per day. It is of the whole period with the filters as they
are, as the cost chart is, and of the sessions you may see: an admin's and a viewer's of
everyone's, a member's of their own. When there is nothing in it, it is not shown.

- **Models with no price:** each model with requests that have no price, with how many
  requests, in how many sessions, of how many people (for an admin and a viewer), and when it was last
  used. Those requests are in no cost figure, so the cost shown is lower than what was spent.
  A model whose requests are in a total the agent recorded is not one, unless the session
  says it left requests out of its cost. A price is added to the table in
  [`pricing.rs`](https://github.com/KIvanow/sessionly/blob/main/crates/sessionly/src/pricing.rs)
  once the model's maker publishes one (see Prices in
  [CONTRIBUTING](https://github.com/KIvanow/sessionly/blob/main/CONTRIBUTING.md#prices)); it
  is never guessed.
- **Costly sessions:** a session is listed when it cost at least 10 times the median session
  here, and at least $25. In a team whose sessions cost $3.50 at the median, that is $35 and
  more. The five costliest are shown, each with its files changed and how many times the
  median it is, and a link to the session.
- **Costly days:** a day (UTC) is listed when it cost at least 3 times the median day here, of
  the days with a cost, and at least $100. A day's cost is what was spent on it, as the cost
  per day has it: a session that went on for several days counts its part on each, and is
  among the sessions of each. A day's link narrows the page to it, as choosing it on the chart
  does. A day on which none of those sessions started (all of it was spent by sessions that
  started before) would show no sessions there: its link opens the session that spent the
  most on it instead, and says so.

A session with no cost figure is in neither the medians nor the lists. A cost that is an
estimate is marked `~`, and one with requests that have no price reads "at least" and says
so: it cost more than that, as everywhere on the dashboard (see [Cost](cost.md)). With a single session, or a single day, the median is that one, and nothing is listed.
The same is `GET /attention` in the [API](api.md).

## Stop submitting a repository

Choosing one repository, on Overview or Sessions, offers **Stop submitting**. (A folder that
is no repository is not offered there: `sessionly exclude ~/Downloads` stops it.) After you
confirm, it deletes the sessions you submitted from it and stops further ones; for a folder
that is named by its path, the folders inside it and repositories cloned there are stopped too.
Repositories you stopped are listed there, with **Allow again**. The copies on your machines
stay, and are sent again after that. It is the same list `sessionly exclude` keeps: see
[Uploading](uploading.md#stopping-a-repository).

## What it shows depends on what was uploaded

With the default `metadata` level there is no text: sessions are listed by id and prompts show
only their length. Sessions uploaded with `previews` show titles and the first 200 characters
of each prompt (see [What an upload contains](upload-contents.md)).

## What the browser keeps

Being signed in is kept in the browser's local storage: the token you signed in with, or the
one the server gave when you signed in with Google or GitHub, for each organisation, or when
the dashboard of a server of your own opened (it lasts a week, and the dashboard then gets
another). Signing out removes it. Nothing else is kept, and counting pages (below) keeps nothing at all.

## Page counts

The dashboard counts which of its pages are opened, with PostHog's EU cloud, so
that I can see which parts are used. A count says three things: the page's name (`overview`,
`sessions`, `session`, `versions`, `compare`, `pulls`, `pull`, `team`, `connect`, or `other`), whether the server is
hosted or self-hosted, and an id made up for that one load of the page. It is sent in the form
PostHog takes a page view in, so it also carries the project's public key, a made-up address
built from the page's name (`https://dashboard.sessionly.invalid/sessions`), and two
instructions: to make no profile of a person, and not to look the sender's address up for a
location. Nothing is read from the browser to put in it, and it
never carries the address the dashboard runs at, an organisation, a person, a session, a token
or anything a page shows. Nothing is kept in the browser for it: no cookie, no local storage
and no id that lasts past the page. The sign-in screen counts as `overview`.

The count is written out and sent by the dashboard's own code
([`apps/web/src/telemetry.ts`](https://github.com/KIvanow/sessionly/blob/main/apps/web/src/telemetry.ts),
under a hundred lines), with no analytics library. It goes as a `GET` made with no referrer
and no credentials, so the browser adds no `Origin`, no `Referer` and no cookie: nothing in the
request names where the dashboard runs. A `POST` would not do: Chromium sends the page's origin
with every cross-site `POST`, which for a self-hosted server is a name inside your network.
PostHog's servers see the IP address a count comes from and the browser's standard headers, as
any server does. The
dashboard's Content Security Policy lets it reach only `https://eu.i.posthog.com`, and only
while counting is on. Browsers that send Do Not Track or Global Privacy Control are not counted.

To turn it off on a server of your own, set `SESSIONLY_TELEMETRY=off` (`false`, `0` and `no`
do the same). `DO_NOT_TRACK` set to anything but those does the
same. The dashboard then counts nothing and its policy allows no address but its own. A server
of your own that is counting says so when it starts. The
`sessionly` program and the server send nothing either way.

## Working on the dashboard

`pnpm dev` runs it with live reload and passes API calls to a server on port 8080
(`SESSIONLY_SERVER=http://…` names another).
