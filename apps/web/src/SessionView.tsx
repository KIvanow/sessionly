import type { RetryCounts, SessionDetail } from "@sessionly/schema";
import { useId } from "react";
import { compact, cost, count, counted, activityRows, dateTime, duration, keptAges, laterAges, percent, repoName, retryReason, sessionCost, share, toolName, toolRows, usd } from "./format.ts";
import { reviewTarget } from "./pull.ts";
import { Loader } from "./Loader.tsx";
import { Tile } from "./Overview.tsx";
import { useApi } from "./useApi.ts";

/** The tools' column of calls that neither succeeded nor failed, with what it counts. */
function NotCompletedHead() {
  const why = useId();
  return (
    <th scope="col" className="num">
      {/* Focusable, so that a keyboard or a tap opens what it means too. */}
      <span className="explained" tabIndex={0} aria-describedby={why}>
        <span>Not completed</span>
        <span className="explanation" role="tooltip" id={why}>
          Calls that neither succeeded nor failed: denied or rejected before they ran, interrupted, or with no result recorded.
        </span>
      </span>
    </th>
  );
}

// A counted session's tool with no call to check (only stand-ins for
// changes, or calls that never finished) has no row of its own.
const NOTHING: RetryCounts = { unchanged: null, after_change: null, calls: 0, reasons: [] };

function Retried({ counts }: { counts?: RetryCounts | null }) {
  const why = retryReason(counts?.reasons);
  return (
    <td className="num" title={why || undefined}>
      {counts?.unchanged == null ? "–" : count(counts.unchanged)}
      {why && counts?.unchanged != null && <span className="under">Partial</span>}
      {why && <span className="sr-only">{why}</span>}
      {!!counts?.after_change && <span className="under">{count(counts.after_change)} after a change</span>}
    </td>
  );
}

