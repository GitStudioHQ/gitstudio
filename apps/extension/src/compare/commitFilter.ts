// What the Compare panel's Commits filter matches (issue #166): someone asking
// "is the fix for ABC-123 in this release?" types the ticket id, a sha they
// were sent, or a colleague's name.
//
// ONE function serves both ends. The webview filters the commits it was sent
// as the reader types; the host runs the same function over the WHOLE range
// when the list it sent is capped, so a commit past the cap is still found.
// The webview gets it as text (COMMIT_MATCHES_JS below), so it must stay
// self-contained: no imports, no module-level names, no inner
// functions (a build with esbuild's keepNames wraps those in __name()).

/** The fields of a commit the filter reads. */
export interface FilterableCommit {
  sha: string;
  subject: string;
  body?: string;
  author: string;
  authorEmail?: string;
}

/**
 * Whether `commit` matches what was typed: case-insensitive, the text as one
 * piece. The sha matches from its start (a full or abbreviated sha); the
 * subject, the body (a ticket id in the trailer), the author's name and email
 * match anywhere. Empty text matches every commit.
 */
export function commitMatches(commit: FilterableCommit, query: string): boolean {
  const q = String(query == null ? "" : query).trim().toLowerCase();
  if (!q) return true;
  if (String(commit.sha || "").toLowerCase().indexOf(q) === 0) return true;
  const fields = [commit.subject, commit.body, commit.author, commit.authorEmail];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (typeof f === "string" && f.toLowerCase().indexOf(q) !== -1) return true;
  }
  return false;
}

/** The first `limit` of `commits` that match `query`, in order, and how many match in all. */
export function matchCommits<T extends FilterableCommit>(
  commits: readonly T[],
  query: string,
  limit: number,
): { commits: T[]; total: number } {
  const hits = commits.filter((c) => commitMatches(c, query));
  return { commits: hits.slice(0, Math.max(0, limit)), total: hits.length };
}

/**
 * commitMatches as an inline script that puts it on the page as
 * `window.gsCommitMatches`. Its own `<script>`: the Compare page's program is a
 * plain String.raw template, which the l10n extractor reads only while nothing
 * is interpolated into it. Its text is the compiled function's: a build with
 * esbuild's keepNames (tsx, which runs the tests) may wrap names in
 * __name(fn, "name"), which the wrapper supplies.
 */
export const COMMIT_MATCHES_JS = `window.gsCommitMatches = (function () { var __name = function (f) { return f; }; return (${commitMatches.toString()}); })();`;
