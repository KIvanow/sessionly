// What the rewrite rate counts as a rewritten file.

/**
 * A file counts as rewritten when less than this share of the agent's lines
 * in it survive: `REWRITTEN_BELOW` in crates/sessionly/src/rewrite.rs, which
 * cannot import this (a test in apps/server holds the two the same).
 */
export const REWRITTEN_BELOW = 0.5;
