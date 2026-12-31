// What a shell command was doing (`explore`, `edit`, `test`…), named here for
// sessions that ran in the cloud. A sandbox there is new each time, and the
// model is large to fetch into each, so a collector that is asked to
// (SESSIONLY_COMMANDS=on) sends each shell command whole, to a server that
// says it reads them (`activity` in the answer to a ping). The server asks the
// model, keeps what it said, and never keeps the command: it is taken out of
// every upload before anything is stored, whether or not it was read.
//
// The model is a folder (SESSIONLY_ACTIVITY_DIR): `model.onnx`, its
// `tokenizer.json`, `policy.json` and the ONNX Runtime library, with the worker
// that runs them (`sessionly-activity`, crates/sessionly-activity) there too
// or named by SESSIONLY_ACTIVITY_WORKER. The worker is started when an upload
// first has a command to ask about, and stopped after a while with none. A
// command is text to it and nothing else: it is never run.
//
// An answer is a model's and can be wrong. Sessions from a person's own
// machine arrive with theirs already, from the same model there.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Upload } from "@sessionly/schema";

/** What a model said of one command: `Activity` in the record. */
export interface Named {
  /** The activities, one at least; null when the model was not sure enough to say. */
  labels: string[] | null;
  confidence: number;
  model: string;
}

export interface Activity {
  /** The model's name: what a ping answers, and what each answer is kept under. */
  model: string;
  /**
   * Whether commands sent now would be read: not for a while after the
   * worker failed. A ping says so, and collectors then send none.
   */
  reads(): boolean;
  /**
   * What each command was doing, in their order. None for one that was not
   * asked: the time (`until`, as `Date.now()` counts) was up, or the worker
   * could not be started.
   */
  name(commands: string[], until: number): Promise<(Named | null)[]>;
  /** Stop the worker, if it runs or is starting, for good: the server is stopping. */
  stop(): void;
}

/** How long one upload may wait for the model. The rest is asked when the session is uploaded next: a cloud session is, at each turn's end. */
export const MOST_MS = 15_000;
/** The worker is stopped after this long with nothing to ask, and its memory given back. */
const IDLE_MS = 10 * 60_000;
/** After failing, it is not tried again for this long. */
const AGAIN_MS = 5 * 60_000;
/** How long the model may take to load. */
const LOAD_MS = 60_000;
/**
 * A command is not written to the worker with less time than this left: the
 * upload would give up on it half answered, and the worker would have to be
 * stopped for it.
 */
const LEAST_MS = 1_000;
/** This many commands in a row that each take longer than one may, and the worker is taken for failed. */
const SLOW_IN_A_ROW = 3;
/**
 * How long one command may take. One that takes longer is left without an
 * answer, and asked once more with its session's next upload (the worker may
 * have been slow, and not the command); slow again, it is not asked again
 * while the server runs, so that it does not hold up every upload.
 * The worker reads a command in at most four pieces, each about half a second
 * on a laptop's processor with nothing else to do.
 */
const COMMAND_MS = 10_000;

/** What the ONNX Runtime library is called on this system. */
const LIBRARY = process.platform === "darwin" ? "libonnxruntime.dylib" : process.platform === "win32" ? "onnxruntime.dll" : "libonnxruntime.so";

/**
 * The model the environment names, or none. A folder that is named and is
 * not a model the server can read is said, and the server runs without:
 * commands are then neither asked for nor read.
 */
