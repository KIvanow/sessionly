import { MIN_N, LOW_N, type Compare } from "@sessionly/schema";
import { useEffect, useMemo, useState } from "react";
import {
  AGES,
  enoughToCompare,
  groupName,
  requestOf,
  chosenOf,
  cuts,
  fitted,
  settingsFrom,
  settingsQuery,
  sizeBounds,
  sizeOf,
  sizesOf,
  toggleTool,
  type Age,
  type Period,
  type Settings,
  type Size,
} from "./comparison.ts";
import { COLUMNS, type ColumnDef } from "./comparisonColumns.tsx";
import { count, counted, toolName } from "./format.ts";
import { Loader } from "./Loader.tsx";
import { useApi } from "./useApi.ts";

/** Where the comparison is explained. */
const DOCS = "https://docs.sessionly.dev/compare.html";

interface Props {
  token: string;
  /** Whether the viewer sees other people's sessions: an admin or a viewer does, a member their own. */
  showUsers: boolean;
  /** The people, repositories and places sessions ran there are to choose from. */
  users: string[];
  repos: string[];
  runtimes: string[];
  onSignOut: () => void;
}

/** The page's settings as its address has them now. */
const fromAddress = () => settingsFrom(window.location.hash.split("?")[1] ?? "");

const SIZE_NAMES: Record<Size, (t: [number, number]) => string> = {
  any: () => "Any size",
  small: (t) => (cuts(t)[0] === 2 ? "Small: 1 line" : `Small: under ${count(cuts(t)[0])} lines`),
  // To below the second cut, as the filter is: 17 to 39 where large begins at 40.
  medium: (t) => (cuts(t)[1] - cuts(t)[0] === 1 ? `Medium: ${count(cuts(t)[0])} lines` : `Medium: ${count(cuts(t)[0])} to ${count(cuts(t)[1] - 1)} lines`),
  large: (t) => `Large: ${count(cuts(t)[1])} lines or more`,
};

const BY_NAMES: Record<Settings["by"], string> = { tool: "Agent", tool_model: "Agent and model", tool_version: "Agent and version" };
const AGE_NAMES: Record<Age, string> = { "1d": "1 day", "7d": "7 days", "30d": "30 days" };

