// Which of the files an upload names are its repository's.
import type { Upload } from "@sessionly/schema";

/**
 * A path outside the session's repository, as a regular expression that
 * Postgres reads the same way: one left from the home directory (`~/…`) or
 * from the root of the file system (`/tmp/…`, `C:\…`). The collector sends
 * a file of the repository relative to it, and no other (`outside` in
 * crates/sessionly/src/upload.rs); one from before that sent the others too.
 */
export const OUTSIDE_REPO = "^([/\\\\~]|[A-Za-z]:)";

const outside = new RegExp(OUTSIDE_REPO);

/** Whether a path an upload names is outside the session's repository. */
export const outsideRepo = (path: unknown): boolean => typeof path === "string" && outside.test(path);

/** A file counts as rewritten when less than this share of the agent's lines survive (`REWRITTEN_BELOW` in rewrite.rs). */
const REWRITTEN_BELOW = 0.5;

const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/**
 * `upload` with only its repository's files: its files, the files of its
 * rewrite measurement, the files its tool calls name and its instruction
 * files. Its line hashes are kept as they were sent: they are not shown, and
 * an older collector sent a worktree's copy of a file by its own path, which
 * a pull request's file is matched by too (`samePath` in pulls.ts). Where one was taken out, the counts made of them
 * are counted again from those left, as the collector counts them, and the
 * checkpoints it brings, which are of all the files measured, are left out.
 * A home directory kept in git (an older collector sent it as a repository
 * at `~`) is no repository, and its files none of one.
 */
export function withinRepository(upload: Upload): Upload {
  const s = upload.session;
  if (!s) return upload;
  const home = s.repo?.root === "~";
  const inRepo = (path: unknown) => !home && !outsideRepo(path);
  const session = { ...s };
  if (home) session.repo = null;

  const files = s.files ?? [];
  const kept = files.filter((f) => inRepo(f.path));
  if (kept.length < files.length) {
    session.files = kept;
    session.counts = {
      ...s.counts,
      files_read: kept.filter((f) => n(f.reads) > 0).length,
      files_changed: kept.filter((f) => n(f.writes) > 0).length,
      lines_added: kept.reduce((sum, f) => sum + n(f.lines_added), 0),
      lines_removed: kept.reduce((sum, f) => sum + n(f.lines_removed), 0),
    };
  }
  if (s.tool_calls) {
    session.tool_calls = s.tool_calls.map((call) =>
      call.file_path != null && !inRepo(call.file_path) ? { ...call, file_path: null } : call,
    );
  }
  if (s.instruction_files) session.instruction_files = s.instruction_files.filter(inRepo);

  const out: Upload = { ...upload, session };
  const rewrite = upload.rewrite;
  const measured = rewrite?.files ?? [];
  const left = measured.filter((f) => inRepo(f.path));
  if (rewrite && left.length < measured.length) {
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
  return out;
}
