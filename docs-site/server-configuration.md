---
title: Configuration
nav_order: 1
parent: Server
---

# Server configuration

Everything is set through the environment, or through the `.env` file `pnpm run server` reads.

## Settings

| Setting | Meaning |
|---|---|
| `PORT`, `HOST` | Where to listen. Default `127.0.0.1:8080`; the Docker image listens on `0.0.0.0`. |
| `DATABASE_URL` | `postgres://…` or `postgresql://…` (Postgres 16 or later), or unset for the embedded database (in `apps/server/data/pglite`; in the Docker image, `/data/pglite`). Anything else is taken as a folder to keep an embedded database in. |
| `SESSIONLY_DB_POOL` | Postgres only: connections kept at most. Default 10. |
| `SESSIONLY_DB_QUERY_SECONDS` | Postgres only: how long a statement may take. Default 30, and a day (86400) at most. |
| `SESSIONLY_ADMIN_TOKEN` | Optional: an admin token that always works, for scripts and CI. The dashboard needs none: it [opens without signing in](server.md#nobody-signs-in). |
| `SESSIONLY_ADMIN_EMAIL` | Who the dashboard opens as, and who uploads made with that token belong to. Default `admin@localhost`. |
| `SESSIONLY_PUBLIC_URL` | Hosted only (the ee server). Where people reach the dashboard, e.g. `https://sessionly.example.com`: a scheme and a host, with no path, or the server does not start. Needed for signing in with Google or GitHub, which send people back there; open the dashboard at exactly this address. (A server on your own machine sends a browser at `127.0.0.1` on to `localhost`, or the other way; behind a proxy it sends nobody anywhere, whatever `Host` the proxy passes on.) Google takes a plain `http://` address only for `localhost`, `127.0.0.1` and `[::1]`. |
| `SESSIONLY_GOOGLE_CLIENT_ID`, `SESSIONLY_GOOGLE_CLIENT_SECRET` | Hosted only (the ee server), both together: people then sign in with Google (see [People, tokens and sign-in](people-and-tokens.md)). From an OAuth client of type "Web application" in Google Cloud, whose redirect URI is the public address followed by `/api/v1/auth/google/callback`. |
| `SESSIONLY_GITHUB_CLIENT_ID`, `SESSIONLY_GITHUB_CLIENT_SECRET` | Hosted only (the ee server), both together: people then sign in with GitHub. From an OAuth app on GitHub, whose callback URL is the public address followed by `/api/v1/auth/github/callback`. |
| `SESSIONLY_RATE_PER_MINUTE` | Requests a token may make in a minute; past that the answer is 429. Unset, a server of your own has no limit, and the hosted service allows 600. |
| `SESSIONLY_TRUST_PROXY` | `true` when the server is behind a proxy of yours that sets `X-Forwarded-For`: the caller's address is then taken from it. Used only for the limits on signing in, which are per address. |
| `SESSIONLY_TELEMETRY`, `DO_NOT_TRACK` | `SESSIONLY_TELEMETRY=off` stops the dashboard counting its pages, and so does `DO_NOT_TRACK=1`. See [Dashboard](dashboard.md#page-counts). |
| `SESSIONLY_ACTIVITY_DIR` | A folder with the model that names [what shell commands were doing](command-activity.md#in-a-cloud-session): `model.onnx`, `tokenizer.json`, `policy.json` and the ONNX Runtime library. With it the server tells collectors that it reads commands, names the activity of each one a cloud session sends, and stores the answer without the command. Commands are read only from an upload sent to the session's address for them (`…/commands`), which an older server does not have. Unset, no command is asked for; one sent all the same is dropped unread. A folder that is not a model the server can read is said at the start, with what is missing, and the server runs without. A new model goes in a folder of its own, named here in its place: the server reads the folder when it starts. An upload waits at most 15 seconds for the model; a single command that takes more than 10 is left without an answer, and is asked once more with its session's next upload, as is one too long for the model to read; then not again while that copy of the server runs (one an earlier model answered keeps that answer, and is not asked again), and three slow ones in a row count as the worker failing. A worker given up on in the middle of a command is killed. The worker is given only `PATH`, the library search paths (`LD_LIBRARY_PATH`, `DYLD_LIBRARY_PATH`, and `SystemRoot` on Windows) and `SESSIONLY_ONNXRUNTIME` of the server's environment, and only the activities its policy names are kept of what it answers, and what it writes is logged only when it does not start, never once it has been sent a command; it keeps no words of the commands it has read (its tokenizer's cache is off). After the worker fails, the server says nothing of activities for five minutes, and collectors send no commands meanwhile. The worker uses about 350 MB while there are commands to read, in each copy of the server, and stops ten minutes after the last. |
| `SESSIONLY_ACTIVITY_WORKER` | The program that runs the model (`sessionly-activity`), where it is not in that folder. The server's image has it, and sets this. |
| `SESSIONLY_ONNXRUNTIME` | The ONNX Runtime library, where it is not in that folder. |
| `SESSIONLY_HASH_KEY` | 32 characters or more of random text (`openssl rand -hex 32`). The server keeps a hash of each email address on a pull request's commits, to [match its lines again](pull-requests.md#the-pull-requests-page) later; with this set, the hash is keyed, and the database alone does not confirm a guessed address. Without it the hash is a plain one. Keep it the same: after a change, pull requests have to be reported once more before they can be matched again. |
| `SESSIONLY_DEMO_FROM`, `SESSIONLY_DEMO_REPO`, `SESSIONLY_DEMO_ORG` | Hosted only (the ee server): a server of your own says so at the start and does not use them. Shows one repository's sessions in a second organisation, for a demo of real work, as `node src/cli.ts demo import` (in `ee/`) copies them: see [below](#showing-a-repository-in-another-organisation). All three or none. |
| `SESSIONLY_DEMO_HIDE` | Hosted only. What of that repository not to show, separated by commas: file names, paths, folders and patterns with `*`, as the Action's `ignore` takes them. See [below](#what-is-not-shown). |
| `SESSIONLY_HOSTED` | `true` for a service many organisations sign up to, which is the ee server's (`ee/src/hosted`, under [`LICENSE-EE`](https://github.com/KIvanow/sessionly/blob/main/LICENSE-EE)): the core server does not start with it. `false` or unset for a server of your own. Anything else, or the hosted service's own settings (`SESSIONLY_SIGNUP`, `SESSIONLY_SIGNUP_CODE` and the sign-up limits) without `true`, and the server does not start: see [`infra/`](https://github.com/KIvanow/sessionly/blob/main/infra/README.md). |
| `SESSIONLY_ORG` | The ee server only: this install's org id. See [Editions and license](editions.md). |
| `SESSIONLY_ALERTS_ALLOW_PRIVATE` | The ee server only, a server of your own: `true` lets [alerts](pull-requests.md#alerts) go to addresses of its own network and over `http://` (a receiver beside it). Never to a cloud's metadata address (169.254.0.0/16, AWS's and GCP's IPv6 ones, Alibaba's, those carried in IPv6), link-local IPv6 or "this host". A hosted service does not start with it. |

What the server says at its start is worth reading once: it names a setting it could not use
(a Google or GitHub setting on a server that is not hosted, half of such a pair, a sign-in
provider without a public address, a number that is not one), and stops rather than start with a public address it cannot make sense of.

With Docker Compose only some of these reach the container: see [Server](server.md#with-docker).

## The database's user

Requests run as a second database role that cannot log in, which
the server makes at its first start; its name comes from the database's name. If the
database's user may not create roles (the one a managed database's panel makes usually may
not), the server stops and prints one statement for the database's admin to run. It asks
again if the database is later renamed, or restored under another name, because the role
goes with the name. Running the statement twice is harmless.

Upgrading a server from before organisations: it now needs Postgres 16 or later, and a
database user who may not create roles needs that statement run once, or the server does not
start (it says which). When restoring a dump into another database, use `pg_restore
--no-acl`: the grants in the dump are to the role of the old name, and the server makes its
own at the next start. A role of an old name that is left in the cluster holds nothing in
this database any more and can be dropped.

## A database that goes quiet

After a failover the old connections can stay open and
answer nothing. A statement that passes the limit is ended by the database, and a
connection that has not answered a fifth of the limit later is thrown away and replaced,
so the server finds the new database by itself, within the limit and that fifth. Bringing
the database up to date at a start is not limited. The two settings are whole numbers in
plain digits; anything else is said at the start and left out, and the default applies. There
is no way to have no limit: a number above a day is taken as a day, and said. (A number too
large for the database to hold, above 2147483647, is not a number to it at all: it is left
out like any other, and the limit is the default 30 seconds.)

The limits are set for each transaction, not for the connection, so a pooler in transaction
mode in front of Postgres works.

## Showing a repository in another organisation

With `SESSIONLY_DEMO_FROM` (the id of the organisation sessions are uploaded to),
`SESSIONLY_DEMO_REPO` (the repository, as sessions are filed under it:
`github.com/owner/name`) and `SESSIONLY_DEMO_ORG` (the id of another organisation),
`node src/cli.ts demo import`, run in `ee/`, copies that repository's sessions from the first organisation to
the second, in place of what it copied before. Run it again to bring the second up to date: by
hand, or from cron, for example once a day:

```
0 6 * * * cd /opt/sessionly/infra && docker compose --env-file .env -f docker-compose.hosted.yml run --rm --no-deps -T -w /app/ee server node src/cli.ts demo import
```

Nothing changes on anyone's machine, and no other repository's sessions are read. The repository may also be given as its address
(`https://github.com/owner/name.git`, `git@github.com:owner/name.git`), and its letters in
either case. A folder (`~/code/name`) is not a repository's name, and the server says so when
it starts. When the first organisation has none of the repository's sessions (a name written
wrong), the import changes nothing and says so.

With a valid `SESSIONLY_HASH_KEY` (at least 32 characters), the demo replaces each known
MCP server and tool name with a stable keyed pseudonym. The same key lets people follow
usage across imports. Changing it changes the labels on the next import. Without a valid key,
recognized MCP calls get the label `mcp` and stay off the MCP page. Cursor's `MCP:tool`
calls without a server also get this label.

The same key keys each tool call's retry key again (and, for a session uploaded before retry
keys, the input hash counted in its place), so the demo counts the retries the first
organisation counted without holding the hashes it holds. Without a valid key, the demo's
calls have no retry key and its sessions show no retry counts.

**Check ordinary tool names before sharing a demo.** When OpenCode's configuration is
missing or no server matches, Sessionly treats a name such as `db_get` as an ordinary tool.
The demo keeps that name verbatim, so it can reveal the service used.

What is copied is written anew from what is safe to show, and the second organisation holds
nothing else:

- **Kept:** who ran the session and under whose address it is filed, when, for how long, the
  agent and its models, token counts and cost, how each prompt and tool call ended and the
  name of the tool, what a model said each shell command was doing (the
  [activities' names](command-activity.md), how sure it was and the published model's name,
  never the command), which calls repeated an earlier call's input (by a key of the demo's
  own, with `SESSIONLY_HASH_KEY`), whether it ran in the cloud and, for one that did, on which branch, the files it read or
  changed that are known to be in the repository (see below), and the hashes of the lines it
  added to them.
- **Left out:** every prompt (its text, its length and its hash), the title, what a tool was
  given (its preview, its input hash and its retry key) and what it said went wrong, the original names of recognized MCP calls, what a subagent
  was asked to do and its type, the cloud platform's id of the
  session, the working directory and where the clone is, the branch of a session on the
  person's machine, the name of a worktree's folder, and every path that is outside the
  repository, under `SESSIONLY_DEMO_HIDE` (in a worktree's copy of the repository too), or
  not known to be in it. How many lines the session added to those is kept, without their
  hashes, so that it hashed as many lines in both organisations. A worktree outside the clone
  (`~/worktrees/feat`, or a folder beside the clone) is somewhere else on the person's machine
  too: the files a session changed there, and its lines, are left out, as there is no telling
  which of its paths are the repository's. A pull request written in such a worktree shows
  fewer agent lines in the second organisation than in the first.

A path is known to be in the repository when a pull request reported to the second
organisation names it among its files, as it was first reported or as it was last (in a
worktree's copy of the repository too). A file a session wrote that nobody committed
(`.env.local`, a note of the person's own) is in none of them, and is never shown. Whoever can
report pull requests to the second organisation (a `ci` or `admin` token there) decides which
paths are known.

What a session cost a pull request is its cost in the proportion of its lines there to all
it added. A pull request costs the same in both organisations when none of the lines its
sessions added elsewhere are left out. Lines added to a file that is hidden, or not known,
are counted but cannot be matched to any pull request: what they cost is in no pull request
of the second organisation, though it was in one in the first.

Each import removes every copy it made before and copies the sessions again, so a session
taken back, or whose repository its person stopped, is gone from the second organisation after
the next one. The server marks its copies: only those are replaced or removed. A session
uploaded to the second organisation directly, under any name, is left alone, and one there
under the same name as one of the repository's is not copied over. One the second organisation
turns down (its person stopped the repository there, or was removed) is skipped.

Pull requests are not copied: report them to the second organisation with a second step of
the [Action](pull-requests.md) and a `ci` token of that organisation (`comment: false`, so
the pull request gets one comment). Put that step before the one that writes the comment:
the commenting step [waits](pull-requests.md#when-the-comment-is-written) when a pull request
is opened, and a step after it would report the pull request as opened three minutes late,
with whatever was pushed meanwhile. Give the second organisation's step
`continue-on-error: true`, so that its failing does not skip the step after it. The server keeps such a report without the files under
`SESSIONLY_DEMO_HIDE`, and without where a comment on one of them is. When that setting
changes, what it hides now is taken out of the pull requests already kept there at the next
import: their files as first and
as last reported, the files on their page, where their comments are, and which of their lines
each session wrote. Then they are matched again. Their figures are then those of a pull
request reported after the change: a hidden file's lines leave both what it was opened with
and what it has now, so what survived review is of the files shown. A file hidden and then
shown again comes back with the next report, but only in what the pull request has now: what
it was opened with is kept for good, so those lines count as added after it was opened. Each
import ends by matching the repository's pull requests there again, since a report arrives
before the sessions that wrote its lines are copied.

The second organisation is made like any other, so that it has an owner. Anyone who signs in
with Google or GitHub is offered it, and can join it as a `viewer`: they see everything an
admin sees (every session, the pull requests, the costs and the addresses of the people who
worked on the repository) and change nothing. It is offered only while it holds nothing but
the server's copies: a session uploaded to it directly closes it, as the settings may then
name the organisation the work is in. Joining it is by signing in, which only a hosted service
has: on a server of your own it is reached with a token made in it.

### What is not shown

`SESSIONLY_DEMO_HIDE` takes entries as the Action's [`ignore`](pull-requests.md) does: a file
name, a path, or a pattern with `*` (which also matches `/`). One without a `/` matches a file
of that name in any folder; one with a `/` is a path from the repository's root. An entry also
hides a folder of that name, with everything in it: `docs`, `docs/` and `/docs` all hide every
folder called `docs`, wherever it is, and `site/docs` only the one at `site/docs`. A leading `/`
or `./` is taken off, letters match in either case, and an entry is matched in a worktree's
copy of the repository too. A blank entry between two commas is none.

```
SESSIONLY_DEMO_HIDE=docs/, *.env, secrets.md, site/private/*.md
```

An entry that can hide nothing (`/`, `.`, one that climbs out with `..`, or a place on a
machine such as `~/repo/notes` or `C:\repo\notes`) is said when the server starts; then
nothing is imported and pull requests reported to `SESSIONLY_DEMO_ORG` are refused, until it
is put right. Write a path from the repository's root (`notes`): `/home/ann/repo/notes` is
taken as a folder `home` of the repository. Whenever `SESSIONLY_DEMO_ORG` is set, its reports
are kept without what `SESSIONLY_DEMO_HIDE` hides, even when the other settings are wrong. When
`SESSIONLY_DEMO_FROM` names the same organisation, reports to it are refused instead: check
that the two are not the wrong way round, as the work's pull requests would then be kept
without those paths.
