// How numbers, times and names are shown. Pure functions, tested in test/.
import { costIsFloor, MIN_N, pricedNothing, type KeptAt, type OutcomeCheckpoint, type OutcomesAt, type RetryCoverage, type RetryReason, type RewriteCheckpoint, type RewriteTotals, type ToolCall } from "@sessionly/schema";

const whole = new Intl.NumberFormat("en-US");

const RETRY_REASON: Record<RetryReason, string> = {
  cursor: "Cursor does not reliably record failures.",
  grok_edit: "Grok file edits are not checked for retries.",
  missing_command_key: "Some shell commands have no retry key. Older collectors omit it.",
  missing_input: "Some calls have no input hash.",
  missing_turn: "Some calls have no turn recorded.",
  patch_part: "These edits were counted with the first file of their patch.",
  no_calls: "No tool calls recorded.",
};

export function retryReason(reasons: RetryReason[] | null | undefined): string {
  return reasons == null ? "Retries not counted yet." : reasons.map(reason => RETRY_REASON[reason]).join(" ");
}

export function retryRate(n: number | null): string {
  if (n == null) return "–";
  return n > 0 && n < 0.01 ? "<0.01" : n.toFixed(2);
}

export function retryCoverage(coverage: RetryCoverage): string {
  const { uncounted, pending, partial } = coverage;
  return [
    pending && `${count(pending)} pending`,
    uncounted > pending && `${count(uncounted - pending)} without usable calls`,
    partial && `${count(partial)} partly counted`,
  ].filter(Boolean).join(", ");
}

/** 1284 -> "1,284" */
export function count(n: number): string {
  return whole.format(Math.round(n));
}