export function activityFrom(env: NodeJS.ProcessEnv, say: (line: string) => void = console.warn): Activity | null {
  const dir = env.SESSIONLY_ACTIVITY_DIR?.trim();
  if (!dir) return null;
  // From the folder, as it is named: `.` is a folder too, not a name to look for in PATH.
  const worker = env.SESSIONLY_ACTIVITY_WORKER?.trim() || resolve(dir, "sessionly-activity");
  const library = env.SESSIONLY_ONNXRUNTIME?.trim() || join(dir, LIBRARY);
  const not = (why: string) => {
    say(`SESSIONLY_ACTIVITY_DIR (${dir}) is not a model the server can use (${why}): what shell commands were doing is not named here.`);
    return null;
  };
  let model: unknown;
  let activities: unknown;
  try {
    ({ model, activities } = JSON.parse(readFileSync(join(dir, "policy.json"), "utf8")));
  } catch {
    return not("policy.json cannot be read");
  }
  if (typeof model !== "string" || !model) return not("policy.json names no model");
  // What the model may say a command was doing: nothing else a worker writes is kept.
  const names = Array.isArray(activities) ? activities.map((a) => a?.name).filter((n): n is string => typeof n === "string" && n !== "") : [];
  // Each as the worker will need it: there, and readable by whoever the server runs as.
  for (const file of [join(dir, "model.onnx"), join(dir, "tokenizer.json"), library]) {
    try {
      accessSync(file, constants.R_OK);
    } catch {
      return not(`${file} is not there, or cannot be read`);
    }
  }
  // A worker named without a folder is looked for where commands are (PATH).
  if (worker.includes("/")) {
    try {
      accessSync(worker, constants.X_OK);
    } catch {
      return not(`${worker} is not there, or cannot be run`);
    }
  }
  // The worker is given what it needs of the environment and nothing else: not the database's address, nor the server's keys.
  // Where libraries are looked for is passed on, for a runtime library that needs others beside it.
  const workerEnv: NodeJS.ProcessEnv = { PATH: env.PATH ?? "" };
  for (const name of ["LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "SystemRoot"]) if (env[name]) workerEnv[name] = env[name];
  if (env.SESSIONLY_ONNXRUNTIME?.trim()) workerEnv.SESSIONLY_ONNXRUNTIME = library;
  return workerActivity(model, worker, dir, { env: workerEnv, ...(names.length ? { names } : {}) });
}

/** That the time there was ran out while the worker was waited for. */
class Late extends Error {}

/** `work`, or `Late` once `until` (as `Date.now()` counts) has passed. */
function within<T>(work: Promise<T>, until: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Late("the worker did not answer in time")), Math.max(0, until - Date.now()));
  });
  // Whichever loses is still settled later: neither may go unhandled.
  work.catch(() => {});
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

interface Timing {
  idleMs?: number;
  againMs?: number;
  loadMs?: number;
  commandMs?: number;
  leastMs?: number;
  /** The worker's environment: by default only PATH. */
  env?: NodeJS.ProcessEnv;
  /** The activities the model names (its policy's): an answer with any other is none. Without, any short lowercase word. */
  names?: readonly string[];
}

/** What an activity's name looks like, for a model whose policy does not list them. */
const NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** Answers given for a command that took longer than one may: none, kept so that the command is asked only once more, and never in place of an answer given before. */
const LATE = new WeakSet<Named>();

/**
 * The calls not asked again by a model while this server runs: one it took
 * too long over that keeps an earlier model's answer, and one asked once more
 * after an answer of its own without labels or confidence (it did not read
 * the command, or not in time). By a hash of the organisation, the session,
 * the call and the model, and never the command.
 */
const NOT_AGAIN = new Set<string>();
const notAgain = (key: string) => {
  if (NOT_AGAIN.size >= 10_000) NOT_AGAIN.clear();
  NOT_AGAIN.add(key);
};
const callKey = (org: string, upload: Upload, call: Call, model: string) => {
  const s = upload.session;
  return createHash("sha256")
    .update(JSON.stringify([org, s?.machine_id, s?.source, s?.session_id, call.tool_use_id, call.retry_key, model]))
    .digest("base64url");
};

