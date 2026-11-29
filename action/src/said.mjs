// What more than one part of a run says of an error, said one way.

/** Text as one line, for a warning. */
export const oneLine = (err) => String(err?.message ?? err).replace(/\r?\n/g, " ");

/**
 * Whether the Sessionly server answered as one from before a route does: it
 * has no such address (404), and tells a ci token, which reaches its pull
 * request routes only, so (403).
 */
export const fromBefore = (err) => err?.status === 404 || (err?.status === 403 && /only reports pull requests/.test(err?.message ?? ""));
