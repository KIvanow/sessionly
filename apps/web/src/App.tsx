import type { Arrival, AuthOptions, FilterOptions, Me, SignedIn } from "@sessionly/schema";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  ApiError,
  clearSessions,
  dropSession,
  keepSession,
  open,
  savedSessions,
  savedToken,
  saveToken,
  type Saved,
} from "./api.ts";
import { arrive, doors, landingOf } from "./arrival.ts";
import { Arrived } from "./Arrived.tsx";
import { Brand } from "./Brand.tsx";
import { Comparison } from "./Comparison.tsx";
import { Connect } from "./Connect.tsx";
import { Excluded } from "./Excluded.tsx";
import { Login } from "./Login.tsx";
import { Overview } from "./Overview.tsx";
import { Pulls } from "./Pulls.tsx";
import { PullView } from "./PullView.tsx";
import { SessionView } from "./SessionView.tsx";
import { Sessions } from "./Sessions.tsx";
import { Team } from "./Team.tsx";
import { Versions } from "./Versions.tsx";
import { Mcp } from "./Mcp.tsx";
import { dayLabel, modelName, repoChoiceName, repoName, toolName } from "./format.ts";
import { useApi } from "./useApi.ts";

/** How long before asking a server that did not answer again. */
const RETRY_MS = 5_000;

/** What only happened to go wrong: no answer (status 0), too many at once, or the server's own trouble. */
const passing = (err: Error) => !(err instanceof ApiError) || err.status === 0 || err.status === 429 || err.status >= 500;

export interface Scope {
  /** "7", "30", "90" days back, or "all". */
  period: string;
  user: string;
  repo: string;
  /** An agent (`claude-code`, `cursor`, `grok`, `codex`, `opencode`), or "" for all. */
  tool: string;
  /** A model id, or "" for all. */
  model: string;
  /** Where sessions ran: "local", "cloud", or "" for both. */
  where: string;
  /** One day or week picked on the cost chart, or null for the whole period. */
  pick: Pick | null;
}

/** A column of the cost chart: the UTC day (YYYY-MM-DD) it starts, and how long it is. */
export interface Pick {
  start: string;
  span: "day" | "week";
}

/** The first and last moment of a picked column, as an ISO range (end exclusive). */
export function pickRange(pick: Pick): { since: string; until: string } {
  const start = Date.parse(`${pick.start}T00:00:00Z`);
  const end = start + (pick.span === "week" ? 7 : 1) * 86_400_000;
  return { since: new Date(start).toISOString(), until: new Date(end).toISOString() };
}

/**
 * The scope as query parameters for the API. With `wholePeriod`, a column
 * picked on the cost chart is left out: the chart itself still shows them all.
 */
export function scopeParams(scope: Scope, wholePeriod = false): Record<string, string | undefined> {
  const days = Number(scope.period);
  // Rounded to the hour so the same scope gives the same request.
  let since = Number.isFinite(days)
    ? new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - days * 86_400_000).toISOString()
    : undefined;
  let until: string | undefined;
  if (scope.pick && !wholePeriod) {
    const range = pickRange(scope.pick);
    // A week's column can start before the period does: only the part inside it counts.
    if (!since || range.since > since) since = range.since;
    until = range.until;
  }
  return {
    since,
    until,
    user: scope.user || undefined,
    repo: scope.repo || undefined,
    tool: scope.tool || undefined,
    model_is: scope.model || undefined,
    runtime: scope.where || undefined,
  };
}

