import type { Inventory, InventoryAgent, InventoryInstall, InventoryMachine, VersionEvent, VersionTimeline } from "@sessionly/schema";
import { useEffect, useMemo, useRef, useState } from "react";
import { query } from "./api.ts";
import { count, dateTime, dayLabel, toolName } from "./format.ts";
import { Loader } from "./Loader.tsx";
import { Tile } from "./Overview.tsx";
import { useApi } from "./useApi.ts";
import {
  agentColumns,
  countTicks,
  headline,
  installOf,
  machinesOn,
  periodSince,
  relative,
  shortMachine,
  statusText,
  statusWhy,
  timelineColumns,
  type Layer,
  type Measure,
  type Period,
} from "./versions.ts";

/** Where the versions are explained. */
const DOCS = "https://docs.sessionly.dev/versions.html";

interface Props {
  token: string;
  /** Whether the viewer sees other people's machines: an admin or a viewer does, a member their own. */
  showUsers: boolean;
  /** The people and agents there are to choose from. */
  users: string[];
  tools: string[];
  onSignOut: () => void;
}

/** Which agents and versions people and machines run, and who is behind. */
export function Versions({ token, showUsers, users, tools, onSignOut }: Props) {
  const [period, setPeriod] = useState<Period>("90");
  const [user, setUser] = useState("");
  const [tool, setTool] = useState("");
  const [chosen, setChosen] = useState<{ agent: string; version: string } | null>(null);
  // The person chosen and no other: `user` would take in anyone whose address has theirs in it.
  // Worked out as the period is chosen, not at each render: past the hour, a render would else ask again.
  const since = useMemo(() => periodSince(period), [period]);
  const filters = { since, user_is: user || undefined, tool: tool || undefined };
  const path = `/inventory${query(filters)}`;
  const inventory = useApi<Inventory>(token, path, onSignOut);
  // A version chosen under other filters may not be there under these.
  useEffect(() => setChosen(null), [period, user, tool]);

  const form = (
    <form className="filters" aria-label="Filters" onSubmit={(e) => e.preventDefault()}>
      <label>
        Period
        <select value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
          <option value="all">All time</option>
        </select>
      </label>
      {tools.length > 1 && (
        <label>
          Agent
          <select value={tool} onChange={(e) => setTool(e.target.value)}>
            <option value="">All agents</option>
            {tools.map((t) => (
              <option key={t} value={t}>
                {toolName(t)}
              </option>
            ))}
          </select>
        </label>
      )}
      {showUsers && (
        <label>
          Person
          <select value={user} onChange={(e) => setUser(e.target.value)}>
            <option value="">Everyone</option>
            {users.map((u) => (
              <option key={u}>{u}</option>
            ))}
          </select>
        </label>
      )}
    </form>
  );

  // What was asked for under other filters stays, dimmed and said to be busy, until these filters' answer is in.
  const data = inventory.data;
  const updating = inventory.dataPath !== path;
  if (inventory.error && !updating) {
    return (
      <>
        {form}
        <p role="alert">{inventory.error}</p>
      </>
    );
  }
  if (!data || (updating && inventory.error)) {
    return (
      <>
        {form}
        <Loader />
      </>
    );
  }
  const pending = data.pending_sessions > 0 && (
    <p className="muted">
      {count(data.pending_sessions)} {data.pending_sessions === 1 ? "session is" : "sessions are"} still being read after an upgrade, and not counted here yet.
    </p>
  );
  if (data.agents.length === 0) {
    return (
      <>
        {form}
        <section className={updating ? "card updating" : "card"} aria-busy={updating || undefined}>
          <h2>No sessions in this range</h2>
          <p className="muted">
            Versions appear here once sessions are uploaded. Try a longer period if you expected some, or read{" "}
            <a href={DOCS}>how versions are recorded</a>.
          </p>
          {pending}
        </section>
      </>
    );
  }
  const totals = headline(data);
  const columns = agentColumns(data);
  const noVersions = data.agents.every((a) => a.versions.length === 0);
  return (
    <>
      {form}
      <div className={updating ? "figures updating" : "figures"} aria-busy={updating || undefined}>
      <section className="tiles five" aria-label="Summary">
        <Tile label="Agents in use" value={count(totals.agents)} />
        <Tile label="People" value={count(totals.people)} />
        <Tile label="Machines" value={count(totals.machines)} note="People's own, not the cloud" />
        <Tile
          label="Behind"
          value={count(totals.behind)}
          note="Agents on machines"
          aside={{ text: "What counts", why: `An agent on a machine is behind once a newer version has been seen here for ${data.grace_days} days. Newest means of the versions these sessions ran on.` }}
        />
        <Tile
          label="Not recorded"
          value={count(totals.unrecorded)}
          note="Sessions"
          aside={{ text: "Why", why: "Sessions whose agent did not record a version." }}
        />
      </section>
      {pending}
      {noVersions ? (
        <section className="card">
          <h2>No versions recorded</h2>
          <p className="muted">
            None of these sessions names the version of its agent. See <a href={DOCS}>how versions are recorded</a>, and which agents need what for it.
          </p>
        </section>
      ) : (
        <ByAgent agents={data.agents} machines={data.machines} chosen={chosen} onChoose={setChosen} />
      )}
      <Machines inventory={data} columns={columns} chosen={chosen} showUsers={showUsers} onClear={() => setChosen(null)} />
      <Timeline token={token} filters={filters} agents={columns} agentsOf={data.agents} daily={period === "30"} onSignOut={onSignOut} />
      <Changes events={data.events} machines={data.machines} showUsers={showUsers} />
      </div>
    </>
  );
}

