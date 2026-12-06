// When a session counts as seen, for the database that finds sessions by it
// (db.ts) and for everything that asks by a time (sessions.ts, inventory.ts).

/**
 * When a session counts as seen, as SQL of a session: as it started, or as
 * it came here where it says no start, or says one that cannot be right.
 * Before 2020 none of these agents was there, and a clock that says so has
 * lost its time (1970, as one starts again from). After it came it had
 * started, whatever a clock ahead of the time says. So a session without a
 * start is of a time, not of none, and one machine's wrong clock does not
 * make a version years old, or new for years, for everyone. A clock that is
 * behind by less is taken at its word: nothing here tells it from a session
 * sent late. Never null: every session has the time it came.
 *
 * Worked out as it is asked for, not kept in a column: keeping it would
 * write every session again as the server starts. Sessions are found by it
 * (the `sessions_seen` index), which holds for these very words only, and
 * they are in a migration that has shipped: they stay as they are, and a
 * new rule is a new migration with an index of its own.
 */
export const SEEN_AT = `least(coalesce(CASE WHEN started_at >= '2020-01-01T00:00:00Z' THEN started_at END, first_received_at), first_received_at)`;

/**
 * When a session was last going: as it ended, where that can be right (the
 * rule `SEEN_AT` has for a start), and no later than the server last heard
 * of it: a machine whose clock is ahead would else be in use whenever it is
 * asked about. One that says no end was last going, for all that is known,
 * as it started. When it was last heard of does not say: a session is sent
 * again long after it ended, with what became of its lines.
 */
export const ENDED_AT = `greatest(${SEEN_AT}, least(coalesce(CASE WHEN ended_at >= '2020-01-01T00:00:00Z' THEN ended_at END, ${SEEN_AT}), updated_at))`;