function useHash(): string {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash.replace(/^#\/?/, "");
}

export function App() {
  const [token, setToken] = useState<string | null>(savedToken);
  const [me, setMe] = useState<Me | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [options, setOptions] = useState<AuthOptions | null>(null);
  const [arriving, setArriving] = useState(() => landingOf(window.location.hash)?.arrived === true);
  const [back, setBack] = useState<Arrival | null>(null);
  const [leaving, setLeaving] = useState(false);
  /** Sessions the server could not be told to end, kept (not stored) to try again. */
  const [unended, setUnended] = useState<string[]>([]);
  /** Why a server that opens without signing in did not: a token is the way in then. */
  const [unopened, setUnopened] = useState<string | null>(null);
  /** Counts the tries at opening it, to try once more. */
  const [attempt, setAttempt] = useState(0);
  /** The session the server last opened the dashboard with. */
  const [openedToken, setOpenedToken] = useState<string | null>(null);
  /** Why the dashboard is not opened again until this page is loaded anew. */
  const [refused, setRefused] = useState<string | null>(null);

  const use = (value: string | null) => {
    saveToken(value);
    setMe(null);
    setToken(value);
    // Why it did not open was of the session before: left without one, it is asked anew.
    setUnopened(null);
    if (value !== null) setRefused(null);
    if (value === null) setAttempt((n) => n + 1);
  };
  /** The server no longer accepts this session. If there is one in another organisation, that one is next. */
  const signOut = () => {
    const left = token ? dropSession(token) : savedSessions();
    use(left[0]?.token ?? null);
  };
  /** Tell the server to end these sessions. Returns the ones it could not be told about. */
  const end = async (tokens: string[]): Promise<string[]> => {
    const answers = await Promise.allSettled(tokens.map((each) => api(each, "/auth/session", { method: "DELETE" })));
    return tokens.filter((_, i) => {
      const answer = answers[i];
      // A session the server no longer accepts is ended already.
      return answer?.status === "rejected" && !(answer.reason instanceof ApiError && answer.reason.status === 401);
    });
  };
  const notEnded = (left: string[]) =>
    left.length
      ? `This browser has forgotten its sessions, but the server could not be told to end ${
          left.length === 1 ? "one of them" : `${left.length} of them`
        }. Until it is, a copy of that session would still work, for up to a week.`
      : null;
  /**
   * Sign out on purpose: of every organisation this browser is signed in to,
   * and on the server too. Leaving one and landing in another would be the
   * wrong thing on a computer someone else uses next. The browser forgets
   * the sessions whatever the server answers, and says so if the server did
   * not hear.
   */
  const leave = async () => {
    const all = new Set(savedSessions().map((s) => s.token));
    if (token && me?.signed_in) all.add(token);
    setLeaving(true);
    clearSessions();
    const left = await end([...all]);
    use(null);
    setUnended(left);
    setProblem(notEnded(left));
    setLeaving(false);
  };
  const endAgain = async () => {
    setLeaving(true);
    const left = await end(unended);
    setUnended(left);
    setProblem(notEnded(left));
    setLeaving(false);
  };

  useEffect(() => {
    let current = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const ask = () =>
      open<AuthOptions>("/auth/options")
        // A server from before signing in with Google or GitHub names no providers.
        .then((offered) => current && setOptions({ ...offered, providers: offered.providers ?? [] }))
        .catch((err: Error) => {
          if (!current) return;
          // An older server, or none: a token is the way in. One that did not
          // answer is asked again, as it may open without signing in.
          setOptions((had) => had ?? { hosted: false, providers: [], signup: false, inviteCode: false });
          if (passing(err)) again = setTimeout(ask, RETRY_MS);
        });
    void ask();
    return () => {
      current = false;
      clearTimeout(again);
    };
  }, []);

  // A server of your own opens without signing in: it hands this browser a
  // session as its admin, and another once that one runs out. What only
  // happened to fail (no answer, too many at once) is tried again, behind
  // the token's form, which stays as it is; anything else, once this
  // browser is left without a session again.
  useEffect(() => {
    if (token || !options?.noSignIn || refused) return;
    let current = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    open<SignedIn>("/auth/open", {})
      .then((opened) => current && (setProblem(null), setOpenedToken(opened.token), use(opened.token)))
      .catch((err: Error) => {
        if (!current) return;
        setUnopened(err.message);
        if (passing(err)) again = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS);
      });
    return () => {
      current = false;
      clearTimeout(again);
    };
  }, [token, options, attempt, refused]);

  /** Signed in: this browser keeps the session, and shows the organisation. */
  const signedIn = (signed: SignedIn) => {
    keepSession({ org: signed.org.id, name: signed.org.name, token: signed.token });
    setProblem(null);
    setBack(null);
    use(signed.token);
    window.location.hash = signed.created ? "#/connect" : "#/";
  };

  // Back from Google or GitHub. The address says only that: the sign-in is
  // in a cookie the server gave this browser, and a link to this page has
  // nothing in it for anyone else. First the server is asked where this
  // person can sign in. Someone in one organisation, which they have signed
  // in to before, goes straight there, unless this browser is signed in
  // somewhere already. Anyone else is shown what there is and asked: being
  // added to an organisation is someone else's doing, and must not sign
  // anyone in to a place they did not choose.
  useEffect(() => {
    const land = () => {
      const landing = landingOf(window.location.hash);
      if (!landing) return;
      window.history.replaceState(null, "", window.location.pathname);
      if (landing.arrived) setArriving(true);
      void arrive(landing)
        .then((outcome) => {
          if (outcome.kind === "entered") signedIn(outcome.signed);
          else if (outcome.kind === "ask") (setProblem(null), setBack(outcome.arrival));
          else if (outcome.kind === "problem") setProblem(outcome.text);
        })
        .finally(() => setArriving(false));
    };
    land();
    window.addEventListener("hashchange", land);
    return () => window.removeEventListener("hashchange", land);
  }, []);

  useEffect(() => {
    if (!token) return;
    let current = true;
    api<Me>(token, "/me")
      .then((who) => current && (setMe(who), setProblem(null)))
      .catch((err: Error) => {
        if (!current) return;
        if (err instanceof ApiError && err.status === 401 && token === openedToken) {
          // Refused as soon as it was handed out (a proxy that asks for something of its own):
          // opening again would only be refused again, so it is not.
          saveToken(null);
          setToken(null);
          setRefused("The server handed out a session and then refused it. A proxy in front of it may be refusing what the dashboard sends.");
        } else if (err instanceof ApiError && err.status === 401) {
          signOut();
          setProblem("That token is not accepted.");
        } else {
          setProblem(err.message);
        }
      });
    return () => {
      current = false;
    };
  }, [token]);

  if (arriving || leaving) {
    return (
      <main className="center">
        <Brand />
        <p>{leaving ? "Signing out…" : "Signing in…"}</p>
      </main>
    );
  }
  // Not until the server has said what it offers: whether an organisation
  // may be created here decides which page this is.
  if (back && !options) {
    return (
      <main className="center">
        <p>Signing in…</p>
      </main>
    );
  }
  if (back) {
    return (
      <Arrived
        arrival={back}
        options={options}
        enter={(where) => doors.enter(where).then(signedIn)}
        onMore={() =>
          doors.check(back.orgs.filter((org) => org.first_time).length).then((next) =>
            setBack({ ...back, orgs: [...back.orgs, ...next.orgs], more: next.more }),
          )
        }
        onCancel={() => {
          // Over on the server too. If it cannot be told, it runs out by itself in minutes.
          void doors.cancel().catch(() => {});
          setBack(null);
        }}
      />
    );
  }
  if (!token && (!options || (options.noSignIn && unopened === null && !refused))) {
    return (
      <main className="center">
        <Brand />
        <p>Loading…</p>
      </main>
    );
  }
  if (!token) {
    return (
      <Login
        options={options}
        problem={refused ?? problem ?? (unopened ? `The dashboard could not be opened: ${unopened}` : null)}
        onRetry={unended.length ? endAgain : undefined}
        onToken={(value) => {
          setProblem(null);
          use(value);
        }}
        // The website's Demo button leads here: signing in then takes them straight into the demo.
        start={window.location.hash === "#/demo" && options?.providers.length ? "demo" : undefined}
      />
    );
  }
  if (!me) {
    return (
      <main className="center">
        <Brand />
        {problem ? (
          <p role="alert">
            {problem} <button onClick={signOut}>Sign in again</button>
          </p>
        ) : (
          <p>Loading…</p>
        )}
      </main>
    );
  }
  return (
    <Shell
      token={token}
      me={me}
      people={(options?.providers.length ?? 0) > 0}
      address={options?.publicUrl || window.location.origin}
      hosted={options?.hosted === true}
      options={options}
      sessions={savedSessions()}
      onSwitch={use}
      onSignOut={signOut}
      onLeave={leave}
    />
  );
}

