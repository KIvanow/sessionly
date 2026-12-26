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
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
   * What each command was doing, in their order. None for one that was not
   * asked: the time (`until`, as `Date.now()` counts) was up, or the worker
   * could not be started.
   */
  name(commands: string[], until: number): Promise<(Named | null)[]>;
  /** Stop the worker, if it runs. */
  stop(): void;
}

/** How long one upload may wait for the model. The rest is asked when the session is uploaded next: a cloud session is, at each turn's end. */
export const MOST_MS = 15_000;
/** The worker is stopped after this long with nothing to ask, and its memory given back. */
const IDLE_MS = 10 * 60_000;
/** After failing to start, it is not tried again for this long. */
const AGAIN_MS = 5 * 60_000;

/**
 * The model the environment names, or none. A folder that is named and is
 * not a model is said, and the server runs without: commands are then
 * neither asked for nor read.
 */
export function activityFrom(env: NodeJS.ProcessEnv, say: (line: string) => void = console.warn): Activity | null {
  const dir = env.SESSIONLY_ACTIVITY_DIR?.trim();
  if (!dir) return null;
  const worker = env.SESSIONLY_ACTIVITY_WORKER?.trim() || join(dir, "sessionly-activity");
  let model: unknown;
  try {
    model = JSON.parse(readFileSync(join(dir, "policy.json"), "utf8")).model;
  } catch {
    model = undefined;
  }
  // A worker named without a folder is looked for where commands are (PATH).
  const missing = ["model.onnx", "tokenizer.json"].filter((file) => !existsSync(join(dir, file)));
  if (typeof model !== "string" || !model || missing.length || (worker.includes("/") && !existsSync(worker))) {
    say(`SESSIONLY_ACTIVITY_DIR (${dir}) is not a model with its worker: what shell commands were doing is not named here.`);
    return null;
  }
  return workerActivity(model, worker, dir);
}

/** That the time an upload had for the model ran out while the worker was waited for. */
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

