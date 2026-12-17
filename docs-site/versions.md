---
title: Agent versions
nav_order: 4
parent: Server
---

# Agent versions

The dashboard's **Versions** page says which agents and which versions of them people and
machines run, and who is on an older one. It is made from what every upload already has: the
agent, its version, the person, the machine and the session's times. Nothing more is collected
for it, and no prompt, path or title is read.

Everyone on the team has the page. An admin and a viewer see the whole organisation; a member
sees their own machines, measured against their own sessions only.

## What the page shows

- **Summary:** agents in use, people, machines, how many agents on machines are behind, and how
  many sessions recorded no version.
- **Versions by agent:** the newest version seen for each agent, when it was first seen and by
  how many people, then every version seen with its sessions and people, newest
  first. Choosing a version narrows the machines below to those on it now.
- **Machines:** a row for each person's machine and one for all of a person's cloud sessions,
  with a cell for each agent: the version it is on, how it stands, how many sessions it had on
  that version, and the version before it. Those behind come first. A machine is named by the
  name of the latest token it uploaded with that has one, given when the token was made (a
  token from signing in is not one of them). Where no token it used has a name, it is named
  by the first eight characters of its id, which `sessionly` made up on that machine: it is no
  hostname. Two machines of the same name have those eight characters after it too.
- **People or sessions on each version over time:** one agent at a time, a column per week (per
  day for the last 7 or 30 days), stacked by version: the newest four apart, and the rest as **other versions** counting
  sessions, or left out counting people, so that nobody is counted twice in one layer. The
  table view has every version. Someone who
  ran two versions in one week is counted in both.
- **Version changes:** where an agent on a machine went from one version to another, newest
  first, with a step back to an older version marked.

Its own period filter (7 days, 30 days by default, 90 days, or all time) and filters by agent and, for
admins and viewers, by person apply to all of it.

## How an agent on a machine stands

| Standing | Means |
|---|---|
| `current` | on the newest version seen, or a newer one has been seen for less than 7 days |
| `behind by N` | N newer versions have been seen, the oldest of them for 7 days or more |
| `inactive` | no session of that agent there in 30 days, whatever version it is on |
| `not comparable` | its version cannot be put in order with others (`latest`, a bare commit) |
| `not recorded` | no session there names a version |
| `cloud` | run by a platform, which chooses the version: never behind |

How to read it:

- **Newest means newest seen here.** Sessionly asks nobody which versions exist: the newest is
  the newest one a session of your team ran on, on a person's machine or in the cloud. If
  nobody has updated, nobody is behind. A cloud session's version is the platform's choice, so
  the cloud is never behind, but a newer version it ran puts people's machines behind it.
- **The version is the one a session started on**, and a machine is on the version of its last
  session that names one.
- **A filter changes the answer, not only the list.** Standings are worked out from the sessions
  the filters leave. The period is the exception: which versions there are, and when each was
  first seen, are worked out over 30 days at least, so over 7 days a version first seen two
  weeks ago has been there to take for two weeks.
- **A release candidate is behind its release.** A version from before a release (`-rc.1`,
  `-alpha.2`) is measured against every version after it; a release only against later
  releases. A commit or a date at the end (`2025.09.18-7ae6800`) names a build: the version is
  put in order by its numbers, and two builds of it count as one version.
- **Times** are when a session started, or when it reached the server where it says no start,
  or says one before 2020 or after it arrived (a clock that lost its time or runs ahead).

## Which agents record a version

Claude Code, Codex, Cursor (with its hooks) and OpenCode say their version themselves. Grok
does not; Sessionly's hooks note the installed version as a session starts (see
[Cursor and Grok](cursor-and-grok.md)). A session captured without that is counted under
**not recorded** and never guessed at.

Sessions uploaded before the server kept versions are read once after the upgrade, in the
background. Until that is done the page says how many are still to be read, and they are in
none of its figures.

## From the API

`GET /api/v1/inventory` and `GET /api/v1/inventory/timeline` give the same figures: see the
[API reference](api.md). `GET /api/v1/summary?by=agent_version` sums sessions, cost and the
rest by agent and version.