/** What each page is, said at its top. A single session names itself. */
const HEADINGS: Record<string, { title: string; about: string }> = {
  "": { title: "Overview", about: "What the agents did, what it cost, and how much of what they wrote is still there." },
  sessions: { title: "Sessions", about: "Browse by date or select Retries to see the most unchanged retries first." },
  versions: { title: "Agent versions", about: "Which agent and which version each person and machine runs, and who is behind." },
  mcp: { title: "MCP", about: "Calls to MCP servers and their tools, including calls by subagents." },
  compare: { title: "Compare", about: "Agents side by side, with the sample size next to every number." },
  pulls: { title: "Pull requests", about: "How much of each pull request agents wrote, and how those lines fared in review." },
  team: { title: "Team", about: "Who can get in, and the tokens machines and services connect with." },
  connect: { title: "Connect", about: "A token for each of your machines, and how to capture sessions elsewhere." },
};

function Shell({
  token,
  me,
  people,
  address,
  hosted,
  options: auth,
  sessions,
  onSwitch,
  onSignOut,
  onLeave,
}: {
  token: string;
  me: Me;
  /** Whether people can be added, to sign in with Google or GitHub. */
  people: boolean;
  /** Where people sign in: what someone who was added is told. */
  address: string;
  /** A service many organisations share: no license files there. */
  hosted: boolean;
  /** What the server offers for signing in: whether a viewer of the demo may create an organisation of their own. */
  options: AuthOptions | null;
  /** Sessions in other organisations, to switch to. */
  sessions: Saved[];
  onSwitch: (token: string) => void;
  /** The server no longer accepts the token. */
  onSignOut: () => void;
  /** The person chose to sign out. */
  onLeave: () => void;
}) {
  const route = useHash();
  const [scope, setScope] = useState<Scope>({
    period: "30",
    user: "",
    repo: "",
    tool: "",
    model: "",
    where: "",
    pick: null,
  });
  const options = useApi<FilterOptions>(token, "/filters", onSignOut);
  const [revision, setRevision] = useState(0);
  // A page's own settings may follow its address, after a `?` (the Compare page's): they are the page's to read.
  const [page, ...rest] = route.split("?")[0]!.split("/");
  const isAdmin = me.role === "admin";
  // A viewer, of the organisation a repository is shown in, sees what an admin sees and changes nothing.
  const viewer = me.role === "viewer";
  const seesAll = isAdmin || viewer;
  // From the demo, a way to an organisation of their own, where anyone may make one.
  const mayCreate = viewer && auth?.signup === true;
  const refresh = () => {
    options.reload();
    setRevision((n) => n + 1);
  };

  const view = useMemo(() => {
    if (page === "sessions") return <Sessions key={revision} token={token} scope={scope} onSignOut={onSignOut} />;
    if (page === "session" && rest.length === 3) {
      return <SessionView token={token} address={rest.join("/")} onSignOut={onSignOut} />;
    }
    if (page === "mcp") return <Mcp key={revision} token={token} scope={scope} showUsers={seesAll} onSignOut={onSignOut} />;
    if (page === "versions") {
      return <Versions key={revision} token={token} showUsers={seesAll} users={options.data?.users ?? []} tools={options.data?.tools ?? []} onSignOut={onSignOut} />;
    }
    if (page === "compare") {
      return (
        <Comparison
          key={revision}
          token={token}
          showUsers={seesAll}
          users={options.data?.users ?? []}
          repos={options.data?.repos ?? []}
          runtimes={options.data?.runtimes ?? []}
          onSignOut={onSignOut}
        />
      );
    }
    if (page === "team" && isAdmin) {
      return (
        <Team
          token={token}
          people={people}
          address={address}
          myEmail={me.email}
          orgName={me.org_name ?? me.org}
          owner={me.owner}
          hosted={hosted}
          onSignOut={onSignOut}
        />
      );
    }
    if (page === "connect" && !viewer) return <Connect token={token} me={me} onSignOut={onSignOut} />;
    if (page === "pull" && seesAll && rest.length === 2 && /^[1-9]\d*$/.test(rest[1]!)) {
      let repo: string | null = null;
      try {
        repo = decodeURIComponent(rest[0]!);
      } catch {
        // not an address this dashboard made: the overview, below
      }
      // A page of its own for each: none of one pull request shows under another's address.
      if (repo) return <PullView key={`${repo}#${rest[1]}`} token={token} repo={repo} number={Number(rest[1])} readOnly={viewer} onSignOut={onSignOut} />;
    }
    if (page === "pulls" && seesAll) {
      return (
        <Pulls token={token} scope={scope} setScope={setScope} repos={options.data?.repos ?? []} readOnly={viewer} onSignOut={onSignOut} />
      );
    }
    return (
      <Overview
        key={revision}
        token={token}
        scope={scope}
        showUsers={seesAll}
        onPick={(pick) => setScope((current) => ({ ...current, pick }))}
        onSignOut={onSignOut}
      />
    );
  }, [page, rest.join("/"), token, scope, isAdmin, viewer, seesAll, options.data, people, address, hosted, me, revision]);

  const scoped = page === "" || page === "sessions" || page === "mcp";
  const repos = options.data?.repos ?? [];
  // A stopped repository leaves the list once its sessions are gone. Keep it
  // while it is selected, so the control under the filters still names it.
  const repoChoices = scope.repo && !repos.includes(scope.repo) ? [scope.repo, ...repos] : repos;
  const repoLabel = repoChoiceName(repoChoices);
  const orgName = me.org !== "default" && me.org_name ? me.org_name : null;
  const heading = HEADINGS[page === "team" ? (isAdmin ? page : "") : page === "pulls" ? (seesAll ? page : "") : page === "connect" && viewer ? "" : (page ?? "")];
  const link = (target: string, label: string) => (
    <a href={`#/${target}`} aria-current={page === target || (target === "pulls" && page === "pull") ? "page" : undefined}>
      {label}
    </a>
  );

  // Their own organisation, made the way anyone makes one; the demo stays among their sessions.
  if (page === "create" && mayCreate) {
    return <Login options={auth} problem={null} onToken={onSwitch} start="create" onBack={() => (window.location.hash = "#/")} backLabel="Back to the demo" />;
  }
  // The website's Demo button, for someone signed in here already: the same way in, and taken into the demo.
  if (page === "demo") {
    return <Login options={auth} problem={null} onToken={onSwitch} start="demo" onBack={() => (window.location.hash = "#/")} />;
  }

  return (
    <>
      <header className="top">
        <div>
          <Brand />
          <nav aria-label="Main">
            {link("", "Overview")}
            {link("sessions", "Sessions")}
            {link("versions", "Versions")}
            {link("mcp", "MCP")}
            {/* Once there are two agents to set side by side. The page itself is always there, and says why when there are not. */}
            {((options.data?.tools.length ?? 0) > 1 || page === "compare") && link("compare", "Compare")}
            {seesAll && link("pulls", "Pull requests")}
            {isAdmin && link("team", "Team")}
            {!viewer && link("connect", "Connect")}
            {mayCreate && link("create", "Create your organisation")}
          </nav>
          <span className="who">
            {sessions.length > 1 ? (
              <select aria-label="Organisation" value={token} onChange={(e) => onSwitch(e.target.value)}>
                {sessions.map((s) => (
                  <option key={s.org} value={s.token}>
                    {s.name}
                  </option>
                ))}
              </select>
            ) : (
              orgName && <span className="org">{orgName}</span>
            )}
            <span>
              {me.email} · {me.role}
            </span>
            {/* An opened dashboard would only be opened again. Any other session signs out, a pasted token too. */}
            {!me.opened && <button onClick={onLeave}>Sign out</button>}
          </span>
        </div>
      </header>
      <main>
        {heading && (
          <div className="page-head">
            <p className="eyebrow">{orgName ?? "Your team"}</p>
            <h1>{heading.title}</h1>
            <p>{heading.about}</p>
          </div>
        )}
        {scoped && (
          <form className="filters" aria-label="Filters" onSubmit={(e) => e.preventDefault()}>
            <label>
              Period
              <select value={scope.period} onChange={(e) => setScope({ ...scope, period: e.target.value, pick: null })}>
                <option value="7">Last 7 days</option>
                <option value="30">Last 30 days</option>
                <option value="90">Last 90 days</option>
                <option value="all">All time</option>
              </select>
            </label>
            {seesAll && (
              <label>
                Person
                <select value={scope.user} onChange={(e) => setScope({ ...scope, user: e.target.value })}>
                  <option value="">Everyone</option>
                  {options.data?.users.map((u) => <option key={u}>{u}</option>)}
                </select>
              </label>
            )}
            <label>
              Repository
              <select value={scope.repo} onChange={(e) => setScope({ ...scope, repo: e.target.value })}>
                <option value="">All repositories</option>
                {repoChoices.map((r) => (
                  <option key={r} value={r} title={r}>
                    {repoLabel(r)}
                  </option>
                ))}
              </select>
            </label>
            {(options.data?.tools.length ?? 0) > 1 && (
              <label>
                Tool
                <select value={scope.tool} onChange={(e) => setScope({ ...scope, tool: e.target.value })}>
                  <option value="">All tools</option>
                  {options.data?.tools.map((t) => (
                    <option key={t} value={t}>
                      {toolName(t)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(options.data?.runtimes?.length ?? 0) > 1 && (
              <label>
                Ran
                <select value={scope.where} onChange={(e) => setScope({ ...scope, where: e.target.value })}>
                  <option value="">Anywhere</option>
                  <option value="local">On people's machines</option>
                  <option value="cloud">In the cloud</option>
                </select>
              </label>
            )}
            <label>
              Model
              <select value={scope.model} onChange={(e) => setScope({ ...scope, model: e.target.value })}>
                <option value="">All models</option>
                {options.data?.models.map((m) => (
                  <option key={m} value={m}>
                    {modelName(m)}
                  </option>
                ))}
              </select>
            </label>
            {scope.pick && (
              <div className="picked">
                <span className="label">{scope.pick.span === "week" ? "Week" : "Day"}</span>
                <span>
                  <span className="chip">
                    {scope.pick.span === "week" ? `Week of ${dayLabel(scope.pick.start)}` : dayLabel(scope.pick.start)}
                  </span>{" "}
                  <button type="button" className="quiet" onClick={() => setScope({ ...scope, pick: null })}>
                    Clear
                  </button>
                </span>
              </div>
            )}
          </form>
        )}
        {scoped && !viewer && <Excluded token={token} repo={scope.repo} onChange={refresh} onSignOut={onSignOut} />}
        {view}
      </main>
    </>
  );
}
