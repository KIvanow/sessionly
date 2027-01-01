// The columns of the Compare page's tables, each in one place: what it is
// called, what it means, when there is something to show in it, and its
// cell. Another table's columns (pull requests, later commits) are added
// here under their own group, and the page shows them where it has them.
import type { Compare, CompareGroup, CompareStat } from "@sessionly/schema";
import type { ReactNode } from "react";
import { costBasis, skewed, statCell } from "./comparison.ts";
import { count, percent, retryCoverage, retryRate, retryReason, unpriced, usd, usdEach } from "./format.ts";

export interface ColumnDef {
  id: string;
  group: "mix" | "sessions" | "pulls" | "outcomes" | "version";
  label: (c: Compare) => string;
  /** What it is and what to keep in mind, on its heading. */
  help: string;
  /** False: not shown. */
  available: (c: Compare) => boolean;
  cell: (g: CompareGroup, c: Compare) => ReactNode;
  /** May go on a card to share, once there is one. */
  card?: boolean;
}

const always = () => true;

/** A cost that includes an estimate is marked as one, as everywhere else on the dashboard. */
const estimated = (g: CompareGroup) => g.sessions.cost_basis.estimated > 0;

/** A figure with its median, its sample size and what that means: never a number below the least. */
function Figure({
  stat,
  show,
  estimate = false,
  median = true,
  skew = true,
  more,
}: {
  stat: CompareStat;
  show: (n: number) => string;
  estimate?: boolean;
  median?: boolean;
  /** False where the first figure and the quartiles are of different sessions, so that one outside the other says nothing. */
  skew?: boolean;
  more?: ReactNode;
}) {
  const cell = statCell(stat, show, median);
  const mark = estimate && cell.text !== "–" ? "~" : "";
  return (
    <span title={cell.title || undefined}>
      {mark}
      {cell.text}
      {cell.median && <span className="under">{cell.median.replace("median ", `median ${mark}`)}</span>}
      <span className="under">
        {cell.under}
        {cell.marker && <> · <span className="chip">{cell.marker}</span></>}
        {skew && skewed(stat) && (
          <>
            {" "}·{" "}
            <span className="chip" title="The mean is outside the middle half of sessions: a few large ones drive it, and the median says more.">
              skewed
            </span>
          </>
        )}
      </span>
      {more}
    </span>
  );
}

const BASIS: Record<ReturnType<typeof costBasis>, { text: string; why: string }> = {
  recorded: { text: "recorded", why: "The agent's own cost figures." },
  estimated: { text: "estimated", why: "Estimates at API list prices from tokens: not what you were billed." },
  mixed: { text: "mixed", why: "Some of the agent's own figures, some estimates at API list prices: not what you were billed." },
  none: { text: "none", why: "No session here has a cost figure." },
};