/** The model as a worker process: one line in, one line out, one command at a time. */
export function workerActivity(
  model: string,
  worker: string,
  dir: string,
  { idleMs = IDLE_MS, againMs = AGAIN_MS, loadMs = LOAD_MS, commandMs = COMMAND_MS, leastMs = LEAST_MS, env = { PATH: process.env.PATH ?? "" }, names }: Timing = {},
): Activity {
  const known = names ? new Set(names) : null;
  const isName = (label: unknown): label is string => typeof label === "string" && (known ? known.has(label) : NAME.test(label));
  interface Running {
    child: ChildProcessWithoutNullStreams;
    lines: AsyncIterator<string>;
    /** How it ended, once it has: its exit code or signal. Never what it wrote, which may quote a command. */
    how(): Promise<string>;
  }
  let running: Running | null = null;
  // One start at a time, shared by every upload that waits for it: an upload
  // whose time runs out while the model loads leaves it loading for the next.
  let starting: Promise<Running> | null = null;
  let failedAt: number | null = null;
  let idle: NodeJS.Timeout | null = null;
  let asking = false;
  // Stopped for good: the server is stopping.
  let stopped = false;
  // The worker being started, until it is ready or given up on.
  let loading: ChildProcessWithoutNullStreams | null = null;
  // Commands in a row that each took longer than one may.
  let slow = 0;
  // One upload's commands at a time: the worker answers in the order it was asked.
  let last: Promise<unknown> = Promise.resolve();

  // SIGKILL for a worker given up on while it was asked: one that hangs may not heed a request to stop, and would keep its memory beside the next.
  const end = (it: Running | null, signal: NodeJS.Signals = "SIGTERM") => {
    it?.child.kill(signal);
    if (running === it) running = null;
  };
  const sleep = () => {
    if (idle) clearTimeout(idle);
    idle = null;
    end(running);
  };
  const stop = () => {
    stopped = true;
    loading?.kill();
    sleep();
  };
  /** Stop it once nothing has been asked for a while. Set whenever it is left running with nothing to do. */
  const rest = () => {
    if (idle) clearTimeout(idle);
    idle = null;
    // Not while it is being asked: a start that ends in the middle of an upload's commands must not set it going.
    if (!running || asking) return;
    idle = setTimeout(sleep, idleMs);
    idle.unref();
  };
  const failed = (err: unknown) => {
    slow = 0;
    if (stopped) return;
    console.error("naming what shell commands were doing failed:", err instanceof Error ? err.message : err);
    failedAt = Date.now();
  };
  const start = async (): Promise<Running> => {
    if (stopped) throw new Error("the server is stopping");
    const child = spawn(worker, [dir], { stdio: ["pipe", "pipe", "pipe"], env });
    loading = child;
    // First of all: a worker that could not be started at all (no such file, no more files to open) has none of the rest, and says so here.
    const unstarted = new Promise<never>((_, reject) => child.once("error", reject));
    unstarted.catch(() => {});
    if (!child.stdout || !child.stderr || !child.stdin) return unstarted;
    let said = "";
    // What it writes is kept only until it is ready: after that it may quote a command. Still read, so that it never fills the pipe.
    let ready = false;
    child.stderr.on("data", (chunk: Buffer) => {
      if (!ready) said = (said + chunk.toString()).slice(0, 2000);
    });
    // A worker that is gone: writing to it must not end the server.
    child.stdin.on("error", () => {});
    const gone = new Promise<void>((done) => child.once("close", () => done()));
    const wait = () => Promise.race([gone, new Promise((done) => setTimeout(done, 1000).unref())]);
    // What it wrote arrives after its output ends: waited for, but not for long. Said only of a start, before any command was written to it.
    const why = async () => {
      await wait();
      return said.trim();
    };
    const how = async () => {
      await wait();
      const { exitCode, signalCode } = child;
      return signalCode ? `the worker was stopped by ${signalCode}` : exitCode !== null ? `the worker stopped with exit code ${exitCode}` : "the worker stopped";
    };
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      // Its first line, once the model is loaded: which model it is.
      const first = await within(Promise.race([lines.next(), unstarted]), Date.now() + loadMs);
      if (first.done) throw new Error((await why()) || "the worker stopped before it was ready");
      let loaded: unknown;
      try {
        loaded = JSON.parse(first.value).model;
      } catch {
        loaded = undefined;
      }
      // The folder's files are read anew at each start; the name was read once. Answers kept under one model's name must be that model's.
      if (loaded !== model) throw new Error(`the worker is not ${model}: its first line was ${first.value.slice(0, 200)}`);
    } catch (err) {
      child.kill("SIGKILL");
      throw err instanceof Late ? new Error(`the model was not loaded in ${Math.round(loadMs / 1000)} seconds`) : err;
    } finally {
      if (loading === child) loading = null;
    }
    if (stopped) {
      child.kill();
      throw new Error("the server is stopping");
    }
    ready = true;
    said = "";
    const it = { child, lines, how };
    child.once("exit", () => {
      if (running === it) running = null;
    });
    return it;
  };
  const ready = (): Promise<Running> => {
    if (running) return Promise.resolve(running);
    // What becomes of a start is noted here, and not by whoever waits for it: the upload that began it may have given up by then.
    starting ??= start()
      .then(
        (it) => {
          running = it;
          failedAt = null;
          // Nobody may be left to ask it anything.
          rest();
          return it;
        },
        (err) => {
          failed(err);
          throw err;
        },
      )
      .finally(() => {
        starting = null;
      });
    starting.catch(() => {});
    return starting;
  };
  const late = (): Named => {
    const answer: Named = { labels: null, confidence: 0, model };
    LATE.add(answer);
    return answer;
  };
  const ask = async (commands: string[], until: number): Promise<(Named | null)[]> => {
    const answers: (Named | null)[] = commands.map(() => null);
    asking = true;
    if (idle) clearTimeout(idle);
    for (const [i, command] of commands.entries()) {
      if (stopped || Date.now() >= until) break;
      if (!running && !starting && failedAt !== null && Date.now() - failedAt < againMs) break;
      let it: Running;
      try {
        it = await within(ready(), until);
      } catch {
        // Out of time while it loads: it goes on loading. Or the start failed, which `ready` noted.
        break;
      }
      if (stopped || until - Date.now() < leastMs) break;
      // The upload's time, or the command's own, whichever ends first.
      const own = Date.now() + commandMs;
      try {
        it.child.stdin.write(`${JSON.stringify(command)}\n`);
        const line = await within(it.lines.next(), Math.min(until, own));
        if (line.done) throw new Error(await it.how());
        let answer: { labels?: unknown; confidence?: unknown; error?: unknown };
        try {
          answer = JSON.parse(line.value);
        } catch {
          // Not what the line was: it may be the command.
          throw new Error("the worker wrote a line that is not JSON");
        }
        // It answered: whatever it says, it is not too slow.
        slow = 0;
        // One command it could not read is left without an answer; the rest are still asked.
        if (answer.error !== undefined) continue;
        // Labels that are not the model's activities (a worker that says back what it was given) are no answer.
        if (answer.labels != null && !(Array.isArray(answer.labels) && answer.labels.length > 0 && answer.labels.every(isName))) continue;
        const labels = answer.labels == null ? null : (answer.labels as string[]);
        const confidence = typeof answer.confidence === "number" ? Math.round(answer.confidence * 1e4) / 1e4 : 0;
        answers[i] = { labels, confidence, model };
      } catch (err) {
        // Whatever it says from here on would be taken for the next command's answer: it is stopped, and started again when next asked.
        end(it, "SIGKILL");
        if (!(err instanceof Late)) {
          failed(err);
          break;
        }
        // The upload's time is up: the command is asked again with the next upload.
        if (own > until) break;
        // The command's own time is up: it has no answer, and is asked once more with the session's next upload (`named`).
        answers[i] = late();
        // One worker too slow for every command (a server short of processor time) is not asked again for a while, and is said.
        if (++slow >= SLOW_IN_A_ROW) {
          slow = 0;
          failed(new Error(`the worker took more than ${Math.round(commandMs / 1000)} seconds on each of ${SLOW_IN_A_ROW} commands in a row`));
          break;
        }
      }
    }
    asking = false;
    rest();
    return answers;
  };
  return {
    model,
    reads: () => failedAt === null || Date.now() - failedAt >= againMs,
    name(commands, until) {
      const answered = last.then(() => ask(commands, until));
      last = answered.catch(() => {});
      return answered;
    },
    stop,
  };
}