/** A count with its word: 1 -> "1 prompt", 2 -> "2 prompts", 1284 -> "1,284 prompts". */
export function counted(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${Math.round(n) === 1 ? one : many}`;
}

/** 1284 -> "1,284", 12940 -> "12.9K", 4200000 -> "4.2M" */
export function compact(n: number): string {
  const abs = Math.abs(n);
  if (abs < 10_000) return count(n);
  if (abs < 1_000_000) return `${trim(n / 1_000)}K`;
  return `${trim(n / 1_000_000)}M`;
}

function trim(n: number): string {
  return n.toFixed(Math.abs(n) < 100 ? 1 : 0).replace(/\.0$/, "");
}

/** Dollars: "$0.0042" below a cent, otherwise "$1,234.56". */
export function usd(n: number): string {
  if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** What one line cost, or a small share: under a dollar, the two digits that say something. "$0.015", "$0.000042". */
export function usdEach(n: number): string {
  if (n >= 1 || n <= 0) return usd(n);
  const two = Number(n.toPrecision(2));
  return `$${two.toFixed(Math.min(8, Math.max(2, 1 - Math.floor(Math.log10(two)))))}`;
}

/** Dollars for a headline or an axis: "$4.20", "$1,284", "$12.9K". */
export function usdCompact(n: number): string {
  if (Math.abs(n) < 100) return usd(n);
  return `$${compact(n)}`;
}

/** A cost that may be missing, or an estimate (marked with ~), or a floor ("at least"): one that leaves requests out. */
export function cost(value: number | null, source: string | null, show: (n: number) => string = usd, floor = false): string {
  if (value == null) return "–";
  return `${floor ? "at least " : ""}${source === "recorded" ? "" : "~"}${show(value)}`;
}

/**
 * A session's cost as its record has it. None for a partial estimate that
 * priced nothing (`pricedNothing` in @sessionly/schema); a floor for one that
 * leaves requests out (`costIsFloor`).
 * `unpriced` is the models without a known price it used, where the cost
 * leaves them out or there is none.
 */
export function sessionCost(s: {
  cost?: { total_usd?: number; source?: string; unpriced_requests?: number } | null;
  usage?: { model?: string; estimated_cost_usd?: number | null }[];
}): { usd: number | null; source: string | null; floor: boolean; unpriced: string[] } {
  const usage = s.usage ?? [];
  const c = s.cost;
  const partial = costIsFloor(c);
  const nothing = pricedNothing(c, usage);
  const known = c != null && !nothing;
  // Where a partial estimate priced nothing, none of its models has a price: Codex priced a response with no tokens at nothing.
  const unpriced = (known && !partial ? [] : usage)
    .filter((u) => u.model && (nothing || u.estimated_cost_usd == null))
    .map((u) => u.model!);
  return known
    ? { usd: c.total_usd ?? 0, source: c.source ?? null, floor: partial, unpriced }
    : { usd: null, source: null, floor: false, unpriced };
}

/** 7000 -> "7s", 843000 -> "14m 3s", 203760000 -> "56h 36m" */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Active time, or a dash where none was recorded: Cursor records no turn lengths. */
export function activeTime(ms: number): string {
  return ms > 0 ? duration(ms) : "–";
}

/**
 * What a session and an active hour cost, over the sessions that have a cost
 * figure: one without is not one that cost nothing, so it is in neither, and
 * its active time is not in the hour. Nor is the cost of a session with no
 * active time recorded (Cursor's): the hour is the cost and the time of the
 * same sessions. `priced` is how many have a cost; with none there is no cost
 * to show, and both are null. No hour where those sessions have no active time.
 */
export function costRates(total: {
  cost_usd: number;
  sessions: number;
  sessions_without_cost: number;
  sessions_with_cost_partial?: number;
  active_ms_with_cost: number;
  cost_usd_active: number;
}): {
  priced: number;
  session: number | null;
  hour: number | null;
  /** Whether a session of them leaves requests out: each is then a floor. */
  floor: boolean;
} {
  const priced = Math.max(0, total.sessions - total.sessions_without_cost);
  return {
    priced,
    session: priced > 0 ? total.cost_usd / priced : null,
    hour: priced > 0 && total.active_ms_with_cost > 0 ? total.cost_usd_active / (total.active_ms_with_cost / 3_600_000) : null,
    floor: priced > 0 && (total.sessions_with_cost_partial ?? 0) > 0,
  };
}

/**
 * The cost at the top of the Overview: compact, with the full amount on
 * hover, and a floor where a session of it leaves requests out. With no
 * session that has a cost figure, a dash.
 */
export function headlineCost(total: Parameters<typeof costRates>[0]): { figure: string; floor: boolean; title: string | null } {
  const rates = costRates(total);
  if (rates.priced === 0) return { figure: "–", floor: false, title: null };
  return { figure: usdCompact(total.cost_usd), floor: rates.floor, title: atLeast(rates.floor, total.cost_usd) };
}

/** Dollars, read "at least" where they are a floor. */
export function atLeast(floor: boolean, n: number): string {
  return `${floor ? "at least " : ""}${usd(n)}`;
}

/**
 * Whether none of a group's sessions has a cost figure: there is then no cost
 * to show, and not one of nothing. Unless something was spent in it all the
 * same: by day, a session that started on another day spent on it.
 */
export function unpriced(g: { cost_usd?: number; sessions: number; sessions_without_cost: number }): boolean {
  return g.sessions > 0 && g.sessions_without_cost === g.sessions && !((g.cost_usd ?? 0) > 0);
}

/** A group's cost, or a dash if none of its sessions has a cost figure. "At least" when one of them leaves requests out. */
export function groupCost(g: { cost_usd: number; sessions: number; sessions_without_cost: number; sessions_with_cost_partial?: number }): string {
  if (unpriced(g)) return "–";
  return `${(g.sessions_with_cost_partial ?? 0) > 0 ? "at least " : ""}${usd(g.cost_usd)}`;
}

const TOOL_NAMES: Record<string, string> = { "claude-code": "Claude Code", cursor: "Cursor", grok: "Grok", codex: "Codex", opencode: "OpenCode" };

/** "claude-code" -> "Claude Code"; an agent this dashboard doesn't know keeps its id. */
export function toolName(source: string): string {
  return Object.hasOwn(TOOL_NAMES, source) ? TOOL_NAMES[source]! : source;
}

/** "claude-opus-5-5" -> "opus-5-5" */
export function modelName(model: string): string {
  return model.replace(/^claude-/, "");
}

/** A total over a number of things, to one decimal: 3 over 2 -> "1.5"; over none -> "–" */
export function average(total: number, over: number): string {
  return over > 0 ? (total / over).toFixed(1).replace(/\.0$/, "") : "–";
}

/** 0.4183 -> "42%"; null -> "–" */
export function percent(share: number | null): string {
  return share == null || Number.isNaN(share) ? "–" : `${Math.round(share * 100)}%`;
}

/** A share of lines as a percentage: "100%" only for all of them, "0%" only for none. */
export function shareOf(part: number, wholeAmount: number): string {
  if (!(wholeAmount > 0)) return "–";
  const rounded = Math.round((part / wholeAmount) * 100);
  return `${part < wholeAmount ? Math.min(rounded, 99) : rounded}%`.replace(/^0%$/, part > 0 ? "1%" : "0%");
}

export function share(part: number, wholeAmount: number): number | null {
  return wholeAmount > 0 ? part / wholeAmount : null;
}

/** Share of measured files that were rewritten. */
export function rewriteRate(r: RewriteTotals | null | undefined): number | null {
  return r ? share(r.files_rewritten, r.files_measured) : null;
}

/** Share of the agent's lines that are still there. */
export function linesKept(r: RewriteTotals | null | undefined): number | null {
  return r ? share(r.lines_surviving, r.lines_added) : null;
}

/**
 * Below this many sessions counted at an age, a share of them says little:
 * shown as "too few". The comparison's least number (`MIN_N`), so that the
 * two never disagree on whether there are enough.
 */
export const MIN_SESSIONS = MIN_N;

/**
 * Share of the agent's lines that were still there at a fixed age, over the
 * sessions measured at that age: "91%"; "too few" below `MIN_SESSIONS`; a
 * dash when none was.
 */
export function keptAt(k: KeptAt | null | undefined): string {
  if (!k || k.sessions_reached <= 0) return "–";
  if (k.sessions_reached < MIN_SESSIONS) return "too few";
  return percent(share(k.lines_surviving, k.lines_added));
}

/** How many sessions that figure is of: "12 of 40 sessions"; nothing where there is no session. */
export function keptOf(k: Pick<KeptAt, "sessions_reached" | "sessions_total"> | null | undefined): string {
  if (!k || k.sessions_total <= 0) return "";
  return `${count(k.sessions_reached)} of ${count(k.sessions_total)} ${k.sessions_total === 1 ? "session" : "sessions"}`;
}

/** Of the sessions counted at an age, k of them as a share; below `MIN_SESSIONS`, the count and "too few", or a dash for none; a dash with none counted. */
function ofSessions(k: number, o: OutcomesAt | null | undefined): string {
  if (!o || o.sessions_reached <= 0) return "–";
  if (o.sessions_reached < MIN_SESSIONS) return k > 0 ? `${count(k)} (too few)` : "–";
  return percent(share(k, o.sessions_reached));
}

/**
 * Of the sessions counted at an age, the share a later fix commit changed
 * lines of by then ("changed by a fix"), or a dash when none was counted.
 */
export function fixedAt(o: OutcomesAt | null | undefined): string {
  return ofSessions(o?.sessions_with_fix ?? 0, o);
}

/** Of the sessions counted at an age, the share reverted by then and not relanded, or a dash. */
export function revertedAt(o: OutcomesAt | null | undefined): string {
  return ofSessions(o?.sessions_reverted ?? 0, o);
}

/**
 * Of the agent lines tracked at an age, those fix commits changed, per
 * 1,000: "15.0 lines changed by fixes per 1,000"; empty with none tracked,
 * or with fewer than `MIN_SESSIONS` sessions counted, as the share beside it.
 */
export function fixedPerThousand(o: Pick<OutcomesAt, "lines_fixed" | "lines_tracked" | "sessions_reached"> | null | undefined): string {
  if (!o || o.lines_tracked <= 0 || o.sessions_reached < MIN_SESSIONS) return "";
  return `${((o.lines_fixed / o.lines_tracked) * 1000).toFixed(1)} lines changed by fixes per 1,000 tracked`;
}

/**
 * Of an age's fix commits, the ones other agents' sessions made, by agent, and
 * the rest; empty when no agent's session made any. Only sessions on the same
 * machine are known, so the rest may be a teammate's agent as well as a person.
 */
export function fixesBy(o: { fix_commits?: number; by_agent?: readonly { source?: string; fix_commits?: number }[] | null }): string {
  const by = (o.by_agent ?? []).filter((b) => (b.fix_commits ?? 0) > 0);
  if (by.length === 0) return "";
  const rest = Math.max(0, (o.fix_commits ?? 0) - by.reduce((n, b) => n + (b.fix_commits ?? 0), 0));
  const parts = by.map((b) => `${count(b.fix_commits ?? 0)} by ${toolName(b.source ?? "")}`);
  if (rest > 0) parts.push(`${count(rest)} by no agent known`);
  return parts.join(", ");
}

/**
 * What later commits did to a session's lines by one age, in a few words.
 * Where no commit read had its lines, none could change them: that is said,
 * not "nothing". A collector that does not say how many landed is taken at
 * its counts.
 */
export function laterWords(o: OutcomeCheckpoint): string {
  const parts: string[] = [];
  if ((o.revert_commits ?? 0) > 0) parts.push(o.relanded ? "reverted, relanded" : "reverted");
  const fixes = o.fix_commits ?? 0;
  const by = fixesBy(o);
  if (fixes > 0) parts.push(`${count(fixes)} ${fixes === 1 ? "fix" : "fixes"}${by ? ` (${by})` : ""}`);
  const rework = o.rework_commits ?? 0;
  if (rework > 0) parts.push(`${count(rework)} rework`);
  if (parts.length) return parts.join(", ");
  return o.lines_landed === 0 ? "its lines were not found in the history read" : "nothing";
}

/** A count as a server sent it, or 0 for one that is no number. */
const sentCount = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);

/**
 * An age's counts as `laterWords` reads them: numbers, and of its agents the
 * entries that are ones. A server from before outcomes may have kept anything.
 */
function laterCounts(o: OutcomeCheckpoint): OutcomeCheckpoint {
  return {
    checkpoint: o.checkpoint,
    // A number, or not said.
    lines_landed: typeof o.lines_landed === "number" ? o.lines_landed : null,
    fix_commits: sentCount(o.fix_commits),
    rework_commits: sentCount(o.rework_commits),
    revert_commits: sentCount(o.revert_commits),
    relanded: o.relanded === true,
    age_seconds: sentCount(o.age_seconds),
    by_agent: (Array.isArray(o.by_agent) ? o.by_agent : [])
      // One with no name, or anything else in its place, says nothing.
      .filter((b) => b && typeof b === "object" && typeof b.source === "string")
      .map((b) => ({ source: b.source, fix_commits: sentCount(b.fix_commits) })),
  };
}

/**
 * What later commits did to a session's lines at each fixed age: a dash for
 * an age not counted, and the day it was counted on when that was late.
 */
export function laterAges(outcomes: readonly OutcomeCheckpoint[] | null | undefined): { name: string; words: string; later: string; late: number | null; counted: boolean }[] {
  return KEPT_AGES.map(({ name, days, words }) => {
    // Of what a server sends, the counts only: a server from before them may have kept anything.
    const found = (Array.isArray(outcomes) ? outcomes : []).find((one) => one && typeof one === "object" && one.checkpoint === name);
    if (!found) return { name, words, later: "–", late: null, counted: false };
    const o = laterCounts(found);
    return { name, words, later: laterWords(o), late: takenLate(o.age_seconds ?? 0, days), counted: true };
  });
}

/** The ages a measurement is kept at, with each in days and in words. */
export const KEPT_AGES = [
  { name: "1d", days: 1, words: "1 day" },
  { name: "7d", days: 7, words: "7 days" },
  { name: "30d", days: 30, words: "30 days" },
] as const;

/** The day a measurement was taken on, when that was a day or more after the age it stands for; else null. */
export function takenLate(ageSeconds: number, days: number): number | null {
  const day = Math.floor(ageSeconds / 86_400);
  return day > days ? day : null;
}

/**
 * A session's lines at each fixed age after it ended: the share still
 * there, or a dash for an age it has not reached or was not measured at,
 * and the day it was measured on when that was later than the age.
 */
export function keptAges(checkpoints: readonly RewriteCheckpoint[] | null | undefined): { name: string; words: string; kept: string; late: number | null; lines: number | null }[] {
  return KEPT_AGES.map(({ name, days, words }) => {
    // A server from before checkpoints kept in the payload what it was sent: of it, the numbers only.
    const c = (Array.isArray(checkpoints) ? checkpoints : []).find((one) => one && typeof one === "object" && one.checkpoint === name);
    if (!c) return { name, words, kept: "–", late: null, lines: null };
    const added = sentCount(c.added);
    return {
      name,
      words,
      kept: percent(share(sentCount(c.surviving), added)),
      late: takenLate(sentCount(c.age_seconds), days),
      lines: added,
    };
  });
}

/**
 * A session's calls by tool, the most called first: `failed` those that
 * failed, which add up to the session's own count of failures; `unfinished`
 * those that came to no result of either kind (denied, rejected, interrupted,
 * no result, or not known), counted apart.
 */
export function toolRows(
  calls: readonly Pick<ToolCall, "tool" | "status" | "duration_ms">[] | null | undefined,
): { tool: string; calls: number; failed: number; unfinished: number; ms: number }[] {
  const rows = new Map<string, { tool: string; calls: number; failed: number; unfinished: number; ms: number }>();
  for (const call of calls ?? []) {
    const tool = call.tool ?? "?";
    const row = rows.get(tool) ?? { tool, calls: 0, failed: 0, unfinished: 0, ms: 0 };
    row.calls += 1;
    if (call.status === "failed") row.failed += 1;
    else if (call.status !== "ok") row.unfinished += 1;
    row.ms += call.duration_ms ?? 0;
    rows.set(tool, row);
  }
  return [...rows.values()].sort((a, b) => b.calls - a.calls);
}

/**
 * What a session's shell commands were doing, as a model named it
 * (`activity` on a call): how many commands each activity was in, most
 * first, with those that failed and the time they took. A command can be in
 * several, so the rows add up to more than `named`. `unnamed` are the shell
 * commands with no answer: the model was not sure, or none looked. None where
 * no command of the session was looked at.
 */
export function activityRows(
  calls: readonly Pick<ToolCall, "tool" | "status" | "duration_ms" | "activity">[] | null | undefined,
): { rows: { activity: string; commands: number; failed: number; ms: number }[]; named: number; unnamed: number; models: string[] } | null {
  // Every agent's shell tool as the record names it, and Cursor's own where its hooks saw the call.
  const shell = (calls ?? []).filter((call) => call.tool === "Bash" || call.tool === "Shell");
  if (!shell.some((call) => call.activity)) return null;
  const rows = new Map<string, { activity: string; commands: number; failed: number; ms: number }>();
  const models = new Set<string>();
  let named = 0;
  for (const call of shell) {
    const labels = call.activity?.labels;
    if (!labels?.length) continue;
    named += 1;
    if (call.activity?.model) models.add(call.activity.model);
    for (const activity of new Set(labels)) {
      const row = rows.get(activity) ?? { activity, commands: 0, failed: 0, ms: 0 };
      row.commands += 1;
      if (call.status === "failed") row.failed += 1;
      row.ms += call.duration_ms ?? 0;
      rows.set(activity, row);
    }
  }
  return {
    rows: [...rows.values()].sort((a, b) => b.commands - a.commands || a.activity.localeCompare(b.activity)),
    named,
    unnamed: shell.length - named,
    models: [...models].sort(),
  };
}

/** "github.com/acme/web" -> "acme/web"; "~/src/thing" -> "src/thing" */
export function repoName(repo: string | null): string {
  if (!repo) return "–";
  if (repo === "~") return "home directory";
  // What sessions in no repository are grouped under (`UNKNOWN` in the server's sessions.ts).
  if (repo === "(unknown)") return "no repository";
  const parts = repo.split("/").filter((p) => p && p !== "~");
  return parts.slice(-2).join("/") || repo;
}

/**
 * How a list of repositories to choose from names each: as `repoName` does,
 * and in full where two would read the same (`github.com/acme/web` and
 * `gitlab.com/acme/web`).
 */
export function repoChoiceName(repos: readonly string[]): (repo: string) => string {
  const seen = new Map<string, number>();
  for (const r of repos) seen.set(repoName(r), (seen.get(repoName(r)) ?? 0) + 1);
  return (repo) => {
    const short = repoName(repo);
    return (seen.get(short) ?? 0) > 1 ? repo : short;
  };
}

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
});

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "–";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "–" : dateTimeFormat.format(date);
}

/** "2026-11-13" -> "Nov 13" (the key is a UTC day; no time zone shift) */
export function dayLabel(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export interface Bucket {
  /** First day of the bucket, YYYY-MM-DD. */
  start: string;
  /** "day" or "week" */
  span: "day" | "week";
  cost_usd: number;
  sessions: number;
  /** Of those, the ones with no cost figure: all of them is no cost to show (`groupCost`). */
  sessions_without_cost: number;
  /** And the ones whose cost leaves requests out: the cost is then a floor. */
  sessions_with_cost_partial: number;
}

const DAY_MS = 86_400_000;

/**
 * A continuous series for the cost chart: every day from the first to the
 * last with data, including days with nothing. Long ranges are grouped into
 * weeks (starting Monday) so the bars stay readable.
 */
export function costSeries(
  days: { key: string; cost_usd: number; sessions: number; sessions_without_cost: number; sessions_with_cost_partial?: number }[],
  maxBars = 92,
): Bucket[] {
  const dated = days
    .map((d) => ({ ...d, t: Date.parse(`${d.key}T00:00:00Z`) }))
    .filter((d) => !Number.isNaN(d.t))
    .sort((a, b) => a.t - b.t);
  if (dated.length === 0) return [];
  const first = dated[0]!.t;
  const last = dated[dated.length - 1]!.t;
  const weekly = (last - first) / DAY_MS + 1 > maxBars;
  const step = weekly ? 7 * DAY_MS : DAY_MS;
  // Monday of the first week: 1970-01-01 was a Thursday.
  const origin = weekly ? first - ((Math.floor(first / DAY_MS) + 3) % 7) * DAY_MS : first;
  const buckets: Bucket[] = [];
  for (let t = origin; t <= last; t += step) {
    buckets.push({
      start: new Date(t).toISOString().slice(0, 10),
      span: weekly ? "week" : "day",
      cost_usd: 0,
      sessions: 0,
      sessions_without_cost: 0,
      sessions_with_cost_partial: 0,
    });
  }
  for (const d of dated) {
    const bucket = buckets[Math.floor((d.t - origin) / step)]!;
    bucket.cost_usd += d.cost_usd;
    bucket.sessions += d.sessions;
    bucket.sessions_without_cost += d.sessions_without_cost;
    bucket.sessions_with_cost_partial += d.sessions_with_cost_partial ?? 0;
  }
  return buckets;
}

/** Round tick values from 0 up to at least `max`: [0, 50, 100, 150]. */
export function ticks(max: number, target = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const rough = max / target;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= rough)!;
  const out: number[] = [];
  for (let v = 0; v < max + step - 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}
