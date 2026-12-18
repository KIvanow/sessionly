// Which of the files an upload names are its repository's.
import { REWRITTEN_BELOW, type Upload } from "@sessionly/schema";

/**
 * A path outside the session's repository, as a regular expression that
 * Postgres reads the same way: one left from the home directory (`~/…`) or
 * from the root of the file system (`/tmp/…`, `C:\…`), or relative but
 * above the repository (`../client/x.ts`, `..`). The collector sends a file
 * of the repository relative to it, and no other (`outside` in
 * crates/sessionly/src/upload.rs); one from before that sent the others too.
 */
export const OUTSIDE_REPO = "^([/\\\\~]|[A-Za-z]:|\\.\\.([/\\\\]|$))";

/**
 * A path that has a `..` anywhere in it, as a regular expression that
 * Postgres reads the same way: it may go above the repository partway
 * (`a/../../x`), which no regular expression can tell from one that does
 * not (`a/../b`). What reads stored sessions in SQL leaves both out until
 * they are made what they would be stored as now, which tells them apart.
 */
export const GOES_UP = "(^|[/\\\\])\\.\\.([/\\\\]|$)";

const outside = new RegExp(OUTSIDE_REPO);

/**
 * `path` with its `.` and `..` taken out as far as they go, read as text
 * and not on the disk, with `/` between its parts; or null where it goes
 * above where it starts: above the repository for a relative path, above
 * the home directory for one of `~/…`, above the root for any other.
 */
export function lexical(path: string): string | null {
  const slashed = path.replace(/\\/g, "/");
  const head = /^(\/\/|\/|[A-Za-z]:\/?|~(?:\/|$))?/.exec(slashed)![0];
  const parts: string[] = [];
  for (const part of slashed.slice(head.length).split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length === 0) return null;
    else parts.pop();
  }
  return head + parts.join("/");
}

/** Whether a path an upload names is outside the session's repository: as it starts, or as it goes on. */
export const outsideRepo = (path: unknown): boolean => typeof path === "string" && (outside.test(path) || lexical(path) === null);

/**
 * A path from the root of the file system (`/tmp/…`, `C:\…`) or above the
 * repository: outside it, and not under the home directory either, which a
 * collector sends as `~/…`. Such a path says what one of the home directory
 * does not: a scratch directory's name holds the user's and the repository's.
 */
export const FROM_ROOT = "^([/\\\\]|[A-Za-z]:|\\.\\.([/\\\\]|$))";
const fromRootStart = new RegExp(FROM_ROOT);
/** That, or a path that goes above where it starts as it goes on (`~/../bob`, `/srv/web/../../x`). */
const fromRoot = (path: unknown): boolean => typeof path === "string" && (fromRootStart.test(path) || lexical(path) === null);

/** Whether `path` is the checkout at `root`, or in it, each read as `lexical` reads it. */
const inCheckout = (path: string, root: unknown): boolean => {
  const [at, top] = [lexical(path), typeof root === "string" && root !== "" ? lexical(root) : null];
  return at !== null && top !== null && top !== "" && (at === top || at.startsWith(top.endsWith("/") ? top : `${top}/`));
};

/** No more of a review run's findings' places than this are kept, as the collector keeps them, and no longer a path. */
export const MOST_LOCATIONS = 500;
const MOST_PATH = 1000;

const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Whether a session ran in the cloud: on a platform's sandbox, as its runtime or its machine says. */
export const inCloud = (s: { runtime?: { kind?: unknown } | null; machine_id?: unknown }): boolean =>
  s.runtime?.kind === "cloud" || s.machine_id === "cloud";

/** The counts of a session made of its files, and the figures of its rewrite measurement: `withinRepository` counts them again. */
export const FILE_COUNTS = ["files_read", "files_changed", "lines_added", "lines_removed"] as const;
export const REWRITE_FIGURES = ["files_measured", "files_rewritten", "lines_added", "lines_surviving"] as const;

/** A list an upload holds, or none: a payload an older server stored may hold anything in its place. */
const list = <T>(value: T[] | null | undefined): T[] => (Array.isArray(value) ? value : []);

