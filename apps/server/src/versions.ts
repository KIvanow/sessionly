// Which of two versions of an agent is the newer, told from the text an
// agent gives as its version. One reading of it, here, for everything that
// puts versions in order.

/** A version that can be put in order: its numbers, and what it is before, if it is a prerelease. */
export interface Parsed {
  /** `2.1.302` as [2, 1, 302]: two to four numbers. */
  core: number[];
  /** `alpha.2` as ["alpha", 2]; null for a release. */
  pre: (string | number)[] | null;
}

/** What is after a `-` and names a build: seven or more of the digits a commit is written in, and nothing else. */
const BUILD = /^[0-9a-fA-F]{7,}$/;

/** More digits than this in one number and it is not counted with: it would not be held exactly. */
const MOST_DIGITS = 15;

/**
 * `raw` as a version, or null where it cannot be put in order with others
 * (`latest`, a commit, nothing). Read as the agents write them: the first
 * word (`0.2.5 (abc1234)` is 0.2.5), without a `v` before it or a build
 * after `+`; then two to four numbers with dots between, and after a `-`
 * what it is before, as semver has it (`0.1.220-alpha.2`), unless that is a
 * commit, which is a build of the release.
 */
export function parseVersion(raw: string): Parsed | null {
  const word = raw.trim().split(/\s+/)[0] ?? "";
  const [named = ""] = word.replace(/^[vV]/, "").split("+");
  const dash = named.indexOf("-");
  const numbers = (dash < 0 ? named : named.slice(0, dash)).split(".");
  if (numbers.length < 2 || numbers.length > 4) return null;
  if (!numbers.every((n) => /^[0-9]+$/.test(n) && n.length <= MOST_DIGITS)) return null;
  const core = numbers.map(Number);
  if (dash < 0) return { core, pre: null };
  // A commit or a date after the dash says which build it is, not that it is before a release
  // (`2025.09.18-7ae6800`): put in order by its letters, one build would be older than another by chance.
  if (BUILD.test(named.slice(dash + 1))) return { core, pre: null };
  const before = named.slice(dash + 1).split(".");
  if (!before.every((part) => /^[0-9A-Za-z-]+$/.test(part))) return null;
  return { core, pre: before.map((part) => (/^[0-9]+$/.test(part) && part.length <= MOST_DIGITS ? Number(part) : part)) };
}

/**
 * Below 0 where `a` is the older, above where it is the newer, 0 where they
 * are the same version. Numbers by their size, and one with fewer of them
 * as if the rest were 0 (3.27 is 3.27.0). A release is newer than what came
 * before it with the same numbers; of two such, as semver orders them: part
 * by part, a number below a word, numbers by size and words by their
 * letters, and the one with more parts the newer where the rest is the same.
 */
export function compareVersions(a: Parsed, b: Parsed): number {
  for (let i = 0; i < Math.max(a.core.length, b.core.length); i += 1) {
    const differ = (a.core[i] ?? 0) - (b.core[i] ?? 0);
    if (differ !== 0) return differ;
  }
  return comparePrereleases(a, b);
}

function comparePrereleases(a: Parsed, b: Parsed): number {
  if (!a.pre || !b.pre) return a.pre ? -1 : b.pre ? 1 : 0;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i += 1) {
    const [x, y] = [a.pre[i]!, b.pre[i]!];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

/** Whether it is a version from before its release (`-alpha.2`, `-rc.1`, `-nightly`). */
export function isPrerelease(version: Parsed): boolean {
  return version.pre !== null;
}