/** The model as a worker process: one line in, one line out, one command at a time. */
export function workerActivity(model: string, worker: string, dir: string, { idleMs = IDLE_MS, againMs = AGAIN_MS } = {}): Activity {
  let running: { child: ChildProcessWithoutNullStreams; lines: AsyncIterator<string> } | null = null;
  let failedAt: number | null = null;
  let idle: NodeJS.Timeout | null = null;
  // One upload's commands at a time: the worker answers in the order it was asked.
  let last: Promise<unknown> = Promise.resolve();

  const stop = () => {
    if (idle) clearTimeout(idle);
    idle = null;
    running?.child.kill();
    running = null;
  };
  const start = async (until: number) => {
    const child = spawn(worker, [dir], { stdio: ["pipe", "pipe", "pipe"] });
    let said = "";
    child.stderr.on("data", (chunk: Buffer) => {
      if (said.length < 2000) said += chunk.toString();
    });
    // A worker that is gone: writing to it must not end the server.
    child.stdin.on("error", () => {});
    const started = new Promise<never>((_, reject) => child.once("error", reject));
    started.catch(() => {});
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    // Its first line, once the model is loaded.
    let first: IteratorResult<string>;
    try {
      first = await within(Promise.race([lines.next(), started]), until);
    } catch (err) {
      child.kill();
      throw err;
    }
    if (first.done) {
      child.kill();
      throw new Error(said.trim() || "the worker stopped before it was ready");
    }
    child.once("exit", () => {
      if (running?.child === child) running = null;
    });
    return { child, lines };
  };
  const ask = async (commands: string[], until: number): Promise<(Named | null)[]> => {
    const answers: (Named | null)[] = commands.map(() => null);
    if (idle) clearTimeout(idle);
    try {
      for (const [i, command] of commands.entries()) {
        if (Date.now() >= until) break;
        if (!running) {
          if (failedAt !== null && Date.now() - failedAt < againMs) break;
          running = await start(until);
          failedAt = null;
        }
        running.child.stdin.write(`${JSON.stringify(command)}\n`);
        const line = await within(running.lines.next(), until);
        if (line.done) throw new Error("the worker stopped");
        const answer = JSON.parse(line.value) as { labels?: unknown; confidence?: unknown; error?: unknown };
        // One command it could not read is left without an answer; the rest are still asked.
        if (answer.error !== undefined) continue;
        const labels = Array.isArray(answer.labels) && answer.labels.every((l) => typeof l === "string") ? (answer.labels as string[]) : null;
        const confidence = typeof answer.confidence === "number" ? Math.round(answer.confidence * 1e4) / 1e4 : 0;
        answers[i] = { labels, confidence, model };
      }
    } catch (err) {
      // Out of time is no failure of the worker's: it is started again for the next upload. It is
      // stopped all the same, since what it says late would be taken for the next command's answer.
      if (!(err instanceof Late)) {
        console.error("naming what shell commands were doing failed:", err instanceof Error ? err.message : err);
        failedAt = Date.now();
      }
      running?.child.kill();
      running = null;
    }
    if (running) {
      idle = setTimeout(stop, idleMs);
      idle.unref();
    }
    return answers;
  };
  return {
    model,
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

/** True for an upload that brings whole commands, or is of a session in the cloud: one whose kept answers are worth reading first. */
export function mayNeedNaming(upload: Upload): boolean {
  const s = upload.session;
  return s?.runtime?.kind === "cloud" || (s?.tool_calls ?? []).some((call) => typeof call?.command === "string");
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
export async function named(upload: Upload, kept: Map<string, Named>, activity: Activity | null, until = Date.now() + MOST_MS): Promise<Upload> {
  const calls = upload.session?.tool_calls;
  if (!Array.isArray(calls)) return upload;
  const asked: { at: number; command: string }[] = [];
  const out: Call[] = calls.map((call, at) => {
    if (call == null || typeof call !== "object") return call;
    const { command, ...rest } = call;
    const was = typeof call.tool_use_id === "string" ? kept.get(call.tool_use_id) : undefined;
    // What the collector's own model said is what it sent.
    if (isNamed(call.activity)) return rest;
    if (activity && typeof command === "string" && command.trim() && was?.model !== activity.model) asked.push({ at, command });
    return was ? { ...rest, activity: was } : rest;
  });
  if (activity && asked.length) {
    const answers = await activity.name(
      asked.map((a) => a.command),
      until,
    );
    for (const [i, answer] of answers.entries()) {
      if (answer) out[asked[i]!.at] = { ...out[asked[i]!.at]!, activity: answer };
    }
  }
  return { ...upload, session: { ...upload.session, tool_calls: out } };
}

/**
 * `session` with what was said of its calls before, for each call that
 * brings no answer of its own. For the moment a session is stored: another
 * upload of it may have stored answers while this one waited for the model,
 * and what replaces them must not have fewer.
 */
export function withKept<S extends NonNullable<Upload["session"]>>(session: S, kept: Map<string, Named>): S {
  const calls = session.tool_calls;
  if (!Array.isArray(calls) || kept.size === 0) return session;
  let changed = false;
  const out = calls.map((call) => {
    const was = call && typeof call.tool_use_id === "string" && !isNamed(call.activity) ? kept.get(call.tool_use_id) : undefined;
    if (!was) return call;
    changed = true;
    return { ...call, activity: was };
  });
  return changed ? { ...session, tool_calls: out } : session;
}

/** What was said of a kept session's calls, by tool call: read from its payload. */
export function keptActivities(toolCalls: unknown): Map<string, Named> {
  const kept = new Map<string, Named>();
  // A driver may hand JSON over as text.
  if (typeof toolCalls === "string") toolCalls = JSON.parse(toolCalls);
  if (!Array.isArray(toolCalls)) return kept;
  for (const call of toolCalls as Call[]) {
    if (call && typeof call.tool_use_id === "string" && isNamed(call.activity)) kept.set(call.tool_use_id, call.activity);
  }
  return kept;
}