type Call = NonNullable<NonNullable<Upload["session"]>["tool_calls"]>[number];
const isNamed = (a: unknown): a is Named =>
  typeof a === "object" && a !== null && typeof (a as Named).model === "string" && typeof (a as Named).confidence === "number";
/** A collector's own answer, kept as sent: a model's name, a confidence from 0 to 1, and labels (if any) shaped as activities' names. */
const fromCollector = (a: Named): boolean =>
  /^[A-Za-z0-9._-]{1,64}$/.test(a.model) &&
  Number.isFinite(a.confidence) &&
  a.confidence >= 0 &&
  a.confidence <= 1 &&
  (a.labels === null || (Array.isArray(a.labels) && a.labels.length > 0 && a.labels.length <= 16 && a.labels.every((l) => typeof l === "string" && NAME.test(l))));
/**
 * An answer as it is kept: labels, confidence and model, and nothing else,
 * or none for what does not look like one. The same object where it already
 * is just that.
 */
const answerOf = (a: unknown): Named | undefined => {
  if (!isNamed(a) || !fromCollector(a)) return undefined;
  const keys = Object.keys(a);
  return keys.length === 3 && "labels" in a ? a : { labels: a.labels, confidence: a.confidence, model: a.model };
};
/**
 * Answers put back from what was read before an upload waited for the
 * model: when the session is stored, what is stored by then wins over them
 * (`withKept`), since another upload may have stored a newer one meanwhile.
 */
