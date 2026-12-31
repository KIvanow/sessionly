---
title: Comparing agents
nav_order: 5
parent: Server
---

# Comparing agents

The dashboard's **Compare** page sets the agents side by side on what their sessions did: what
they cost, how large the work was, and how much of what they wrote was still there later. Every
figure has its sample size beside it. The retry rate uses the [retry keys](upload-contents.md)
included in uploads. Older sessions can contribute where enough information was recorded.

It is a comparison, not a verdict. The page never ranks the agents, picks one, or colours a
figure good or bad. The rows are in the order of how many sessions each has.

Everyone on the team has the page. An admin and a viewer compare the whole organisation's
sessions; a member compares their own. The link to it shows once there are sessions of two
agents, and **Compare agents** on the Overview's table by tool opens it with the Overview's
period, person, repository and where sessions ran.

## What it cannot see

A banner at the top says this, and stays:

- **People choose the agent for the task.** Which agent got the hard work is not in the record.
- **Tasks differ in difficulty**, and repositories in how strict their review is.
- **Costs are API list prices, not invoices**, and the agents' are not measured the same way
  (below).

So compare within one person or one repository, and look at the sample size beside every number.

## What the page shows

- **Who and what is behind each row:** sessions, people, repositories, the share in the row's
  most common repository, lines added a session (its mean and median), the share that ran in
  the cloud, and the cost basis. It comes first: when one agent's sessions are one person's work
  in one repository and another's are the team's, every figure after it differs for that alone.
- **Sessions** shows spend, cost per session, unchanged retries per 100 calls, lines kept at the
  age chosen, cost per kept line, files rewritten, and lines kept now.
- **How to read this:** what the figures cannot see, closed until opened.

A row is an agent, or with **Group by** an agent and its sessions' main model, or an agent and the
version of it they ran on. Sessions whose agent recorded no version are **version not recorded**,
and never guessed at (see [Agent versions](versions.md)).

## Each figure

Most figures are given twice: as a whole (the mean, or all the lines of the row together) and as
the median session. A few large sessions can pull the first a long way; the second is what a
usual session did. When the first is outside the middle half of the sessions, it is marked
**skewed**.

| Figure | What it is | Over |
|---|---|---|
| Spend | What the sessions cost, in USD. `~` marks a sum with estimates in it | sessions with a cost figure |
| Cost per session | That, a session | sessions with a cost figure |
| Unchanged retries per 100 calls | [Unchanged retries](dashboard.md#retries) across the row per 100 tool calls that could be checked, and the median of each session's rate | sessions with at least one such call |
| Lines added a session | How large the work was, blank and punctuation lines too. Not a measure of how good it was | every session |
| Lines kept at 1, 7 or 30 days | Of the tracked lines the agent added, the share still in the files that long after the session ended ([Rewrite rate](rewrite-rate.md#at-1-7-and-30-days)) | sessions measured at that age, with lines |
| Cost per kept line | What sessions cost over the tracked lines they kept at that age: the cost and the lines of the same sessions | sessions measured at that age, with lines and a cost that covers the whole session |
| Files rewritten | Of the files measured, the share where under half of the agent's lines survive, or that are gone | sessions that ended 7 days ago or more (one with no end, or with a clock that cannot be right, as it started or as it came) |
| Lines kept now | The share kept, as last measured | sessions with lines measured |

How to read them:

- **Lines kept at an age is the fair one.** Each session is measured the same time after it
  ended. **Lines kept now** sets a session from this morning beside one from last month, and is
  shown in grey for that.
- **Cost per kept line** divides a cost by the lines of the same sessions, never a row's whole
  spend by its whole kept lines. Sessions that kept no line are in the whole figure and not in the
  median; the cell says how many. The median is shown only when 10 or more sessions kept a line,
  and the figure is not marked skewed while some kept none: it has them and the median has not. Sessions whose cost covers only part of them are left out, and
  the cell says how many: Cursor's when its hooks saw only some of its turns, and any session
  with requests to a model that has no listed price. Lines are tracked lines: not blank and not
  only punctuation, the same for every agent.
- **Files rewritten** waits a week, so that a session from this morning, which nothing has
  rewritten yet, is not set beside last month's. There is no rewrite rate at a fixed age.

## Sample sizes

Every figure says how many sessions it is over, as `n=42`. That is the figure's own count: a row
of 50 sessions may have 4 measured at 30 days.

- Below **10**, a figure is not shown: the cell says `n=7 · too few`. The server leaves it out
  too, so nothing that reads the API can show it.
- That holds for the figures with a sample size. **Spend**, **sessions**, and the people,
  repositories and shares in the Mix table are counts and sums of what is there, and are shown
  at any size.
- Below **30**, it is shown and marked **low sample**.
- A row with fewer than 10 sessions says it has too few to compare. With fewer than two rows of
  10 or more, the page says there is not enough data to compare yet.

The two numbers are defaults chosen to be tuned against real data, not worked out from it.

## Like for like

- **Agents:** which to compare, two at least; every one there is unless chosen.
- **Task size:** Small, Medium or Large are the thirds by lines added of these sessions that
  added any, before the size is chosen and before the two controls below, so they are no sizes
  anyone picked. A session that added no line (a question, a look around) is of no size: it is
  in Any size only. The thirds are cut at whole lines, and sessions that added exactly as many
  lines are all on one side of a cut, so a size can hold no session: one that holds none is not
  offered, nor one the two controls below leave nothing of. **Lines added, by hand** takes a number of lines from and below.
- **Only people who used two or more of these agents** keeps the sessions of people with
  sessions of two or more of the agents chosen. It holds the person roughly the same on each
  side: their skill, their habits, their repositories. It is the strongest control there is, and
  it leaves fewer sessions: the page says how many of how many it kept.
- **Only repositories two or more of these agents worked in** does the same for repositories.
- **Lines kept at** chooses the age, 7 days unless another is chosen.

The page has its own period (90 days unless another is chosen), person, repository and where
sessions ran, and keeps them all in its address, so a link to it opens as it was.

## Costs are not measured alike

| Agent | Its cost |
|---|---|
| Claude Code | its recorded total, with an estimate for what it does not cover |
| Grok | its own figure |
| Codex | an estimate at OpenAI's API list prices, not what a ChatGPT plan bills |
| Cursor | an estimate at API list prices, only of the turns its hooks saw |
| OpenCode | its own figure where it recorded one, otherwise an estimate |

Each row's **cost basis** says which it is: **recorded** (the agents' own figures), **estimated**,
**mixed**, or **none**. See [Cost and transcripts](cost.md).

Lines are not counted alike everywhere either: Cursor's are counted once its transcript is there;
OpenCode records no diff outside a git repository; Codex's older rollouts lack the lines of
deleted files. Lines are matched by their content, so code moved or indented again counts as
kept.

## From the API

`GET /api/v1/compare` gives the same figures: see the [API reference](api.md).

## Starting context

The median and middle half cover sessions with a measured first request, including your
first prompt. The sample size counts those sessions. Cursor has no measurement. Forks
can include prior history, Grok estimates can include the first output and a local provider
can truncate input. See [the record](session-record.md#starting-context).