/** The agents side by side, with the sample size next to every figure. */
export function Comparison({ token, showUsers, users, repos, runtimes, onSignOut }: Props) {
  const [settings, setSettings] = useState<Settings>(fromAddress);
  const set = (change: Partial<Settings>) => setSettings((s) => ({ ...s, ...change }));
  // Kept in the address, so that a link keeps them; in place of what was there, so that Back leaves the page.
  useEffect(() => window.history.replaceState(null, "", `#/compare${settingsQuery(settings)}`), [settings]);
  // A link to the page with other settings, followed from the page.
  useEffect(() => {
    const onChange = () => window.location.hash.startsWith("#/compare") && setSettings(fromAddress());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  // Worked out as the settings change, not at each render: past the hour, a render would else ask again.
  const path = useMemo(() => requestOf(settings), [settings]);
  const answer = useApi<Compare>(token, path, onSignOut);
  const data = answer.data;
  const updating = answer.dataPath !== path;
  const tertiles = data?.cohort.lines_added_tertiles ?? null;
  const size = sizeOf(settings, tertiles);
  // The sizes that hold a session, and the one chosen, which stays to be seen and left even if it now holds none.
  const sizes = sizesOf(tertiles, data?.cohort.lines_added_sizes, size);
  // Agents chosen that are not here, and controls with one agent, are put right once the answer says which there are.
  useEffect(() => {
    if (!data || updating) return;
    const change = fitted(settings, data.cohort.tools_present);
    if (change) set(change);
  }, [data, updating, settings]);
  // A repository chosen elsewhere may have no sessions now: it stays a choice while it is chosen.
  const repoChoices = settings.repo && !repos.includes(settings.repo) ? [settings.repo, ...repos] : repos;
  // So may a person, from a link: shown as chosen, and to a member too, who could not else clear it.
  const userChoices = settings.user && !users.includes(settings.user) ? [settings.user, ...users] : users;

  const form = (
    <form className="filters" aria-label="Filters" onSubmit={(e) => e.preventDefault()}>
      <label>
        Period
        <select value={settings.period} onChange={(e) => set({ period: e.target.value as Period })}>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
          <option value="all">All time</option>
        </select>
      </label>
      {(showUsers || settings.user) && (
        <label>
          Person
          <select value={settings.user} onChange={(e) => set({ user: e.target.value })}>
            <option value="">Everyone</option>
            {userChoices.map((u) => (
              <option key={u}>{u}</option>
            ))}
          </select>
        </label>
      )}
      <label>
        Repository
        <select value={settings.repo} onChange={(e) => set({ repo: e.target.value })}>
          <option value="">All repositories</option>
          {repoChoices.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      </label>
      {(runtimes.length > 1 || settings.where) && (
        <label>
          Ran
          <select value={settings.where} onChange={(e) => set({ where: e.target.value as Settings["where"] })}>
            <option value="">Anywhere</option>
            <option value="local">On people's machines</option>
            <option value="cloud">In the cloud</option>
          </select>
        </label>
      )}
      <label>
        Task size
        <select
          value={size ?? "custom"}
          disabled={sizes.length === 1 && size === "any"}
          title={
            tertiles && sizes.length === 1
              ? "No size leaves a session under the controls chosen: nobody, or no repository, has two of these agents on tasks of one size."
              : "Lines added in a session, by the thirds of these sessions that added any: not sizes anyone chose. One that added none is in Any size only."
          }
          onChange={(e) => set(sizeBounds(e.target.value as Size, tertiles))}
        >
          {tertiles
            ? sizes.map((s) => (
                // Not while the next answer comes: these thirds are of the sessions before.
                <option key={s} value={s} disabled={updating && s !== "any"}>
                  {SIZE_NAMES[s](tertiles)}
                </option>
              ))
            : <option value="any">Any size</option>}
          {size === null && (
            <option value="custom" disabled>
              {settings.lines_min ?? 0} to {settings.lines_max === null ? "any" : `below ${settings.lines_max}`} lines
            </option>
          )}
        </select>
      </label>
      <label>
        Group by
        <select value={settings.by} onChange={(e) => set({ by: e.target.value as Settings["by"] })}>
          {Object.entries(BY_NAMES).map(([by, name]) => (
            <option key={by} value={by}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Lines kept at
        <select value={settings.age} onChange={(e) => set({ age: e.target.value as Age })}>
          {AGES.map((age) => (
            <option key={age} value={age}>
              {AGE_NAMES[age]}
            </option>
          ))}
        </select>
      </label>
    </form>
  );

  const present = data?.cohort.tools_present ?? [];
  const chosen = chosenOf(settings.tools, present);
  const controls = data && present.length > 1 && (
    <section className="like" aria-label="Like for like">
      <div className="pick" role="group" aria-label="Agents">
        {present.map((tool) => {
          const on = chosen.includes(tool);
          // Two at least: one alone is compared with nothing.
          const last = on && chosen.length <= 2;
          return (
            <button key={tool} type="button" aria-pressed={on} disabled={last} title={last ? "Two agents at least" : undefined} onClick={() => set({ tools: toggleTool(settings.tools, present, tool) })}>
              {toolName(tool)}
            </button>
          );
        })}
      </div>
      <label className="check">
        <input type="checkbox" checked={settings.common_users} onChange={(e) => set({ common_users: e.target.checked })} />
        Only people who used two or more of these agents
      </label>
      <label className="check">
        <input type="checkbox" checked={settings.common_repos} onChange={(e) => set({ common_repos: e.target.checked })} />
        Only repositories two or more of these agents worked in
      </label>
      {(settings.common_users || settings.common_repos) && (
        <p className="muted">
          {count(data.cohort.sessions)} of {counted(data.cohort.sessions_before_controls, "session")} kept by{" "}
          {settings.common_users && settings.common_repos ? "these controls" : "this control"}. The same person or repository on each side
          compares more fairly, on fewer sessions.
        </p>
      )}
      <details className="advanced">
        <summary>Lines added, by hand</summary>
        <span className="inline">
          <label>
            From
            <input type="number" min={0} step={1} value={settings.lines_min ?? ""} onChange={(e) => set({ lines_min: whole(e.target.value) })} />
          </label>
          <label>
            Below
            <input type="number" min={0} step={1} value={settings.lines_max ?? ""} onChange={(e) => set({ lines_max: whole(e.target.value) })} />
          </label>
        </span>
      </details>
    </section>
  );

  const top = (
    <>
      <Banner />
      {form}
      {controls}
    </>
  );
  // What was asked for under other settings stays, dimmed and said to be busy, until these settings' answer is in.
  if (answer.error && !updating) {
    return (
      <>
        {top}
        <p role="alert">{answer.error}</p>
      </>
    );
  }
  if (!data || (updating && answer.error)) {
    return (
      <>
        {top}
        <Loader />
      </>
    );
  }
  let body;
  if (data.cohort.tools_present.length === 0) {
    body = (
      <section className="card">
        <h2>No sessions in this range</h2>
        <p className="muted">
          Sessions appear here after a developer runs <code>sessionly connect</code> with a token for this server. Try a longer period if you expected some.
        </p>
      </section>
    );
  } else if (data.cohort.tools_present.length === 1 && settings.by === "tool") {
    // By model or version, one agent's are compared with each other.
    body = (
      <section className="card">
        <h2>One agent so far</h2>
        <p className="muted">
          These sessions are all {toolName(data.cohort.tools_present[0]!)}'s, so there is nothing to set beside them. Once a second agent records
          sessions here (<code>sessionly install</code> sets one up), they are compared on this page. A longer period may have more.
        </p>
      </section>
    );
  } else if (data.groups.length === 0) {
    body = (
      <section className="card">
        <h2>No sessions left to compare</h2>
        <p className="muted">
          None of these sessions passes the filters and controls. Fewer of them, or a longer period, leaves more.
        </p>
      </section>
    );
  } else {
    body = (
      <>
        {!enoughToCompare(data) && (
          <section className="card" aria-labelledby="compare-too-few">
            <h2 id="compare-too-few">Not enough data to compare yet</h2>
            <p className="muted">
              A figure is shown once {MIN_N} sessions or more are behind it, and marked as a low sample under {LOW_N}. Fewer than two rows here have{" "}
              {MIN_N} sessions or more, so there is nothing yet to set side by side; a row with fewer says <em>too few</em> rather than guess. A longer period, or fewer filters and controls, leaves more.
            </p>
          </section>
        )}
        <Table
          id="compare-mix"
          title="Who and what is behind each row"
          hint="Before anything of how it went: the people, repositories and sizes of work behind each row differ, and that alone moves every figure below."
          data={data}
          group="mix"
        />
        <Table
          id="compare-sessions"
          title="Sessions"
          hint="Costs are API list prices, not what was billed, and the agents' are not measured the same way: see the cost basis above. A figure's n is how many sessions it is over."
          data={data}
          group="sessions"
        />
        {data.notes.map(
          (note) =>
            note.code === "context_pending" && (
              <p className="muted" key={note.code}>
                {count(note.sessions)} {note.sessions === 1 ? "session is" : "sessions are"} still being read after an upgrade, and {note.sessions === 1 ? "its" : "their"} starting
                context is not known here yet.
              </p>
            ),
        )}
        {data.notes.map(
          (note) =>
            note.code === "cost_floor" && (
              <p className="muted" key={`${note.code}/${note.tool}`}>
                {count(note.sessions)} {toolName(note.tool)} {note.sessions === 1 ? "session is" : "sessions are"} left out of cost per kept line: the cost
                covers only part of {note.sessions === 1 ? "it" : "them"}.
              </p>
            ),
        )}
      </>
    );
  }
  return (
    <>
      {top}
      <div className={updating ? "figures updating" : "figures"} aria-busy={updating || undefined}>
        {body}
        <HowToRead />
      </div>
    </>
  );
}

/** A whole number typed in, or none. */
const whole = (value: string): number | null => (/^[0-9]+$/.test(value) ? Number(value) : null);

/** Always there, and never put away: what the figures cannot say. */
function Banner() {
  return (
    <section className="banner" role="note" aria-label="A comparison, not a verdict">
      <strong>A comparison, not a verdict.</strong> These figures describe what happened in your own sessions. They don't show that one agent is better:
      people choose which agent to use for which task, tasks differ in difficulty, repositories differ in how strict review is, and costs here are API
      list prices, not invoices. Compare within one person or one repository, and look at the sample size next to every number.
    </section>
  );
}

/** A table of the groups, a column for each of the group's columns there is something to show in. In the order the server answered, never by a figure. */
function Table({ id, title, hint, data, group }: { id: string; title: string; hint: string; data: Compare; group: ColumnDef["group"] }) {
  const columns = COLUMNS.filter((c) => c.group === group && c.available(data));
  return (
    <section className="card" aria-labelledby={id}>
      <div className="card-head">
        <h2 id={id}>{title}</h2>
      </div>
      <p className="muted hint">{hint}</p>
      <div className="scroll">
        <table className="compare-table">
          <thead>
            <tr>
              <th scope="col">{BY_NAMES[data.by]}</th>
              {columns.map((c) => (
                <th scope="col" className="num" key={c.id} title={c.help}>
                  {c.label(data)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.groups.map((g) => (
              <tr key={g.key}>
                <th scope="row" className="name">
                  {groupName(g, data.by)}
                  {g.sessions.sessions < MIN_N && <span className="under">too few sessions to compare</span>}
                </th>
                {columns.map((c) => (
                  <td className="num" key={c.id}>
                    {c.cell(g, data)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** What the comparison cannot see. Closed until asked for. */
function HowToRead() {
  const [open, setOpen] = useState(false);
  return (
    <section className="card" aria-labelledby="compare-how">
      <div className="card-head">
        <h2 id="compare-how">How to read this</h2>
        <span className="card-actions">
          <button className="quiet" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? "Hide" : "Show"}
          </button>
        </span>
      </div>
      {!open && <p className="muted">What these figures cannot see, and why each is worked out the way it is.</p>}
      {open && (
        <ul className="reading">
          <li>
            <strong>Starting context includes your first prompt.</strong> The median covers sessions with known first requests.
            Forks include earlier history. Cursor reports no first request size. A local model may receive less if input
            is truncated. Grok estimates can include the first output.
          </li>
          <li>
            <strong>People choose the agent for the task.</strong> Which agent got the hard work, and which the easy, is not in the record. Only people
            who used two or more of these agents, or one task size, holds more of that the same.
          </li>
          <li>
            <strong>Costs are not measured the same way.</strong> Claude Code's is its recorded total with an estimate for the rest; Grok's is its own
            figure; Codex's and Cursor's are estimates at API list prices, not what a plan bills; OpenCode's is its own figure or an estimate. Cursor's
            covers only the turns its hooks saw, and a model with no listed price adds tokens and no dollars: such sessions are left out of cost per
            kept line.
          </li>
          <li>
            <strong>Lines are not counted alike everywhere.</strong> Cursor's are counted once its transcript is there; OpenCode records no diff outside
            a git repository; Codex's older rollouts lack the lines of deleted files. Lines are matched by their content, so code moved or indented
            again counts as kept.
          </li>
          <li>
            <strong>Much else differs.</strong> The version of each agent, how strict review is in each repository, and who wrote the prompts.
          </li>
          <li>
            <strong>Every number has its n.</strong> Below {MIN_N} it is not shown, and below {LOW_N} it is marked as a low sample. A mean beside a
            median that differs from it says a few large sessions drive the mean.
          </li>
        </ul>
      )}
      <p className="hint muted">
        Each figure is defined in <a href={DOCS}>Comparing agents</a>.
      </p>
    </section>
  );
}
