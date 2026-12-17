/** A fake server that sets no policy for the organisation: its `GET /prs/policy` is answered so, and is no call of its own. */
export const noPolicy = (server) => async (method, path, body) => (method === "GET" && path === "/prs/policy" ? { policy: null } : noFindings(server)(method, path, body));

/** A fake server that knows of no local review run's findings: its `GET /prs/findings` is answered so, and is no call of its own. */
export const noFindings = (server) => async (method, path, body) => (method === "GET" && path.startsWith("/prs/findings?") ? { runs: [] } : server(method, path, body));
