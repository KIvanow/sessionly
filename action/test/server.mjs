/** A fake server that sets no policy for the organisation: its `GET /prs/policy` is answered so, and is no call of its own. */
export const noPolicy = (server) => async (method, path, body) => (method === "GET" && path === "/prs/policy" ? { policy: null } : server(method, path, body));
