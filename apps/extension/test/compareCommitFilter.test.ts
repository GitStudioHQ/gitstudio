// Issue #166: the Compare panel's Commits tab filters by what a commit says
// (subject AND body: "is the fix for ABC-123 in this release?"), its sha and
// its author. Three pieces are pinned here:
//
//  - the matcher itself (commitFilter.ts), which the page and the host share;
//  - the commit log the list is read from, which must carry each body whole
//    whatever it contains: the \x1f/\x1e separators it relied on are legal in
//    a message, and one in a body shifted every field after it;
//  - the host's search over the WHOLE range. The page holds the newest 400
//    commits; a ticket fixed in commit 401 must still be found, or the filter
//    answers "no commit matches" about a commit nobody read.

import Module from "node:module";
import { join } from "node:path";
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { commitMatches, matchCommits } from "../src/compare/commitFilter";

type Resolve = (request: string, parent: unknown, ...rest: unknown[]) => string;
const M = Module as unknown as { _resolveFilename: Resolve };
const orig = M._resolveFilename;
M._resolveFilename = function (request: string, parent: unknown, ...rest: unknown[]) {
  return request === "vscode" ? join(__dirname, "vscodeStub.cjs") : orig.call(this, request, parent, ...rest);
};
// comparePanel.ts imports the shared tokens.css as text (esbuild's "text" loader).
const loaders = (Module as unknown as { _extensions: Record<string, (m: { exports: unknown }, f: string) => void> })._extensions;
loaders[".css"] = (m, f) => {
  m.exports = readFileSync(f, "utf8");
};
/* eslint-disable @typescript-eslint/no-require-imports -- loaded after the stand-in is in place */
const { collectCommits, logCommits, COMPARE_COMMIT_LIMIT } = require("../src/compare/refCompare") as typeof import("../src/compare/refCompare");
const { ComparePanel } = require("../src/compare/comparePanel") as typeof import("../src/compare/comparePanel");
const { GitContext } = require("@gitstudio/git-service/GitContext") as typeof import("@gitstudio/git-service/GitContext");
/* eslint-enable @typescript-eslint/no-require-imports */

// ── The matcher ─────────────────────────────────────────────────────────────

const C = {
  sha: "3f9c2ab71d0e4c55a8b6e2f1907d3c4b5a6e7f80",
  subject: "fix(login): keep the session when the token refreshes",
  body: "The refresh raced the logout.\n\nRefs: ABC-123\nReviewed-by: Sam",
  author: "Maya Chen",
  authorEmail: "maya.chen@example.com",
};

test("the body is searched: a ticket id in the trailer finds its commit, in any case", () => {
  assert.equal(commitMatches(C, "ABC-123"), true);
  assert.equal(commitMatches(C, "abc-123"), true);
  assert.equal(commitMatches(C, "  Abc-123 "), true, "the text is trimmed");
  assert.equal(commitMatches(C, "raced the logout"), true);
});

test("the subject, the author's name and the author's email are searched anywhere", () => {
  assert.equal(commitMatches(C, "KEEP THE SESSION"), true);
  assert.equal(commitMatches(C, "chen"), true);
  assert.equal(commitMatches(C, "example.com"), true);
});

test("the sha matches from its start, full or abbreviated, and nowhere else", () => {
  assert.equal(commitMatches(C, C.sha), true);
  assert.equal(commitMatches(C, "3f9c2ab"), true);
  assert.equal(commitMatches(C, "3F9C2AB71D"), true);
  assert.equal(commitMatches(C, "2ab71d0"), false, "the middle of a sha is not a sha anyone typed");
});

test("text no field holds matches nothing; no text matches everything", () => {
  assert.equal(commitMatches(C, "ABC-124"), false);
  assert.equal(commitMatches(C, ""), true);
  assert.equal(commitMatches(C, "   "), true);
  assert.equal(commitMatches({ sha: C.sha, subject: "x", author: "y" }, "ABC-123"), false, "a commit without a body");
});

test("matchCommits keeps the order, caps the rows and counts every match", () => {
  const list = Array.from({ length: 10 }, (_, i) => ({ ...C, sha: String(i).repeat(40), subject: `s${i}` }));
  const found = matchCommits(list, "abc-123", 3);
  assert.deepEqual(found.commits.map((c) => c.subject), ["s0", "s1", "s2"]);
  assert.equal(found.total, 10);
  assert.deepEqual(matchCommits(list, "s7", 400), { commits: [list[7]], total: 1 });
});

// ── The log, and the host's search, against a real repository ────────────────

const cfg = join(mkdtempSync(join(tmpdir(), "gs-cmp-commits-cfg-")), "config");
writeFileSync(cfg, "");
process.env.GIT_CONFIG_GLOBAL = cfg;
process.env.GIT_CONFIG_SYSTEM = cfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
const dir = realpathSync(mkdtempSync(join(tmpdir(), "gs-cmp-commits-")));
const ctx = new GitContext({ root: dir });
const entry = { root: dir, ctx } as never;
after(() => {
  ctx.dispose();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  rmSync(join(cfg, ".."), { recursive: true, force: true });
});

/** More commits than the panel lists, so the oldest are past its cap. */
const N = COMPARE_COMMIT_LIMIT + 50;
/** A body holding the old separators, the format's own spelling of NUL, and
 *  a line that reads like a record. */