export const COLUMNS: ColumnDef[] = [
  // Who and what is behind each row, before anything of how it went.
  {
    id: "mix-sessions",
    group: "mix",
    label: () => "Sessions",
    help: "Sessions in the row, after the filters and the controls.",
    available: always,
    cell: (g) => count(g.sessions.sessions),
  },
  {
    id: "people",
    group: "mix",
    label: () => "People",
    help: "People whose sessions these are.",
    available: always,
    cell: (g) => count(g.sessions.people),
  },
  {
    id: "repos",
    group: "mix",
    label: () => "Repositories",
    help: "Repositories the sessions ran in.",
    available: always,
    cell: (g) => count(g.sessions.repos),
  },
  {
    id: "top-repo",
    group: "mix",
    label: () => "In its main repository",
    help: "Of the sessions, the share in the repository the row has most sessions in. Near 100%, the row is mostly one repository's work.",
    available: always,
    cell: (g) => percent(g.sessions.top_repo_share),
  },
  {
    id: "task-size",
    group: "mix",
    label: () => "Lines added a session",
    help: "How large the work was: lines added in a session, blank and punctuation lines too. Not a measure of how good it was.",
    available: always,
    cell: (g) => <Figure stat={g.sessions.task_size_lines} show={count} />,
  },
  {
    id: "cloud",
    group: "mix",
    label: () => "In the cloud",
    help: "Of the sessions, the share that ran in the cloud.",
    available: (c) => c.groups.some((g) => (g.sessions.share_cloud ?? 0) > 0),
    cell: (g) => percent(g.sessions.share_cloud),
  },
  {
    id: "cost-basis",
    group: "mix",
    label: () => "Cost basis",
    help: "Where the costs are from. The agents' costs are not measured the same way: most are estimates at API list prices, not what you were billed.",
    available: always,
    cell: (g) => {
      const basis = BASIS[costBasis(g.sessions)];
      return (
        <span className="chip" title={basis.why}>
          {basis.text}
        </span>
      );
    },
  },

  // How the sessions went.
  {
    id: "sessions",
    group: "sessions",
    label: () => "Sessions",
    help: "Sessions in the row.",
    available: always,
    cell: (g) => count(g.sessions.sessions),
  },
  {
    id: "spend",
    group: "sessions",
    label: () => "Spend",
    help: "What the sessions with a cost figure cost. ~ marks a sum with estimates in it, at API list prices.",
    available: always,
    cell: (g) => (
      <>
        {unpriced(g.sessions) ? "–" : `${estimated(g) ? "~" : ""}${usd(g.sessions.spend_usd)}`}
        {g.sessions.sessions_without_cost > 0 && <span className="under">{count(g.sessions.sessions_without_cost)} without a cost</span>}
      </>
    ),
  },
  {
    id: "cost-per-session",
    group: "sessions",
    label: () => "Cost per session",
    help: "The mean over the sessions with a cost figure, and the median of them.",
    available: always,
    cell: (g) => <Figure stat={g.sessions.cost_per_session} show={usd} estimate={estimated(g)} />,
  },
  {
    id: "starting-context",
    group: "sessions",
    label: () => "Starting context (median tokens)",
    help: "First request including the first prompt. The middle half covers sessions with a known size.",
    available: (c) => c.groups.every((g) => g.sessions.starting_context != null),
    cell: (g) => {
      const stat = g.sessions.starting_context;
      const total = count(g.sessions.sessions);
      if (g.tool === "cursor") return <>Not known for Cursor<span className="under">0 of {total}</span></>;
      return <Figure stat={{ ...stat, value: stat.median }} show={count} median={false} skew={false}
        more={<span className="under">{count(stat.n)} of {total} known</span>} />;
    },
  },
  {
    id: "retries",
    group: "sessions",
    label: () => "Unchanged retries per 100 calls",
    help: "The same agent tried the same input again in one turn after a failure, with no file change between. Only calls that can be checked count.",
    available: (c) => c.groups.every((g) => g.sessions.unchanged_retries_per_100 != null),
    cell: (g) => {
      if (g.tool === "cursor") return <>–<span className="under retry-reason">{retryReason(["cursor"])}</span></>;
      const coverage = retryCoverage(g.sessions.retry_coverage);
      return <Figure stat={g.sessions.unchanged_retries_per_100} show={retryRate}
        more={coverage && <span className="under retry-reason">{coverage}</span>} />;
    },
  },
  {
    id: "kept",
    group: "sessions",
    label: (c) => `Lines kept at ${c.age.replace("d", c.age === "1d" ? " day" : " days")}`,
    help: "Of the tracked lines the agent added, the share still in the files at that age after each session ended: all their lines together, and the median session's own. Only sessions measured at that age with lines count.",
    available: always,
    cell: (g) => <Figure stat={g.sessions.kept} show={percent} />,
    card: true,
  },
  {
    id: "cost-per-kept-line",
    group: "sessions",
    label: () => "Cost per kept line",
    help:
      "What the sessions cost over the tracked lines they kept at that age, of the same sessions: only those measured then whose cost covers the whole session. " +
      "Those that kept no line are in the first figure and not in the median.",
    available: always,
    cell: (g) => {
      const ckl = g.sessions.cost_per_kept_line;
      return (
        <Figure
          stat={ckl}
          show={usdEach}
          estimate={estimated(g)}
          // The first figure has the sessions that kept none, the quartiles do not.
          skew={ckl.zero_kept === 0}
          more={
            <>
              {ckl.zero_kept > 0 && <span className="under">{count(ckl.zero_kept)} kept none</span>}
              {ckl.excluded_floor > 0 && (
                <span className="under" title="Their cost covers only part of the session: Cursor's turns before its hooks, or a model with no price.">
                  {count(ckl.excluded_floor)} left out, cost of part
                </span>
              )}
            </>
          }
        />
      );
    },
    card: true,
  },
  {
    id: "rewrite-rate",
    group: "sessions",
    label: () => "Files rewritten",
    help: "Of the files measured, the share where under half of the agent's lines survive, or that are gone. Only sessions that ended a week ago or more, so that this morning's is not set beside last month's.",
    available: always,
    cell: (g) => <Figure stat={g.sessions.rewrite_rate} show={percent} />,
  },
  {
    id: "kept-now",
    group: "sessions",
    label: () => "Lines kept now",
    help: "The same share as last measured, whenever that was: a session from this morning beside one from last month. The ages differ, so this compares less well than the column at a fixed age.",
    available: always,
    cell: (g) => (
      <span className="muted">
        <Figure stat={g.sessions.kept_now} show={percent} />
      </span>
    ),
  },
];