const CARRIED = new WeakSet<Named>();

type Kept = Map<string, { key: Call["retry_key"]; answer: Named }>;

// A hook can rewrite a command after the first upload. Retain the ID-only
// match for older sessions, where one of the two keys may be unavailable.
function previousAnswer(kept: Kept, call: Call): Named | undefined {
  const prior = typeof call.tool_use_id === "string" ? kept.get(call.tool_use_id) : undefined;
  if (prior?.key && call.retry_key && prior.key !== call.retry_key) return undefined;
  return prior?.answer;
}

/** The answer stored for a command the model took too long over: no labels, and a confidence of 0. */
const unread = (a: Named | undefined) => a !== undefined && a.labels === null && a.confidence === 0;

/** True for an upload that brings whole commands, or is of a session in the cloud: one whose kept answers are worth reading first. */
export function mayNeedNaming(upload: Upload): boolean {
  const s = upload.session;
  return s?.runtime?.kind === "cloud" || (s?.tool_calls ?? []).some((call) => typeof call?.command === "string");
}

/**
 * An upload without its whole commands, and with only answers that look
 * like answers (labels, confidence and model). Whatever stores an upload
 * stores this (`storeUpload`), so that no way in keeps one, or anything else
 * in an answer's place.
 */
export function withoutCommands(upload: Upload): Upload {
  const calls = upload.session?.tool_calls;
  if (!Array.isArray(calls)) return upload;
  let changed = false;
  const stripped = calls.map((call) => {
    if (call == null || typeof call !== "object") return call;
    const answer = call.activity === undefined ? undefined : answerOf(call.activity);
    if (!("command" in call) && answer === call.activity) return call;
    changed = true;
    const { command: _, activity: __, ...rest } = call;
    return answer ? { ...rest, activity: answer } : rest;
  });
  return changed ? { ...upload, session: { ...upload.session, tool_calls: stripped } } : upload;
}

/**
 * The upload as it is stored: without any whole command, and with what the
 * model says of each one it brought. `kept` is what was said of the
 * session's calls before, by tool call: an answer of this model stands, so a
 * command is asked about once however often its session is uploaded, and an
 * upload that brings no commands (its sandbox could not ask whether they are
 * read) does not lose what is known. Without a model the commands are only
 * taken out.
 */
