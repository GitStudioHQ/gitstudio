import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitContext } from "../src/GitContext";
import {
  isMergeIntoRefusal,
  mergeIntoQuestion,
  planMergeInto,
  runMergeIntoFastForward,
  undoMergeIntoFastForward,
  type MergeIntoPlan,
} from "../src/mergeInto";
import { removeTempRepo } from "./tmpRepo";

// "Merge 'x' into…" (issue #173), against real git: one plan per kind —
// current, up-to-date, elsewhere, fast-forward, needs-checkout — each read
// from the repository as it is, then what the fast-forward does (the target
// alone moves; HEAD, the index and the working tree do not), and its traps:
// the target moving while the question is open, the target checked out in
// between, a tag as the source (peeled to its commit), a remote branch as the
// source, a tag sharing the target's name.

const scratch = mkdtempSync(join(tmpdir(), "gs-merge-into-"));
after(() => removeTempRepo(scratch));
let seq = 0;

const at =
  (cwd: string) =>
  (...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

interface Fixture {
  dir: string;
  git: (...a: string[]) => string;
  ctx: GitContext;
}

const opened: GitContext[] = [];
after(() => {
  for (const c of opened) c.dispose();
});

/**
 * A clone of a bare origin with main (f.txt = "base"); feature branches off
 * main and gets two commits; main stays where it was. HEAD is on main.
 */
function fixture(): Fixture {
  const base = join(scratch, `cell-${++seq}`);
  const remote = join(base, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const dir = join(base, "work");
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  const git = at(dir);
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"], ["gc.auto", "0"]]) {
    git("config", k, v);
  }
  writeFileSync(join(dir, "f.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "g.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "feature one");
  writeFileSync(join(dir, "g.txt"), "two\n");
  git("commit", "-qam", "feature two");
  git("checkout", "-q", "main");
  const ctx = new GitContext({ root: dir });
  opened.push(ctx);
  return { dir, git, ctx };
}

async function plan(f: Fixture, source: string, target: string): Promise<MergeIntoPlan> {
  const p = await planMergeInto(f.ctx.process, source, target);
  if (isMergeIntoRefusal(p)) assert.fail(`refused: ${p.refused}`);
  return p;
}

/** A commit on top of `branch` without checking it out. */
function commitOnto(f: Fixture, branch: string, message: string): string {
  const tip = f.git("rev-parse", `refs/heads/${branch}`);
  const sha = f.git("commit-tree", `${tip}^{tree}`, "-p", tip, "-m", message);
  f.git("update-ref", `refs/heads/${branch}`, sha);
  return sha;
}

test("current: the target is the checked-out branch — the ordinary merge door's", async () => {
  const f = fixture();
  const p = await plan(f, "refs/heads/feature", "refs/heads/main");
  assert.equal(p.kind, "current");
  assert.equal(p.head, "refs/heads/main");
  assert.equal(p.incoming, 2);
  assert.equal(mergeIntoQuestion(p), undefined, "that door asks its own question");
});

test("up-to-date: the target already has every commit of the source — said, and nothing runs", async () => {
  const f = fixture();
  const p = await plan(f, "refs/heads/main", "refs/heads/feature");
  assert.equal(p.kind, "up-to-date");
  assert.deepEqual([p.incoming, p.own], [0, 2]);
  const q = mergeIntoQuestion(p);
  assert.deepEqual(q, { kind: "nothing", message: "'feature' already has every commit on 'main'. Nothing to merge." });
  // The same branch into itself is nothing to merge either.
  const self = await plan(f, "refs/heads/feature", "refs/heads/feature");
  assert.equal(self.kind, "up-to-date");
});

test("fast-forward: the target moves alone — HEAD, the index and the working tree stay where they were", async () => {
  const f = fixture();
  f.git("checkout", "-q", "-b", "env/staging", "main");
  f.git("checkout", "-q", "feature");
  writeFileSync(join(f.dir, "g.txt"), "my uncommitted edit\n");
  const before = f.git("rev-parse", "refs/heads/env/staging");
  const p = await plan(f, "refs/heads/feature", "refs/heads/env/staging");
  assert.equal(p.kind, "fast-forward");
  assert.deepEqual([p.incoming, p.own], [2, 0]);
  assert.equal(p.targetSha, before);
  assert.equal(p.head, "refs/heads/feature");

  const q = mergeIntoQuestion(p);
  assert.ok(q && q.kind === "confirm");
  assert.equal(q.title, "Fast-forward 'env/staging' to 'feature'?");
  assert.match(q.message, /'env\/staging' has no commits of its own, so it moves forward 2 commits to 'feature'/);
  assert.match(q.message, /working tree is not touched/);
  assert.equal(q.confirmLabel, "Fast-forward");

  const r = await runMergeIntoFastForward(f.ctx.process, p);
  assert.deepEqual(r, { ok: true, stderr: "" });
  assert.equal(f.git("rev-parse", "refs/heads/env/staging"), f.git("rev-parse", "refs/heads/feature"));
  assert.equal(f.git("symbolic-ref", "HEAD"), "refs/heads/feature", "nothing was checked out");
  assert.equal(readFileSync(join(f.dir, "g.txt"), "utf8"), "my uncommitted edit\n", "the working tree is untouched");
  assert.match(f.git("reflog", "-1", "--format=%gs", "refs/heads/env/staging"), /^merge feature: Fast-forward/);
});

test("fast-forward from a remote branch and from a tag (peeled to its commit)", async () => {
  const f = fixture();
  f.git("push", "-q", "origin", "feature:main");
  f.git("fetch", "-q", "origin");
  f.git("branch", "-q", "release", "main");
  const remote = await plan(f, "refs/remotes/origin/main", "refs/heads/release");
  assert.equal(remote.kind, "fast-forward");
  assert.equal(remote.sourceName, "origin/main");

  f.git("tag", "-a", "v1", "-m", "version one", "feature~1");
  const tag = await plan(f, "refs/tags/v1", "refs/heads/release");
  assert.equal(tag.kind, "fast-forward");
  assert.equal(tag.sourceName, "v1");
  assert.equal(tag.sourceSha, f.git("rev-parse", "feature~1"), "the commit, not the tag object");
  assert.equal(tag.incoming, 1);
  const r = await runMergeIntoFastForward(f.ctx.process, tag);
  assert.ok(r.ok, r.stderr);
  assert.equal(f.git("rev-parse", "refs/heads/release"), f.git("rev-parse", "feature~1"));
  assert.equal(f.git("cat-file", "-t", "refs/heads/release"), "commit");
});

test("a tag of the target's name is not the target: refs/heads/ is", async () => {
  const f = fixture();
  f.git("branch", "-q", "release", "main");
  f.git("tag", "release", "feature");
  const p = await plan(f, "refs/heads/feature", "refs/heads/release");
  assert.equal(p.kind, "fast-forward", "the tag 'release' (at feature) would read as up to date");
  assert.equal(p.targetName, "release");
  assert.ok((await runMergeIntoFastForward(f.ctx.process, p)).ok);
  assert.equal(f.git("rev-parse", "refs/heads/release"), f.git("rev-parse", "refs/heads/feature"));
});

test("needs-checkout: both sides moved on — a merge commit, which git makes only where it is checked out", async () => {
  const f = fixture();
  f.git("checkout", "-q", "-b", "hotfix", "main");
  writeFileSync(join(f.dir, "h.txt"), "fix\n");
  f.git("add", ".");
  f.git("commit", "-qm", "the fix");
  f.git("checkout", "-q", "feature");
  const p = await plan(f, "refs/heads/hotfix", "refs/heads/main");
  assert.equal(p.kind, "fast-forward", "main has nothing of its own yet");
  commitOnto(f, "main", "main's own");
  const q2 = await plan(f, "refs/heads/hotfix", "refs/heads/main");
  assert.equal(q2.kind, "needs-checkout");
  assert.deepEqual([q2.incoming, q2.own], [1, 1]);
  const q = mergeIntoQuestion(q2);
  assert.ok(q && q.kind === "confirm");
  assert.equal(q.title, "Check out 'main' and merge 'hotfix' into it?");
  assert.match(q.message, /'main' is checked out first, then 1 commit from 'hotfix' join it/);
  assert.match(q.message, /Afterwards you can switch back to 'feature'\.$/);
  assert.equal(q.confirmLabel, "Check Out and Merge");

  // On a detached HEAD there is no branch to go back to, and nothing says so.
  f.git("checkout", "-q", "--detach");
  const detached = await plan(f, "refs/heads/hotfix", "refs/heads/main");
  assert.equal(detached.head, "");
  const dq = mergeIntoQuestion(detached);
  assert.ok(dq && dq.kind === "confirm");
  assert.doesNotMatch(dq.message, /switch back/);
});

test("elsewhere: a target checked out in another worktree is refused, with where", async () => {
  const f = fixture();
  f.git("branch", "-q", "env/prod", "main");
  const wt = join(scratch, `wt-${++seq}`);
  f.git("worktree", "add", "-q", wt, "env/prod");
  const p = await plan(f, "refs/heads/feature", "refs/heads/env/prod");
  assert.equal(p.kind, "elsewhere");
  assert.ok(p.where, "where it is");
  assert.equal(execFileSync("git", ["-C", p.where!, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(), execFileSync("git", ["-C", wt, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim());
  assert.equal(mergeIntoQuestion(p), undefined, "the door says it, with the way to that worktree");
  // …but a source that is already in it is still just up to date.
  const upToDate = await plan(f, "refs/heads/main", "refs/heads/env/prod");
  assert.equal(upToDate.kind, "up-to-date");
});

test("a target being rebased — in another worktree, where %(worktreepath) misses it — is refused", async () => {
  const f = fixture();
  f.git("branch", "-q", "env/prod", "main");
  const wt = join(scratch, `wt-${++seq}`);
  f.git("worktree", "add", "-q", wt, "env/prod");
  const w = (...args: string[]): string => execFileSync("git", ["-C", wt, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  writeFileSync(join(wt, "p.txt"), "prod's own\n");
  w("add", ".");
  w("commit", "-qm", "prod's own");
  try {
    w("rebase", "-q", "--exec", "false", "feature");
  } catch {
    /* stopped at the failing exec, as meant */
  }
  assert.equal(w("rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "detached, mid-rebase");
  const p = await planMergeInto(f.ctx.process, "refs/heads/feature", "refs/heads/env/prod");
  assert.ok(isMergeIntoRefusal(p));
  assert.match(p.refused, /^'env\/prod' is being rebased in the worktree at .+\. Finish or abort that rebase, then merge into it\.$/);
});

test("undo refuses to move a branch back while another worktree is rebasing it", async () => {
  const f = fixture();
  f.git("branch", "-q", "env/prod", "main");
  const p = await plan(f, "refs/heads/feature", "refs/heads/env/prod");
  assert.equal(p.kind, "fast-forward");
  const r = await runMergeIntoFastForward(f.ctx.process, p);
  assert.equal(r.ok, true, r.stderr);
  const after = f.git("rev-parse", "refs/heads/env/prod").trim();
  // Another worktree starts a rebase of the moved branch and stops (HEAD detached there).
  const wt = join(scratch, `wt-${++seq}`);
  f.git("worktree", "add", "-q", wt, "env/prod");
  const w = (...args: string[]): string => execFileSync("git", ["-C", wt, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  writeFileSync(join(wt, "p.txt"), "prod's own\n");
  w("add", ".");
  w("commit", "-qm", "prod's own");
  const tip = w("rev-parse", "HEAD");
  try {
    w("rebase", "-q", "--exec", "false", "main");
  } catch {
    /* stopped at the failing exec, as meant */
  }
  assert.equal(w("rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "detached, mid-rebase");
  const u = await undoMergeIntoFastForward(f.ctx.process, "refs/heads/env/prod", p.targetSha, tip);
  assert.equal(u.ok, false);
  assert.match(u.refused ?? "", /^'env\/prod' is being rebased in the worktree at .+, so it was not moved back\. Nothing was changed\.$/);
  assert.equal(f.git("rev-parse", "refs/heads/env/prod").trim(), tip, "the branch stays where the rebase expects it");
  assert.notEqual(tip, after);
});

test("the compare-and-swap: a target that moved while the question was open is left alone", async () => {
  const f = fixture();
  f.git("branch", "-q", "env/staging", "main");
  const p = await plan(f, "refs/heads/feature", "refs/heads/env/staging");
  assert.equal(p.kind, "fast-forward");
  const moved = commitOnto(f, "env/staging", "someone else's commit");
  const r = await runMergeIntoFastForward(f.ctx.process, p);
  assert.equal(r.ok, false);
  assert.equal(
    r.refused,
    `'env/staging' moved while you were being asked (it is at ${moved.slice(0, 7)} now, not ${p.targetSha.slice(0, 7)}). Nothing was merged — try again.`,
  );
  assert.equal(f.git("rev-parse", "refs/heads/env/staging"), moved, "untouched");

  // Deleted in between.
  const again = await plan(f, "refs/heads/feature", "refs/heads/main");
  f.git("checkout", "-q", "feature");
  f.git("branch", "-q", "-D", "main");
  const gone = await runMergeIntoFastForward(f.ctx.process, again);
  assert.equal(gone.refused, "'main' is not in this repository any more. Nothing was merged.");
});

test("a target checked out — here or in another worktree — between the question and the answer is not moved", async () => {
  const f = fixture();
  f.git("branch", "-q", "env/staging", "main");
  const p = await plan(f, "refs/heads/feature", "refs/heads/env/staging");
  f.git("checkout", "-q", "env/staging");
  const here = await runMergeIntoFastForward(f.ctx.process, p);
  assert.equal(here.ok, false);
  assert.match(here.refused ?? "", /Which branch is checked out changed while you were being asked\. Nothing was merged/);
  assert.equal(f.git("rev-parse", "refs/heads/env/staging"), p.targetSha);

  f.git("checkout", "-q", "main");
  const wt = join(scratch, `wt-${++seq}`);
  f.git("worktree", "add", "-q", wt, "env/staging");
  const there = await runMergeIntoFastForward(f.ctx.process, p);
  assert.equal(there.ok, false);
  assert.ok(there.refused);
  assert.equal(f.git("rev-parse", "refs/heads/env/staging"), p.targetSha);
});

test("refused in words: a target that is no local branch, a source or target that is gone", async () => {
  const f = fixture();
  const notLocal = await planMergeInto(f.ctx.process, "refs/heads/feature", "refs/remotes/origin/main");
  assert.deepEqual(notLocal, { refused: "refs/remotes/origin/main is not a local branch." });
  const notRef = await planMergeInto(f.ctx.process, "feature", "refs/heads/main");
  assert.deepEqual(notRef, { refused: "feature is not a branch or a tag." });
  const noSource = await planMergeInto(f.ctx.process, "refs/heads/nope", "refs/heads/main");
  assert.deepEqual(noSource, { refused: "'nope' is not in this repository any more — refresh and try again." });
  const noTarget = await planMergeInto(f.ctx.process, "refs/heads/feature", "refs/heads/nope");
  assert.deepEqual(noTarget, { refused: "'nope' is not in this repository any more — refresh and try again." });
});
