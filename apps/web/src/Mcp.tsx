import type { McpServerRow, McpToolRow, McpUsage } from "@sessionly/schema";
import { Fragment, useState, type ReactNode } from "react";
import { query } from "./api.ts";
import { scopeParams, type Scope } from "./App.tsx";
import { count, dateTime, toolName } from "./format.ts";
import { Loader } from "./Loader.tsx";
import { elapsed, failures, usagePath } from "./mcp.ts";
import { useApi } from "./useApi.ts";

interface Props {
  token: string;
  scope: Scope;
  showUsers: boolean;
  onSignOut: () => void;
}

type Row = McpServerRow | McpToolRow;
type Column = {
  label: string;
  value: (row: Row) => string | number | null;
  render?: (row: Row) => ReactNode;
  text?: boolean;
};

const columns: Column[] = [
  { label: "Sessions", value: (r) => r.sessions },
  { label: "People", value: (r) => "people" in r ? r.people : null },
  { label: "Tools", value: (r) => "tools" in r ? r.tools : null },
  { label: "Calls", value: (r) => r.calls },
  { label: "Failures", value: (r) => r.failed, render: failures },
  { label: "Not run", value: (r) => r.not_run },
  { label: "Time", value: (r) => r.duration_ms, render: (r) => elapsed(r.duration_ms) },
  { label: "Last used", value: (r) => r.last_used, render: (r) => <span className="nowrap">{dateTime(r.last_used)}</span>, text: true },
  {
    label: "Agents", text: true,
    value: (r) => "by_agent" in r ? r.by_agent.map((a) => toolName(a.source)).join(", ") : null,
    render: (r) => "by_agent" in r && r.by_agent.map((a) => (
      <div key={a.source}>{toolName(a.source)} · {count(a.calls)} {a.calls === 1 ? "call" : "calls"} in {count(a.sessions)} {a.sessions === 1 ? "session" : "sessions"}</div>
    )),
  },
];

const name = (row: Row) => "server" in row ? row.server : row.tool;

export function Mcp(props: Props) {
  const { user, repo, ...filters } = scopeParams(props.scope);
  const search = query({ ...filters, user_is: user, repo_is: repo });
  return (
    <section className="card" aria-label="MCP usage">
      <h2>Servers</h2>
      <p className="muted">A server nobody called in this period is not listed. Sessionly sees calls, not what is configured.</p>
      <Usage key={search} {...props} search={search} />
      <p className="hint">Not run includes denied, rejected and interrupted calls. Last used is the end of the latest session with a call.</p>
    </section>
  );
}

function Usage(props: Props & { search: string; server?: string }) {
  const { server, search, token, onSignOut, showUsers } = props;
  const usage = useApi<McpUsage | McpToolRow[]>(token, usagePath(search, server), onSignOut);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [sort, setSort] = useState({ index: 0, descending: false });
  if (usage.error) return <p role="alert">{usage.error}</p>;
  if (!usage.data) return <Loader />;
  const data: Row[] = Array.isArray(usage.data) ? usage.data : usage.data.servers;
  const unread = Array.isArray(usage.data) ? 0 : usage.data.pending_sessions;
  const pending = unread > 0 && (
    <p className="muted">
      {count(unread)} {unread === 1 ? "session is" : "sessions are"} still being read after an upgrade, and not counted here yet.
    </p>
  );
  if (!data.length) return <>{pending}<p className="muted">No MCP calls match these filters.</p></>;

  const visible: Column[] = [
    { label: server ? "Tool" : "Server", value: name, text: true },
    ...columns.filter(({ label }) => {
      if (label === "People") return !server && showUsers;
      return !server || (label !== "Tools" && label !== "Agents");
    }),
  ];
  const by = visible[sort.index]!;
  const rows = [...data].sort((a, b) => {
    const x = by.value(a), y = by.value(b);
    if (x === y) return name(a).localeCompare(name(b));
    if (x === null) return 1;
    if (y === null) return -1;
    const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return sort.descending ? -order : order;
  });

  return (
    <>
    {pending}
    <div className={server ? "files" : "scroll"}>
      <table className="rows" aria-label={server ? `Tools on ${server}` : "MCP servers"}>
        <thead><tr>
          {visible.map((c, index) => (
            <th key={c.label} scope="col" className={c.text ? "" : "num"}
              aria-sort={index !== sort.index ? undefined : sort.descending ? "descending" : "ascending"}>
              <button className="disclosure" onClick={() => setSort({
                index, descending: index === sort.index ? !sort.descending : !c.text,
              })}>
                {c.label}{index === sort.index && <span aria-hidden="true">{sort.descending ? "↓" : "↑"}</span>}
              </button>
            </th>
          ))}
        </tr></thead>
        <tbody>
          {rows.map((row) => {
            const id = name(row);
            const open = expanded === id;
            return (
              <Fragment key={id}>
                <tr onClick={server ? undefined : () => setExpanded(open ? null : id)}>
                  <th scope="row">
                    {server ? id : (
                      <button className="disclosure" aria-expanded={open}>
                        <span aria-hidden="true">{open ? "−" : "+"}</span>{id}
                      </button>
                    )}
                  </th>
                  {visible.slice(1).map((c) => (
                    <td key={c.label} className={c.text ? "" : "num"}>
                      {c.render ? c.render(row) : count(Number(c.value(row)))}
                    </td>
                  ))}
                </tr>
                {open && <tr className="detail"><td colSpan={visible.length}><Usage {...props} server={id} /></td></tr>}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
    </>
  );
}
