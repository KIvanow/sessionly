---
title: What commands were doing
nav_order: 5.5
parent: Command line
---

# What commands were doing

An agent does most of its work through the shell, and a record keeps only the first 200
characters of each command. A small model can read the whole command and say what it was
doing, as one or more of ten activities:

| Activity | A command that |
|---|---|
| `explore` | reads a file, searches, lists a directory or looks at state |
| `edit` | writes or changes file contents |
| `test` | runs tests or checks a result against what was expected |
| `build` | compiles or bundles |
| `install` | fetches or installs tools or dependencies |
| `git` | uses local version control |
| `hosting` | talks to a repository host (`gh`, an API) |
| `run` | starts an application or a service |
| `filesystem` | makes, moves, copies or deletes paths |
| `lint` | runs a formatter, static analysis or type checks |

A command that does several things has several: `npm install && npm test` is `install` and
`test`.

The model is [published on Hugging Face](https://huggingface.co/sessionly/sessionly-command-activity-v1) under Apache-2.0. Without it nothing changes:
no command is looked at, and every other figure is as it was.

## How far to trust it

An activity is a model's reading of a command. It can be wrong, and it is not a measurement
like a cost or a line count.

- **It does not always answer.** On 1,000 commands from projects it had never seen, it
  answered 87 in 100. The rest have an activity with no labels ("not sure"), and they are more often long
  commands that do several things: the model answered 92 in 100 commands of up to 200
  characters and 82 in 100 longer ones. So counts of `build`, `test`, `install` and `edit` run low.
- **When it answers, the whole set matched 92 times in 100.** The references were two other
  AI models reading the same commands, not people.
- **`run` is mostly missed** (1 in 4 found), and `hosting` was too rare in the test to say
  much about. Do not count either.
- **One source.** Every test command came from one public collection of agent sessions.
  Commands of your own projects may read differently.

- **Very long commands are not read.** A command of more than about 1,900 tokens (roughly
  4,000 to 8,000 characters, a large heredoc for instance) is not read, and has an activity with
  no labels and a confidence of 0: the model was never tried on one that long. One of more than
  64 KiB is not asked about at all, and has no activity; a cloud sandbox does not send it. A command the server's worker takes more than 10
  seconds over is kept the same way. On a server, either is asked about once more when its
  session is uploaded next (the worker may have been slow, and not the command), and then not
  again while that copy of the server runs.

`confidence` is how sure the model was of exactly that set. It is on the model's own scale:
an answer is given from about 0.35 up, and the surest are near 0.6. With no labels it is how
sure the model was of the set it would have given, and 0 for a command it did not read.

## On your own machine

The model runs on your machine, and commands never leave it. Only what it said is in the
record (the names of the activities, how sure it was and the model's name), and that is uploaded at [every content
level](upload-contents.md).

```sh
sessionly model install                   # download the model and the worker that runs it
sessionly model                           # whether one is installed
sessionly model remove                    # what it said of past commands is kept
```

`sessionly model install` downloads the model's three files (`model.onnx`, 161 MB,
`tokenizer.json` and `policy.json`) from [its repository](https://huggingface.co/sessionly/sessionly-command-activity-v1), at the revision this release
of Sessionly names, and the worker that runs it with the ONNX Runtime library (and their
notices) from this release's own files on GitHub. Nothing is installed that does not have the
checksum Sessionly names for it: the model's are in every build, and a release's binaries
also name their worker's. `SESSIONLY_MODEL_BASE` and `SESSIONLY_RELEASE_BASE` name a mirror,
which can serve those files or fail, but never others. A build from source (`cargo install`)
names no worker checksums of its own and takes the release's `SHA256SUMS` from where the
worker is, as `sessionly update` does, and says so. The worker is tried once before the model
is downloaded, so a machine that cannot run it finds out at once. Run again with the same
release, it does nothing (`sessionly model remove` first puts it in again). After `sessionly
update`, `sessionly model` says when the new sessionly downloads another model; installing
then brings the new release's worker, and keeps the model if it is the same. An install that
is stopped leaves nothing behind once the next one starts.

There is a worker for Linux on x86-64 and ARM with glibc 2.34 or later and libstdc++ (Debian
12, Ubuntu 22.04, RHEL 9 and newer), and for Macs with Apple silicon. There is none for Intel
Macs (ONNX Runtime publishes no build for them) nor for Linux without glibc (Alpine).

`sessionly model install --from <folder>` puts in a folder of your own instead: the same five
files, the ONNX Runtime library being `libonnxruntime.so` (`libonnxruntime.dylib` on macOS,
`onnxruntime.dll` on Windows) and the worker `sessionly-activity` (`.exe` on Windows). Either
way they are copied to `activity/` in [Sessionly's folder](files.md), and the model is asked
one command to see that it answers. The model's name in `policy.json` is what its answers are
uploaded under: letters, digits, `.`, `_` and `-`, at
most 64, or it is not installed (a server keeps answers under no other). So are the names of
the activities its policy lists: lower case letters, digits, `_` and `-`, at most 32 and
beginning with a letter, and 16 of them at most. An answer with any other label is no answer.

From then on a sync asks the model about the shell commands it has not seen, starting the
worker when there is one to ask about (about 350 MB of memory while it runs, about a tenth of
a second a command). A command is asked about once: what the model said is kept with the
session. A sync nobody waits for, and `sessionly sync`, spend at most 30 seconds on it, and one
that another command waits for (`list`, `show`, …) 3 seconds; what is left is asked when the session next changes. Sessions from before the
model was installed are not looked at until `sessionly sync --force`, which asks about every
command of every session, however long that takes.

`sessionly show` then has a line for it:

```
Commands   41 shell: explore 22, git 9, test 6, edit 3, not named 5 (a model's reading)
```

and `sessionly show --json` has each call's `activity` (see [The session
record](session-record.md)).

## In a cloud session

A sandbox is new each time, and the model is large to fetch into each one. So for a [cloud
session](cloud-sessions.md) the server can name the activities instead. It is off unless
both sides ask for it:

- **The environment** has `SESSIONLY_COMMANDS=on`. The collector then keeps each shell
  command of the session whole, in the sandbox.
- **The server** has a model (see [Server configuration](server-configuration.md)), and says
  so when asked. Only then is a command sent, and to an address of the session's that only
  such a server has (`…/commands`). A server without a model is never sent a whole command;
  nor is an older one, even a copy of one answering beside a newer copy (rolled back, or not
  yet replaced): it has no such address, refuses what is sent there, and the session goes
  again without its commands. Commands sent to the session's usual address are not read.

The server asks its model what each command was doing, keeps the answer, and **does not keep
the command**: it is taken out of the upload before anything is stored, at every content
level. A command is text to the model and is never run.

**A whole command can contain anything that was run**: the contents of a file written with a
heredoc, a token passed on the command line. With this switch on, that text is sent to the
server and read there, though not kept. Leave it off where that must not leave the sandbox. A
session in a repository its person stopped is not read (one stopped in the seconds its upload's
commands are being read is still not stored).

A session on a person's own machine never sends whole commands, whatever is set: only an
installation that began in a cloud sandbox keeps them.

[Codex's cloud tasks](codex-cloud-tasks.md) record no tool calls, so they have no commands to
name.