/**
 * `upload` with only its repository's files: its files, the files of its
 * rewrite measurement, the files its tool calls name and its instruction
 * files. Its line hashes are kept but for those of a path from the root of
 * the file system: they are not shown, and an older collector sent a
 * worktree's copy of a file by its own path, `~/…`, which a pull request's
 * file is matched by too (`samePath` in pulls.ts). Where a file was taken
 * out, the counts made of them are counted again from those left, as the
 * collector counts them, and the checkpoints it brings, which are of all the
 * files measured, are left out. Of where review runs' findings point, the
 * places in the repository's files only. Where it ran is kept in the repository's
 * checkout or under the home directory only, as the collector sends it, or
 * of a cloud session as it was sent.
 * A home directory kept in git (an older collector sent it as a repository
 * at `~`) is no repository, and its files none of one; but a cloud
 * sandbox's home directory is its checkout when the collector sends `~`, and
 * that is one. A session in no repository has no files of one, nor counts,
 * rewrite figures or checkpoints made of them, whether it lists its files
 * or not. Applied to an upload
 * as it is stored, and to the sessions stored before (`keepWithinRepository`
 * in db.ts).
 */
export function withinRepository(upload: Upload): Upload {
  const s = upload.session;
  if (!s) return upload;
  // A cloud sandbox's home directory may well be its checkout, which the collector sends as `~` too.
  const home = s.repo?.root === "~" && !inCloud(s);
  // A session in no repository has no file of one: a relative path is of wherever it ran (`hello.py`).
  const repository = !home && Boolean(s.repo?.root || s.repo?.remote);
  const inRepo = (path: unknown) => repository && !outsideRepo(path);
  const session = { ...s };
  if (home) session.repo = null;
  // A cloud session's as it was sent: a sandbox holds nothing of anyone's, and a folder rule stops it by where it ran.
  if (!inCloud(s) && fromRoot(s.cwd) && !inCheckout(s.cwd as string, s.repo?.root)) session.cwd = null;

  const files = list(s.files);
  const kept = files.filter((f) => inRepo(f?.path));
  // Of a session in no repository, what was counted of files is of none, though it lists none (an older collector's).
  const counted = (of: unknown, names: readonly string[]) => names.some((name) => n((of as Record<string, unknown> | null | undefined)?.[name]) !== 0);
  if (kept.length < files.length || (!repository && counted(s.counts, FILE_COUNTS))) {
    session.files = kept;
    session.counts = {
      ...s.counts,
      files_read: kept.filter((f) => n(f.reads) > 0).length,
      files_changed: kept.filter((f) => n(f.writes) > 0).length,
      lines_added: kept.reduce((sum, f) => sum + n(f.lines_added), 0),
      lines_removed: kept.reduce((sum, f) => sum + n(f.lines_removed), 0),
    };
  }
  if (Array.isArray(s.tool_calls)) {
    session.tool_calls = s.tool_calls.map((call) =>
      call?.file_path != null && !inRepo(call.file_path) ? { ...call, file_path: null } : call,
    );
  }
  if (Array.isArray(s.instruction_files)) session.instruction_files = s.instruction_files.filter(inRepo);
  // Where review runs' findings point: files of the repository only, by a path a pull request could name.
  if (Array.isArray(s.reviews) && s.reviews.some((run) => Array.isArray(run?.locations))) {
    session.reviews = s.reviews.map((run) => {
      if (!Array.isArray(run?.locations)) return run;
      const placed = run.locations.filter(
        (at) => inRepo(at?.path) && !(at!.path as string).includes("://") && (at!.path as string).length <= MOST_PATH && Number.isInteger(at!.line) && at!.line! > 0,
      );
      return placed.length === run.locations.length && placed.length <= MOST_LOCATIONS ? run : { ...run, locations: placed.slice(0, MOST_LOCATIONS) };
    });
  }

  const out: Upload = { ...upload, session };
  const rewrite = upload.rewrite;
  const measured = list(rewrite?.files);
  const left = measured.filter((f) => inRepo(f?.path));
  if (rewrite && (left.length < measured.length || (!repository && counted(rewrite, REWRITE_FIGURES)))) {
    out.rewrite = {
      ...rewrite,
      files: left,
      files_measured: left.length,
      files_rewritten: left.filter((f) => n(f.lines_surviving) < REWRITTEN_BELOW * n(f.lines_added)).length,
      lines_added: left.reduce((sum, f) => sum + n(f.lines_added), 0),
      lines_surviving: left.reduce((sum, f) => sum + n(f.lines_surviving), 0),
    };
    delete out.checkpoints;
  }
  if (!repository && list(upload.checkpoints).length > 0) delete out.checkpoints;
  if (Array.isArray(upload.lines)) {
    const lines = repository ? upload.lines.filter((l) => !fromRoot(l?.path)) : [];
    if (lines.length < upload.lines.length) out.lines = lines;
  }
  return out;
}