const HOSTILE = "line\x1eafter\x1fmore %x00 here\n%H\x1f%P\x1e\nend";
const range = ["refs/heads/main..refs/heads/feature"];
const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();

before(() => {
  git("init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"]]) git("config", k, v);
  git("commit", "-q", "--allow-empty", "-m", "base");
  // One fast-import, not N `git commit`s: commit i (1 = oldest) on feature.
  let stream = "";
  for (let i = 1; i <= N; i++) {
    const message =
      i === 1 ? "change 1\n\nRefs: ABC-123\n" : i === N ? `change ${i}\n\n${HOSTILE}\n` : `change ${i}\n`;
    const who = i === N - 1 ? "Zoë Ångström <zoe@example.org>" : "T <t@example.com>";
    stream +=
      `commit refs/heads/feature\nmark :${i}\n` +
      `author ${who} ${1_700_000_000 + i} +0000\ncommitter ${who} ${1_700_000_000 + i} +0000\n` +
      `data ${Buffer.byteLength(message)}\n${message}\n` +
      (i === 1 ? "from refs/heads/main^0\n" : `from :${i - 1}\n`) +
      "\n";
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, input: stream });
});

test("every commit's fields are its own, whatever a body holds", async () => {
  const commits = await collectCommits(entry, range);
  assert.equal(commits.length, COMPARE_COMMIT_LIMIT, "the list is capped at the newest");
  assert.deepEqual(
    commits.map((c) => c.subject),
    Array.from({ length: COMPARE_COMMIT_LIMIT }, (_, k) => `change ${N - k}`),
    "no subject shifted onto another commit",
  );
  assert.equal(commits[0].body, `${HOSTILE}\n`, "the hostile body comes back byte for byte");
  assert.equal(commits[1].author, "Zoë Ångström");
  assert.equal(commits[1].authorEmail, "zoe@example.org");
  assert.equal(commits[0].sha, git("rev-parse", "refs/heads/feature"));
  assert.deepEqual(commits[0].parents, [git("rev-parse", "refs/heads/feature~1")]);
});

test("logCommits lists the whole range uncapped, and says when git could not", async () => {
  const all = await logCommits(entry, range, [], Infinity);
  assert.equal(all?.length, N);
  assert.equal(all?.at(-1)?.body, "Refs: ABC-123\n");
  assert.equal(await logCommits(entry, ["refs/heads/no-such-branch"], [], Infinity), undefined);
});

/** The panel's real message handler, answering a search the page posted. */
async function search(
  query: string,
  base = "refs/heads/main",
  self: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const posted: Record<string, unknown>[] = [];
  Object.assign(self, {
    // A swap or a pick sets base/head at once; the page on screen still shows
    // what was last rendered — `shown` — and the search must be about that.
    base: "refs/heads/feature",
    head: "refs/heads/main",
    shown: { repo: entry, range: `${base}..refs/heads/feature` },
    disposed: false,
    commitIndex: undefined,
    repos: { getActive: () => entry },
    panel: { webview: { postMessage: (m: Record<string, unknown>) => posted.push(m) } },
  });
  const onMessage = (ComparePanel.prototype as unknown as { onMessage: (m: unknown) => Promise<void> }).onMessage;
  await onMessage.call(self, { type: "searchCommits", query, seq: 7, token: "tok" });
  assert.equal(posted.length, 1, "the page gets one answer");
  return posted[0];
}

test("the host searches past the cap: a ticket in the oldest commit is found", async () => {
  const answer = await search("abc-123");
  assert.equal(answer.type, "commitSearch");
  assert.equal(answer.seq, 7, "the answer names the request it answers");
  assert.equal(answer.token, "tok");
  assert.equal(answer.failed, false);
  assert.equal(answer.total, 1);
  const [row] = answer.commits as { sha: string; subject: string; body: string }[];
  assert.equal(row.subject, "change 1");
  assert.equal(row.body, "Refs: ABC-123");
  assert.equal(row.sha, git("rev-parse", `refs/heads/feature~${N - 1}`));
});

test("the host's search matches a sha prefix and an author, and counts past its own cap", async () => {
  const oldest = git("rev-parse", `refs/heads/feature~${N - 1}`);
  const bySha = await search(oldest.slice(0, 9));
  assert.deepEqual((bySha.commits as { sha: string }[]).map((c) => c.sha), [oldest]);
  const byAuthor = await search("zoë");
  assert.deepEqual((byAuthor.commits as { subject: string }[]).map((c) => c.subject), [`change ${N - 1}`]);
  const every = await search("change");
  assert.equal(every.total, N, "every match is counted");
  assert.equal((every.commits as unknown[]).length, COMPARE_COMMIT_LIMIT, "the rows are capped like the list");
});

test("no match is an answer; a range git cannot read is a failure, not 'no match'", async () => {
  const none = await search("ZZZ-999");
  assert.equal(none.failed, false);
  assert.equal(none.total, 0);
  const self: Record<string, unknown> = {};
  const broken = await search("abc-123", "refs/heads/no-such-branch", self);
  assert.equal(broken.failed, true);
  assert.equal(self.commitIndex, undefined, "a failed read is not kept: the next keystroke asks git again");
});