export async function named(
  upload: Upload,
  kept: Kept,
  activity: Activity | null,
  until = Date.now() + MOST_MS,
  org = "",
): Promise<Upload> {
  const calls = upload.session?.tool_calls;
  if (!Array.isArray(calls)) return upload;
  // Only a cloud session's commands are read: one from a person's own machine has none to send, and one that does all the same is not kept either.
  const reads = activity !== null && upload.session?.runtime?.kind === "cloud";
  const asked: { at: number; command: string; again: boolean }[] = [];
  const out: Call[] = calls.map((call, at) => {
    if (call == null || typeof call !== "object") return call;
    const { command, activity: sent, ...rest } = call;
    const was = previousAnswer(kept, call);
    // What the collector's own model said is what it sent, if it looks like an answer (labels shaped as activities' names, never text of the
    // command), and only that of it. What does not is no answer.
    const own = sent === undefined ? undefined : answerOf(sent);
    if (own) return { ...rest, activity: own };
    const tried = reads && was && NOT_AGAIN.has(callKey(org, upload, call, activity.model));
    // An answer of this model stands, but for one without labels or confidence, which is asked once more: it may not have been read in time
    // because of the worker, and not the command.
    const stands = was?.model === activity?.model && !unread(was);
    if (reads && !tried && typeof command === "string" && command.trim() && !stands) asked.push({ at, command, again: unread(was) });
    if (!was) return rest;
    CARRIED.add(was);
    return { ...rest, activity: was };
  });
  if (activity && asked.length) {
    // The same command run again is asked about once.
    const distinct = [...new Set(asked.map((a) => a.command))];
    const answers = await activity.name(distinct, until);
    const said = new Map(distinct.map((command, i) => [command, answers[i] ?? null]));
    for (const { at, command, again } of asked) {
      const answer = said.get(command);
      // Not reached in the upload's time: asked with the next.
      if (!answer) continue;
      const call = out[at] as Call;
      // Asked once more, and still not read (in time, or at all): not again. An answer is stored, and needs no such note.
      if (again && unread(answer)) notAgain(callKey(org, upload, call, answer.model));
      // A command that took too long has no answer to put in place of one given before, and is not asked again meanwhile.
      if (LATE.has(answer) && isNamed(call.activity)) {
        notAgain(callKey(org, upload, call, answer.model));
        continue;
      }
      out[at] = { ...call, activity: answer };
    }
  }
  return { ...upload, session: { ...upload.session, tool_calls: out } };
}

/**
 * `session` with what was said of its calls before, for each call that
 * brings no answer of its own, or only one put back from what was read
 * before it waited (`CARRIED`). For the moment a session is stored: another
 * upload of it may have stored answers while this one waited for the model,
 * and what replaces them must not have fewer, or older ones.
 */
export function withKept<S extends NonNullable<Upload["session"]>>(session: S, kept: Kept): S {
  const calls = session.tool_calls;
  if (!Array.isArray(calls) || kept.size === 0) return session;
  let changed = false;
  const out = calls.map((call) => {
    const stale = !isNamed(call?.activity) || CARRIED.has(call.activity);
    const was = call && stale ? previousAnswer(kept, call) : undefined;
    if (!was) return call;
    changed = true;
    return { ...call, activity: was };
  });
  return changed ? { ...session, tool_calls: out } : session;
}

/** What was said of a kept session's calls, by tool call: read from its payload. */
export function keptActivities(toolCalls: unknown): Kept {
  const kept: Kept = new Map();
  // A driver may hand JSON over as text.
  if (typeof toolCalls === "string") toolCalls = JSON.parse(toolCalls);
  if (!Array.isArray(toolCalls)) return kept;
  for (const call of toolCalls as Call[]) {
    if (call && typeof call.tool_use_id === "string" && isNamed(call.activity)) kept.set(call.tool_use_id, { key: call.retry_key, answer: call.activity });
  }
  return kept;
}
