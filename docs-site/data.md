---
title: Data and privacy
nav_order: 6
has_children: true
---

# Data and privacy

What Sessionly keeps, where, and what of it can leave the machine.

There are three forms of a session, each made from the one before:

1. **[The raw capture](raw-capture.md)**: every hook event as the agent sent it, with full
   prompts, file contents and command output. It stays on the machine that captured it, in
   files only you can read, and is never uploaded.
2. **[The session record](session-record.md)**: what the ledger holds. Metadata, counts and
   200-character previews, not full content (in a cloud sandbox that sends them, the whole shell
   commands too). It also stays on the machine.
3. **[The upload](upload-contents.md)**: what is sent to a server, and only once you connect
   one. Paths are made relative, and by default all text is left out: no prompts, commands,
   patterns, errors or titles. Uploads include a [retry key](upload-contents.md) for
   each call that can be identified, a hash of the command or other tool input.

What a shell command was doing, where [a model on the machine](command-activity.md) said, is
sent too: what it said (the names of the activities, how sure it was and the model's name), never
the command.

Two switches decide what an upload has beyond that, both off by default. A third,
`SESSIONLY_COMMANDS`, is for [cloud sessions](command-activity.md#in-a-cloud-session) only, and
is set in the environment: where it is on, and the server says it reads them, each shell
command is sent whole, for the server to name what it was doing and not keep.

- `sessionly settings --content previews` sends the previews too.
- `sessionly settings --line-hashes on` sends a hash of each line an agent added, which
  [pull request](pull-requests.md) figures need.

`sessionly export <session>` prints what would be sent for a session, connected or not, whole
commands included where they would be sent.

What a server does with it:

- A person sees their own sessions; an admin sees the team's (see
  [People, tokens and sign-in](people-and-tokens.md)).
- From the agent, version, person, machine and times of sessions it says which version of each
  agent each machine runs, and which are behind ([Agent versions](versions.md)): to an admin
  and a viewer for the team, to a member for their own machines. A machine is known by an id `sessionly`
  made up, not by a hostname.
- From the same sessions it sets the agents side by side ([Comparing agents](compare.md)): to an
  admin and a viewer for the team, to a member for their own sessions. Only sums, counts,
  shares and medians of sessions, no session of its own and no person beside another.
- You can stop a repository of yours and delete what you sent from it, from the command line
  or the dashboard (see [Uploading](uploading.md#stopping-a-repository)).
- The [GitHub Action](pull-requests.md#what-is-sent) sends hashes of a pull request's added
  lines, never the lines, and nothing of what reviews and comments say.
- The dashboard counts which of its pages are opened, and nothing of what they show; a server
  of your own can turn that off (see [Dashboard](dashboard.md#page-counts)). The `sessionly`
  binary and the server send nothing to anyone but each other, except:
  - a connected binary with automatic sync on asks GitHub (or `SESSIONLY_RELEASE_LATEST`), at
    most once a day, for the newest release's version (see
    [What an upload contains](upload-contents.md); `sessionly settings --update-check off`
    stops it);
  - `sessionly update` downloads a release from GitHub, and `sessionly install --repo` reads
    a release's checksums there unless given a file, connected or not;
  - a server set up for signing in with Google or GitHub asks that provider who signed in (see
    [People, tokens and sign-in](people-and-tokens.md#signing-in-with-google-or-github)).

[Files and settings](files.md) lists every file the binary keeps.