/** Each agent's newest version and every version seen, newest first. Choosing one narrows the machines to it. */
function ByAgent({
  agents,
  machines,
  chosen,
  onChoose,
}: {
  agents: InventoryAgent[];
  machines: InventoryMachine[];
  chosen: { agent: string; version: string } | null;
  onChoose: (chosen: { agent: string; version: string } | null) => void;
}) {
  return (
    <section className="card" aria-labelledby="versions-by-agent">
      <div className="card-head">
        <h2 id="versions-by-agent">Versions by agent</h2>
        <span className="card-actions">
          <span className="muted">Choose a version to see the machines on it</span>
        </span>
      </div>
      {agents.map((a) => (
        <div className="agent-versions" key={a.agent}>
          <h3>{toolName(a.agent)}</h3>
          <p className="muted">
            {a.newest ? (
              <>
                Newest seen: <strong>{a.newest}</strong>
                {a.newest_first_seen && `, first ${relative(a.newest_first_seen)}`}, on {count(a.newest_seen_by)} {a.newest_seen_by === 1 ? "person's machine" : "people's machines"}
              </>
            ) : a.versions.length > 0 && !machines.some((m) => m.runtime !== "cloud" && installOf(m, a.agent)) ? (
              // Newest is of people's machines: what a platform runs is its choice, and measured against nothing.
              "Run only in the cloud here, where the platform chooses the version."
            ) : a.versions.length > 0 && !machines.some((m) => m.runtime !== "cloud" && installOf(m, a.agent)?.version) ? (
              "No version recorded on people's machines. Those listed are of the cloud, where the platform chooses."
            ) : a.versions.length > 0 ? (
              "None of its versions can be put in order."
            ) : (
              "No version recorded."
            )}
            {a.unversioned_sessions > 0 && ` · ${count(a.unversioned_sessions)} ${a.unversioned_sessions === 1 ? "session" : "sessions"} not recorded`}
          </p>
          {a.versions.length > 0 && (
            <div className="pick">
              {a.versions.map((v) => {
                const on = chosen?.agent === a.agent && chosen.version === v.version;
                return (
                  <button
                    key={v.version}
                    type="button"
                    aria-pressed={on}
                    title={`First seen ${dateTime(v.first_seen)}, last ${dateTime(v.last_seen)}`}
                    onClick={() => onChoose(on ? null : { agent: a.agent, version: v.version })}
                  >
                    {v.version}
                    <span className="muted">
                      {count(v.sessions)} {v.sessions === 1 ? "session" : "sessions"} · {count(v.people)} {v.people === 1 ? "person" : "people"}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

/** One row for each person's machine, and one for each person's cloud sessions, with a cell for each agent. */
function Machines({
  inventory,
  columns,
  chosen,
  showUsers,
  onClear,
}: {
  inventory: Inventory;
  columns: string[];
  chosen: { agent: string; version: string } | null;
  showUsers: boolean;
  onClear: () => void;
}) {
  const machines = machinesOn(inventory.machines, chosen);
  return (
    <section className="card" aria-labelledby="versions-machines">
      <div className="card-head">
        <h2 id="versions-machines">Machines</h2>
        {chosen && (
          <span className="card-actions">
            <span className="muted">
              On {toolName(chosen.agent)} {chosen.version}
            </span>
            <button className="quiet" onClick={onClear}>
              Show all machines
            </button>
          </span>
        )}
      </div>
      {machines.length === 0 ? (
        <p className="muted">No machine is on that version now.</p>
      ) : (
        <div className="scroll">
          <table className="rows machines">
            <thead>
              <tr>
                {showUsers && <th scope="col">Person</th>}
                <th scope="col">Machine</th>
                {columns.map((agent) => (
                  <th scope="col" key={agent}>
                    {toolName(agent)}
                  </th>
                ))}
                <th scope="col">Last active</th>
              </tr>
            </thead>
            <tbody>
              {machines.map((m) => (
                <tr key={`${m.owner_email}/${m.machine_id}/${m.runtime ?? ""}`}>
                  {showUsers && <th scope="row" className="nowrap">{m.owner_email}</th>}
                  {showUsers ? (
                    <td className="nowrap" title={m.runtime === "cloud" ? "All of this person's cloud sessions" : m.machine_id}>
                      {shortMachine(m)}
                    </td>
                  ) : (
                    <th scope="row" className="nowrap" title={m.runtime === "cloud" ? "All of your cloud sessions" : m.machine_id}>
                      {shortMachine(m)}
                    </th>
                  )}
                  {columns.map((agent) => (
                    <td key={agent}>
                      <Install install={installOf(m, agent)} inventory={inventory} />
                    </td>
                  ))}
                  <td className="nowrap" title={dateTime(m.last_active)}>
                    {relative(m.last_active)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** An agent on a machine: its version, how it stands, and since when. */
function Install({ install, inventory }: { install: InventoryInstall | null; inventory: Inventory }) {
  if (!install) return <span className="muted">–</span>;
  return (
    <>
      <span className="nowrap">
        {install.version ?? <span className="muted">not recorded</span>}
        {/* One without a version says so already. */}
        {install.version !== null && (
          <span className={`chip status ${install.status}`} title={statusWhy(install, inventory)}>
            {statusText(install)}
          </span>
        )}
      </span>
      <span className="under" title={`${dateTime(install.first_seen)} to ${dateTime(install.last_seen)}`}>
        {count(install.sessions)} {install.sessions === 1 ? "session" : "sessions"}, last {relative(install.last_seen)}
        {install.previous_version && ` · was ${install.previous_version}`}
      </span>
    </>
  );
}

const HEIGHT = 220;
const MARGIN = { top: 12, right: 8, bottom: 26, left: 44 };
const MAX_BAR = 24;

/** How strongly a layer is drawn: the newest version the darkest, and the oldest of `versions` the lightest. */
const shade = (layer: Layer, index: number, versions: number) =>
  layer.kind === "version" ? 1 - (0.75 * index) / Math.max(1, versions - 1, 3) : 1;

/**
 * People or sessions on each version of one agent over time: a column for
 * each day, or each week of a longer period, stacked by version. Every
 * value is also in the table view.
 */
function Timeline({
  token,
  filters,
  agents,
  agentsOf,
  daily,
  onSignOut,
}: {
  token: string;
  filters: { since?: string; user_is?: string; tool?: string };
  /** The agents there are, the one with the most sessions first. */
  agents: string[];
  agentsOf: InventoryAgent[];
  daily: boolean;
  onSignOut: () => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [active, setActive] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const [measure, setMeasure] = useState<Measure>("people");
  const [picked, setPicked] = useState("");
  const agent = agents.includes(picked) ? picked : agents[0]!;
  const path = `/inventory/timeline${query({ ...filters, tool: agent, bucket: daily ? "day" : "week" })}`;
  const timeline = useApi<VersionTimeline>(token, path, onSignOut);
  // What was asked for before stays, dimmed, until the answer is in; its own day or week is the one it is labelled by.
  const answer = timeline.data;
  const updating = timeline.dataPath !== path;

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(320, entry!.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, [asTable, answer]);

  const span = answer?.bucket ?? (daily ? "day" : "week");
  const ladder = (agentsOf.find((a) => a.agent === agent)?.versions ?? []).map((v) => v.version);
  // The chart has the newest few versions apart; the table, with room for them, every one.
  const { layers, columns, left } = answer ? timelineColumns(answer, agent, ladder, measure, asTable ? Infinity : undefined) : { layers: [], columns: [], left: 0 };
  const versionLayers = layers.filter((l) => l.kind === "version").length;
  const yTicks = countTicks(Math.max(0, ...columns.map((c) => c.total)));
  const top = yTicks[yTicks.length - 1]!;
  const plot = { width: width - MARGIN.left - MARGIN.right, height: HEIGHT - MARGIN.top - MARGIN.bottom };
  const band = columns.length ? plot.width / columns.length : plot.width;
  const bar = Math.max(1, Math.min(MAX_BAR, band - 2));
  const y = (value: number) => MARGIN.top + plot.height * (1 - value / top);
  const everyNth = Math.max(1, Math.ceil(columns.length / Math.max(2, Math.floor(plot.width / 80))));
  const shown = active == null ? null : columns[active];
  const label = (start: string) => (span === "week" ? `Week of ${dayLabel(start)}` : dayLabel(start));
  // What is in a column and nothing that is not, as CostChart says only what is there.
  const said = (values: number[]) =>
    layers.flatMap((l, i) => (values[i]! > 0 ? [`${l.name}: ${count(values[i]!)}`] : [])).join(", ") || "none";

  return (
    <section className={updating ? "card updating" : "card"} aria-labelledby="versions-timeline" aria-busy={updating || undefined}>
      <div className="card-head">
        <h2 id="versions-timeline">
          {measure === "people" ? "People" : "Sessions"} on each version per {span}
        </h2>
        <span className="card-actions">
          {agents.length > 1 && (
            <label>
              <span className="sr-only">Agent</span>
              <select value={agent} onChange={(e) => setPicked(e.target.value)}>
                {agents.map((a) => (
                  <option key={a} value={a}>
                    {toolName(a)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className="quiet" onClick={() => setMeasure(measure === "people" ? "sessions" : "people")}>
            Count {measure === "people" ? "sessions" : "people"}
          </button>
          <button className="quiet" onClick={() => setAsTable(!asTable)} aria-pressed={asTable}>
            {asTable ? "Show chart" : "Show as table"}
          </button>
        </span>
      </div>
      {timeline.error && !updating ? (
        <p role="alert">{timeline.error}</p>
      ) : !answer || (updating && (columns.length === 0 || timeline.error)) ? (
        <Loader />
      ) : columns.length === 0 ? (
        <p className="muted">No sessions of {toolName(agent)} in this range.</p>
      ) : asTable ? (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">{span === "week" ? "Week starting" : "Day"}</th>
                {layers.map((l) => (
                  <th scope="col" className="num" key={l.name}>
                    {l.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {columns.map((c) => (
                <tr key={c.start}>
                  <th scope="row">{c.start}</th>
                  {c.values.map((value, i) => (
                    <td className="num" key={layers[i]!.name}>
                      {count(value)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <ul className="legend" aria-label="Versions">
            {layers.map((l, i) => (
              <li key={l.name}>
                <i className={`layer ${l.kind}`} style={{ opacity: shade(l, i, versionLayers) }} aria-hidden="true" />
                {l.name}
              </li>
            ))}
          </ul>
          <div className="chart" ref={frame} onPointerLeave={() => setActive(null)}>
            <svg width={width} height={HEIGHT} role="group" aria-label={`${measure === "people" ? "People" : "Sessions"} on each version of ${toolName(agent)} per ${span}`}>
              {yTicks.map((tick) => (
                <g key={tick}>
                  <line className={tick === 0 ? "axis" : "grid"} x1={MARGIN.left} x2={width - MARGIN.right} y1={y(tick)} y2={y(tick)} />
                  <text className="tick" x={MARGIN.left - 8} y={y(tick)} textAnchor="end" dominantBaseline="middle">
                    {count(tick)}
                  </text>
                </g>
              ))}
              {columns.map((c, i) => {
                const x = MARGIN.left + i * band;
                // The newest version stands on the baseline, the rest on it in their order.
                let below = 0;
                return (
                  <g key={c.start}>
                    {c.values.map((value, n) => {
                      const from = below;
                      below += value;
                      const height = plot.height * (value / top);
                      return (
                        height > 0 && (
                          <rect
                            key={layers[n]!.name}
                            className={`layer ${layers[n]!.kind}`}
                            style={{ opacity: shade(layers[n]!, n, versionLayers) }}
                            x={x + (band - bar) / 2}
                            y={y(from + value)}
                            width={bar}
                            height={height}
                          />
                        )
                      );
                    })}
                    <rect
                      className="hit"
                      x={x}
                      y={MARGIN.top}
                      width={band}
                      height={plot.height}
                      tabIndex={0}
                      role="img"
                      aria-label={`${label(c.start)}: ${said(c.values)}`}
                      onPointerEnter={() => setActive(i)}
                      onFocus={() => setActive(i)}
                      onBlur={() => setActive(null)}
                    />
                    {i % everyNth === 0 && (
                      <text className="tick" x={x + band / 2} y={HEIGHT - 8} textAnchor="middle">
                        {dayLabel(c.start)}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
            {shown && active != null && (
              <div
                className="tooltip"
                style={{
                  left: Math.min(Math.max(MARGIN.left + (active + 0.5) * band, 90), width - 90),
                  top: Math.max(0, y(shown.total) - 8),
                }}
              >
                <strong>{label(shown.start)}</strong>
                {layers.map(
                  (l, i) =>
                    shown.values[i]! > 0 && (
                      <span key={l.name}>
                        {l.name}: {count(shown.values[i]!)}
                      </span>
                    ),
                )}
              </div>
            )}
          </div>
        </>
      )}
      {measure === "people" && columns.length > 0 && (
        <p className="hint muted">
          Someone who ran two versions in one {span} is counted in both.
          {left > 0 && ` ${count(left)} older ${left === 1 ? "version is" : "versions are"} left out of the chart: they are in the table, and counted among sessions.`}
        </p>
      )}
    </section>
  );
}

const DIRECTIONS: Record<VersionEvent["direction"], string> = { upgrade: "upgraded", downgrade: "went back", changed: "changed" };

/** Where an agent on a machine went from one version to another, newest first. Closed until asked for. */
function Changes({ events, machines, showUsers }: { events: VersionEvent[]; machines: InventoryMachine[]; showUsers: boolean }) {
  const [open, setOpen] = useState(false);
  if (events.length === 0) return null;
  // More than one machine of a person's: which one is said.
  const several = new Set<string>();
  const seen = new Set<string>();
  for (const m of machines) {
    if (m.runtime === "cloud") continue;
    if (seen.has(m.owner_email)) several.add(m.owner_email);
    seen.add(m.owner_email);
  }
  return (
    <section className="card" aria-labelledby="versions-changes">
      <div className="card-head">
        <h2 id="versions-changes">Version changes</h2>
        <span className="card-actions">
          <button className="quiet" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? "Hide" : `Show the last ${count(events.length)}`}
          </button>
        </span>
      </div>
      {!open && <p className="muted">Where an agent on a machine went from one version to another.</p>}
      {open && (
        <div className="scroll">
          <table className="rows">
            <thead>
              <tr>
                <th scope="col">When</th>
                {showUsers && <th scope="col">Person</th>}
                <th scope="col">Machine</th>
                <th scope="col">Agent</th>
                <th scope="col">From</th>
                <th scope="col">To</th>
                <th scope="col">What</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={`${e.at}/${e.owner_email}/${e.machine_id}/${e.agent}/${e.to}`}>
                  <td className="nowrap" title={dateTime(e.at)}>
                    {relative(e.at)}
                  </td>
                  {showUsers && <td className="nowrap">{e.owner_email}</td>}
                  <td className="nowrap" title={e.machine_id}>
                    {several.has(e.owner_email) || !showUsers ? e.machine_id.slice(0, 8) : "–"}
                  </td>
                  <td className="nowrap">{toolName(e.agent)}</td>
                  <td className="nowrap">{e.from}</td>
                  <td className="nowrap">{e.to}</td>
                  <td className="nowrap">
                    {e.direction === "downgrade" ? <span className="chip status behind">{DIRECTIONS[e.direction]}</span> : DIRECTIONS[e.direction]}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
