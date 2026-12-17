import type { Attention, SpendOutliers } from "@sessionly/schema";
import { useId, type ReactNode } from "react";
import { query } from "./api.ts";
import { scopeParams, type Pick, type Scope } from "./App.tsx";
import { attentionFailed, costMark, current, dayLink, hasAttention, notListed, spendRule, timesMedian } from "./attention.ts";
import { count, dateTime, dayLabel, modelName, repoName, toolName } from "./format.ts";
import { sessionHref } from "./Sessions.tsx";
import { useApi } from "./useApi.ts";

const PRICES = "https://github.com/KIvanow/sessionly/blob/main/CONTRIBUTING.md#prices";
const PRICE_TABLE = "https://github.com/KIvanow/sessionly/blob/main/crates/sessionly/src/pricing.rs";

interface Props {
  token: string;
  scope: Scope;
  /** Whether to name whose sessions they are (admins). */
  showUsers: boolean;
  /** Narrow the page to a day, as the cost chart does. */
  onPick: (pick: Pick | null) => void;
  onSignOut: () => void;
}

/**
 * Models with no price, and sessions and days that cost far more than the
 * usual: over the whole period, as the cost chart is. Not shown when there is
 * nothing to say, or while it loads (nor what was loaded for another scope).
 */
export function NeedsAttention({ token, scope, showUsers, onPick, onSignOut }: Props) {
  const path = `/attention${query(scopeParams(scope, true))}`;
  const found = useApi<Attention>(token, path, onSignOut);
  if (found.error && found.dataPath === path) return <p role="alert">{attentionFailed(found.error)}</p>;
  const a = current(found, path);
  if (!a || !hasAttention(a)) return null;
  return (
    <section className="card attention" aria-label="Needs attention">
      <div className="card-head">
        <h2>Needs attention</h2>
      </div>
      {a.unpriced_models.length > 0 && (
        <>
          <h3>Models with no price</h3>
          <p className="muted hint">
            Their requests are in no cost figure, so the cost here is lower than what was spent. A price is added to{" "}
            <a href={PRICE_TABLE}>the price table</a> once the model's maker publishes one: see{" "}
            <a href={PRICES}>Prices</a>. It is never guessed.
          </p>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Model</th>
                  <th scope="col" className="num">Requests</th>
                  <th scope="col" className="num">Sessions</th>
                  {showUsers && <th scope="col" className="num">People</th>}
                  <th scope="col">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {a.unpriced_models.map((m) => (
                  <tr key={m.model}>
                    <th scope="row" className="name" title={m.model}>{modelName(m.model)}</th>
                    <td className="num">{count(m.requests)}</td>
                    <td className="num">{count(m.sessions)}</td>
                    {showUsers && <td className="num">{m.people === null ? "–" : count(m.people)}</td>}
                    <td className="nowrap">{dateTime(m.last_seen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {a.sessions.over > 0 && (
        <Outliers title="Costly sessions" rule={a.sessions} what="session" heads={["Session", ...(showUsers ? ["Person"] : []), "Repository", "Files changed"]}>
          {a.sessions.top.map((s) => (
            <tr key={`${s.machine_id}/${s.source}/${s.session_id}`}>
              <th scope="row" className="name">
                <a href={sessionHref(s)}>{s.title || `${toolName(s.source)} ${s.session_id.slice(0, 8)}`}</a>
                <span className="under">{dayLabel(s.day)}</span>
              </th>
              {showUsers && <td>{s.owner_email}</td>}
              <td>{repoName(s.repo)}</td>
              <td className="num">{count(s.files_changed)}</td>
              <CostCells item={s} />
            </tr>
          ))}
        </Outliers>
      )}
      {a.days.over > 0 && (
        <Outliers title="Costly days" rule={a.days} what="day" heads={["Day", "Sessions"]}>
          {a.days.top.map((d) => {
            const to = dayLink(d);
            return (
              <tr key={d.day}>
                <th scope="row" className="name">
                  {to.session ? (
                    <>
                      <a href={sessionHref(to.session)}>{dayLabel(d.day)}</a>
                      <span className="under">{to.note}</span>
                    </>
                  ) : (
                    <button className="quiet" onClick={() => onPick({ start: d.day, span: "day" })}>
                      {dayLabel(d.day)}
                    </button>
                  )}
                </th>
                <td className="num">{count(d.sessions)}</td>
                <CostCells item={d} />
              </tr>
            );
          })}
        </Outliers>
      )}
    </section>
  );
}

/** The cost, marked where it is an estimate or misses requests, and how far above the median it is. */
function CostCells({ item }: { item: { cost_usd: number; estimated: boolean; partial: boolean; times_median: number } }) {
  const { cost, note } = costMark(item);
  return (
    <>
      <td className="num">
        {cost}
        {note && <span className="under">{note}</span>}
      </td>
      <td className="num">{timesMedian(item.times_median)}</td>
    </>
  );
}

function Outliers(props: { title: string; rule: SpendOutliers<unknown>; what: "session" | "day"; heads: string[]; children: ReactNode }) {
  const why = useId();
  const { rule, what } = props;
  return (
    <>
      <h3>{props.title}</h3>
      <p className="muted hint">
        {/* Focusable, so that a keyboard or a tap opens what it means too. */}
        <span className="explained" tabIndex={0} aria-describedby={why}>
          <span>Far above the usual {what} here</span>
          <span className="explanation" role="tooltip" id={why}>
            {spendRule(rule, what)} A {what} with no cost figure is never listed.
          </span>
        </span>
      </p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {props.heads.map((h, i) => (
                <th scope="col" key={h} className={i === 0 || h === "Person" || h === "Repository" ? undefined : "num"}>{h}</th>
              ))}
              <th scope="col" className="num">Cost</th>
              <th scope="col" className="num">Above the usual</th>
            </tr>
          </thead>
          <tbody>{props.children}</tbody>
        </table>
      </div>
      {rule.over > rule.top.length && <p className="muted hint">{notListed(rule.over, rule.top.length, what)}</p>}
    </>
  );
}