/** One session, as it was uploaded. */
export function SessionView({ token, address, onSignOut }: { token: string; address: string; onSignOut: () => void }) {
  const found = useApi<SessionDetail>(token, `/sessions/${address}`, onSignOut);
  if (found.error) return <p role="alert">{found.error}</p>;
  if (!found.data) return <Loader />;
  const s = found.data.upload.session ?? {};
  const rewrite = found.data.upload.rewrite ?? null;
  // What was there 1, 7 and 30 days after it ended, beside what is there now.
  const ages = keptAges(found.data.upload.checkpoints);
  // A server from before outcomes may have kept anything there.
  const outcomes = Array.isArray(found.data.upload.outcomes) ? found.data.upload.outcomes : [];
  const later = laterAges(outcomes);
  const measuredAt = ages.filter((age) => age.lines != null);
  const counts = s.counts ?? {};
  // None where nothing was priced; a floor where requests were left out.
  const spent = sessionCost(s);
  const hasText = s.content === "previews";
  // Cursor records the end of only some turns: its absence says nothing.
  const noEnd = s.source === "cursor" ? "–" : "no end recorded";
  // Usage seen only through hooks covers only the turns that ran while they were installed.
  const covered =
    s.cost?.prompts_covered == null
      ? ""
      : `; covers ${count(s.cost.prompts_covered)} of ${counted(counts.prompts ?? 0, "prompt")}: only what the hooks saw`;

  const retries = found.data.retries;
  const tools = toolRows(s.tool_calls);
  const activities = activityRows(s.tool_calls);
  const activityReasons = retries && [...new Set(Object.values(retries.by_activity).flatMap(row => row.reasons))];
  const changed = (s.files ?? []).filter((f) => (f.writes ?? 0) > 0);
  const kept = new Map((rewrite?.files ?? []).map((f) => [f.path, f]));

  return (
    <>
      <div className="page-head">
        <p className="eyebrow">
          <a href="#/sessions">← Sessions</a>
        </p>
        <h1>{s.title || (hasText && s.prompts?.find((p) => p.text?.preview)?.text?.preview) || `Session ${s.session_id?.slice(0, 8)}`}</h1>
        <p>
          {found.data.owner_email}, with {toolName(s.source ?? "")}, {dateTime(s.started_at)}
        </p>
      </div>
      <section className="tiles" aria-label="Totals">
        <Tile
          label="Cost"
          value={cost(spent.usd, spent.source, usd, spent.floor)}
          note={spent.source == null ? "unknown" : spent.source.replaceAll("_", " ")}
        />
        <Tile
          label="Active time"
          value={(s.active_ms ?? 0) > 0 ? duration(s.active_ms ?? 0) : "–"}
          note={`${duration(s.duration_ms ?? 0)} from first to last activity`}
        />
        <Tile
          label="Tool calls"
          value={count(counts.tool_calls ?? 0)}
          note={`${count(counts.tool_failures ?? 0)} failed, in ${counted(counts.prompts ?? 0, "prompt")}`}
        />
        {rewrite ? (
          <Tile
            label="Agent lines still there"
            value={percent(share(rewrite.lines_surviving ?? 0, rewrite.lines_added ?? 0))}
            part={share(rewrite.lines_surviving ?? 0, rewrite.lines_added ?? 0)}
            note={`of ${counted(rewrite.lines_added ?? 0, "tracked line")}`}
          >
            <dl className="ages" aria-label="Still there after the session ended">
              {ages.map((age) => (
                <div key={age.name} title={age.lines == null ? `Not measured ${age.words} after it ended` : age.late ? `Measured on day ${age.late}` : undefined}>
                  <dt>{age.name}</dt>
                  <dd>{age.kept}</dd>
                </div>
              ))}
              <div>
                <dt>now</dt>
                <dd>{percent(share(rewrite.lines_surviving ?? 0, rewrite.lines_added ?? 0))}</dd>
              </div>
            </dl>
          </Tile>
        ) : (
          <Tile
            label="Lines"
            value={`+${compact(counts.lines_added ?? 0)}`}
            note={`−${count(counts.lines_removed ?? 0)}, in ${counted(counts.files_changed ?? 0, "file")}`}
          />
        )}
        {later.some((age) => age.counted) && (
          <Tile
            label="Later commits"
            value={later.findLast((age) => age.counted)?.later ?? "–"}
            note="that changed the agent's lines, from the repository's history; a fix there was mostly of something else"
          >
            <dl className="ages" aria-label="What later commits did after the session ended">
              {later.map((age) => (
                <div key={age.name} title={!age.counted ? `Not counted ${age.words} after it ended` : age.late ? `Counted on day ${age.late}` : undefined}>
                  <dt>{age.name}</dt>
                  <dd>{age.later}</dd>
                </div>
              ))}
            </dl>
          </Tile>
        )}
      </section>
      <section className="card">
        <h2>The session</h2>
        <dl className="facts">
          <Fact label="Person" value={found.data.owner_email} />
          <Fact label="Tool" value={toolName(s.source ?? "")} />
          {s.runtime && (
            <Fact
              label="Ran in"
              value={`the cloud${s.runtime.id ? ` (${s.runtime.id})` : ""}${s.entrypoint ? `, started from ${s.entrypoint}` : ""}`}
            />
          )}
          <Fact label="Repository" value={`${repoName(s.repo?.remote ?? s.repo?.root ?? null)}${s.repo?.branch ? ` (${s.repo.branch})` : ""}`} />
          <Fact label="Started" value={dateTime(s.started_at)} />
          <Fact label="Time" value={`${(s.active_ms ?? 0) > 0 ? `${duration(s.active_ms ?? 0)} active, ` : ""}${duration(s.duration_ms ?? 0)} from first to last activity`} />
          <Fact
            label="Cost"
            value={
              spent.usd != null
                ? `${cost(spent.usd, spent.source, usd, spent.floor)} (${(spent.source ?? "").replaceAll("_", " ")}${covered})`
                : s.source === "cursor" && s.runtime
                  ? "unknown: Cursor's cloud agents do not report usage to hooks"
                  : s.source === "cursor"
                    ? "unknown: Cursor reports usage only to hooks, and they saw none of this session"
                    : spent.unpriced.length > 0
                      ? `unknown: no tokens on a model with a known price (${spent.unpriced.join(", ")})`
                      : s.source === "codex" || s.source === "opencode"
                        ? "unknown: no tokens on a model with a known price"
                        : "unknown"
            }
          />
          <Fact label="Models" value={(s.models ?? []).join(", ") || "–"} />
          <Fact
            label="Activity"
            value={`${counted(counts.prompts ?? 0, "prompt")}, ${counted(counts.tool_calls ?? 0, "tool call")} (${count(counts.tool_failures ?? 0)} failed), ${counted(counts.subagents ?? 0, "subagent")}`}
          />
          {counts.shell_capture && (
            <Fact
              label="Shell capture"
              value={`${counted(counts.shell_capture.starts ?? 0, "command")} started, ${count(counts.shell_capture.missing_ends ?? 0)} without a completion hook, edits recovered for ${count(counts.shell_capture.recovered ?? 0)}`}
            />
          )}
          <Fact
            label="Files"
            value={`${count(counts.files_changed ?? 0)} changed (+${count(counts.lines_added ?? 0)} −${count(counts.lines_removed ?? 0)}), ${count(counts.files_read ?? 0)} read`}
          />
          {rewrite && (
            <Fact
              label="Rewritten since"
              value={`${count(rewrite.files_rewritten ?? 0)} of ${counted(rewrite.files_measured ?? 0, "changed file")}; ${percent(share(rewrite.lines_surviving ?? 0, rewrite.lines_added ?? 0))} of the agent's lines still there (measured ${dateTime(rewrite.measured_at)}${rewrite.branch ? ` on ${rewrite.branch}` : ""})`}
            />
          )}
          {measuredAt.length > 0 && (
            <Fact
              label="After it ended"
              value={measuredAt
                .map((age) => `${age.words}: ${age.kept} of ${counted(age.lines ?? 0, "line")} still there${age.late ? ` (measured on day ${age.late})` : ""}`)
                .join("; ")}
            />
          )}
          <Fact
            label="First request"
            value={s.source !== "cursor" && s.starting_context
              ? `${s.starting_context.basis === "after_first_request" ? "about " : ""}${compact(s.starting_context.input_tokens).toLowerCase()} tokens (the system prompt, tool definitions, instructions and your first prompt)`
              : "Not known"}
          />
          <Fact label="Captured" value={`from ${s.captured_by === "transcript" ? "the transcript" : "hooks"}, uploaded as ${s.content}`} />
        </dl>
        {spent.floor && (
          <p className="muted">
            The cost leaves out {(s.cost?.unpriced_requests ?? 0) > 0 ? counted(s.cost?.unpriced_requests ?? 0, "request") : "requests"} to models without a known price
            {spent.unpriced.length > 0 ? ` (${spent.unpriced.join(", ")})` : ""}: it is at least what is shown.
          </p>
        )}
        {s.cost && s.source === "cursor" && (
          <p className="muted">The cost is the turns' tokens at API list prices, not what Cursor bills.</p>
        )}
        {s.captured_from_start === false && (
          <p className="muted">Capture began partway through: activity covers the captured part, cost covers the whole session.</p>
        )}
      </section>

      {(s.usage ?? []).length > 0 && (
        <section className="card">
          <h2>Tokens by model</h2>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Model</th>
                  {/* Cursor reports tokens per turn, not per request. */}
                  <th scope="col" className="num">{s.source === "cursor" ? "Turns" : "Requests"}</th>
                  <th scope="col" className="num">Input</th>
                  <th scope="col" className="num">Output</th>
                  <th scope="col" className="num">Cache read</th>
                  <th scope="col" className="num">Cache written</th>
                  <th scope="col" className="num">Estimated cost</th>
                </tr>
              </thead>
              <tbody>
                {(s.usage ?? []).map((u) => (
                  <tr key={`${u.provider ?? ""}/${u.model}`}>
                    <th scope="row">
                      {u.model}
                      {u.provider && <span className="muted"> via {u.provider}</span>}
                    </th>
                    <td className="num">{count(u.requests ?? 0)}</td>
                    <td className="num">{compact(u.input_tokens ?? 0)}</td>
                    <td className="num">{compact(u.output_tokens ?? 0)}</td>
                    <td className="num">{compact(u.cache_read_tokens ?? 0)}</td>
                    <td className="num">{compact((u.cache_write_5m_tokens ?? 0) + (u.cache_write_1h_tokens ?? 0))}</td>
                    <td className="num">{u.estimated_cost_usd == null ? "–" : usd(u.estimated_cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {(s.prompts ?? []).length > 0 && (
        <section className="card">
          <h2>Prompts</h2>
          {!hasText && <p className="muted">This session was uploaded without text, so prompts show only their length.</p>}
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">{hasText ? "Prompt (first 200 characters)" : "Length"}</th>
                  <th scope="col" className="num">Took</th>
                  <th scope="col">Ended</th>
                </tr>
              </thead>
              <tbody>
                {(s.prompts ?? []).map((p, i) => (
                  <tr key={i}>
                    <td className="nowrap">{dateTime(p.at)}</td>
                    <td className="title">
                      {hasText && p.text?.preview
                        ? p.text.preview
                        : // A cloud agent's opening prompt may never reach a hook.
                          i === 0 && s.captured_from_start === false && !p.text?.chars
                          ? "not captured"
                          : counted(p.text?.chars ?? 0, "character")}
                    </td>
                    <td className="num">{p.at && p.ended_at ? duration(Date.parse(p.ended_at) - Date.parse(p.at)) : "–"}</td>
                    <td>{p.outcome === "completed" ? "completed" : p.outcome === "api_error" ? `API error${p.error ? `: ${p.error}` : ""}` : noEnd}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {changed.length > 0 && (
        <section className="card">
          <h2>Files changed</h2>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">File</th>
                  <th scope="col" className="num">Added</th>
                  <th scope="col" className="num">Removed</th>
                  <th scope="col" className="num">Agent lines still there</th>
                </tr>
              </thead>
              <tbody>
                {changed.map((f) => {
                  const k = kept.get(f.path ?? "");
                  return (
                    <tr key={f.path}>
                      <th scope="row">{f.path}{f.created ? " (new)" : ""}</th>
                      <td className="num">+{count(f.lines_added ?? 0)}</td>
                      <td className="num">−{count(f.lines_removed ?? 0)}</td>
                      <td className="num">
                        {!k ? "–" : k.exists === false ? "file deleted" : `${percent(share(k.lines_surviving ?? 0, k.lines_added ?? 0))} of ${count(k.lines_added ?? 0)}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {tools.length > 0 && (
        <section className="card">
          <h2>Tools</h2>
          <p className="muted">
            {retries?.unchanged != null && (
              <>
                <strong>{counted(retries.unchanged, "unchanged retry", "unchanged retries")}</strong> and{" "}
                {count(retries.after_change ?? 0)} after a change. The Retried column counts times the same agent repeated
                a failed input in the same turn before any file changed. A success ends the chain.{" "}
              </>
            )}
            {retryReason(retries?.reasons)}
          </p>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Tool</th>
                  <th scope="col" className="num">Calls</th>
                  <th scope="col" className="num">Failed</th>
                  <th scope="col" className="num">Retried</th>
                  <NotCompletedHead />
                  <th scope="col" className="num">Total time</th>
                </tr>
              </thead>
              <tbody>
                {tools.map((row) => (
                  <tr key={row.tool}>
                    <th scope="row">{row.tool}</th>
                    <td className="num">{count(row.calls)}</td>
                    <td className="num">{count(row.failed)}</td>
                    <Retried counts={retries && (retries.by_tool[row.tool] ?? NOTHING)} />
                    <td className="num">{count(row.unfinished)}</td>
                    <td className="num">{duration(row.ms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {activities && (
        <section className="card">
          <h2>Shell commands</h2>
          <p className="muted">
            What each shell command was doing, as a model read it ({activities.models.join(", ") || "none answered"}): a reading, which can be
            wrong, and not a measurement. A command can be in several rows. {count(activities.named)} of{" "}
            {counted(activities.named + activities.unnamed, "command")} named
            {activities.unnamed > 0 && `; the other ${count(activities.unnamed)} have no answer: the model was not sure of them, did not read them, or was not asked`}.
            {activities.rows.length > 0 && <> {retryReason(activityReasons)}</>}
          </p>
          {activities.rows.length > 0 && (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Activity</th>
                    <th scope="col" className="num">Commands</th>
                    <th scope="col" className="num">Failed</th>
                    <th scope="col" className="num">Retried</th>
                    <th scope="col" className="num">Total time</th>
                  </tr>
                </thead>
                <tbody>
                  {activities.rows.map((row) => (
                    <tr key={row.activity}>
                      <th scope="row">{row.activity}</th>
                      <td className="num">{count(row.commands)}</td>
                      <td className="num">{count(row.failed)}</td>
                      <Retried counts={retries && (retries.by_activity[row.activity] ?? NOTHING)} />
                      <td className="num">{duration(row.ms)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {(s.reviews ?? []).length > 0 && (
        <section className="card">
          <h2>Reviews</h2>
          <p className="muted">
            Each time a review command ran. Its cost is its subagents' only, already part of the session's cost: a floor, without
            the main thread's own tokens. A review in the cloud is billed apart, and what it cost is not known.
          </p>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Command</th>
                  <th scope="col">Effort</th>
                  <th scope="col">Where</th>
                  <th scope="col" className="num">Subagents</th>
                  <th scope="col" className="num">Cost</th>
                  <th scope="col" className="num">Took</th>
                  <th scope="col" className="num">Findings</th>
                </tr>
              </thead>
              <tbody>
                {(s.reviews ?? []).map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">{dateTime(r.at)}</td>
                    <th scope="row">
                      /{r.command}
                      {r.pull_number != null && ` #${r.pull_number}`}
                      <span className="muted">
                        {r.via === "skill" ? ", by the agent" : r.via === "slash_command" ? ", typed" : ""}
                        {r.target ? `, of ${reviewTarget(r.target)}` : ""}
                        {r.agent_id ? ", in a subagent" : ""}
                      </span>
                    </th>
                    <td>{r.effort ?? "–"}</td>
                    <td>{r.ran === "cloud" ? "the cloud" : "here"}</td>
                    <td className="num">{count(r.subagents ?? 0)}</td>
                    <td className="num">{r.estimated_cost_usd != null ? usd(r.estimated_cost_usd) : r.ran === "cloud" ? "not known" : "–"}</td>
                    <td className="num">{r.duration_ms != null ? duration(r.duration_ms) : "–"}</td>
                    <td className="num">{r.findings != null ? count(r.findings) : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {(s.subagents ?? []).length > 0 && (
        <section className="card">
          <h2>Subagents</h2>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Type</th>
                  {hasText && <th scope="col">Task</th>}
                  <th scope="col" className="num">Tool calls</th>
                  <th scope="col" className="num">Output tokens</th>
                  <th scope="col" className="num">Estimated cost</th>
                </tr>
              </thead>
              <tbody>
                {(s.subagents ?? []).map((a) => (
                  <tr key={a.agent_id}>
                    <th scope="row">{a.agent_type || "–"}</th>
                    {hasText && <td className="title">{a.description ?? ""}</td>}
                    <td className="num">{count(a.tool_calls ?? 0)}</td>
                    <td className="num">{compact(a.output_tokens ?? 0)}</td>
                    <td className="num">{a.estimated_cost_usd == null ? "–" : usd(a.estimated_cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}
