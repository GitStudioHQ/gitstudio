import { canPushWithLease } from "../src/renderer/branchRequests";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync, readFileSync } from "node:fs";
import { removeTempRepo } from "./tmpRepo";
import { tmpdir } from "node:os";
import { RepoStore } from "../src/main/repoStore";
import { GitBridge } from "../src/main/gitBridge";

/**
 * Push, from the Branches view, on a branch whose upstream is named differently.
 *
 * `git branch -m` KEEPS the tracking config: the renamed branch still tracks
 * the old remote name. The bridge pushed `git push <remote> <localName>`, using
 * only the remote half of the upstream and throwing the remote-side name away —
 * so Push created a SECOND remote branch under the new name and left the tracked
 * one untouched. Confirmed against real git before the fix:
 *
 *     * [new branch]      feature-local-rename -> feature-local-rename
 *
 * The commits were pushed somewhere nobody was looking, and the ahead count
 * never cleared, because the branch still tracked a ref that had not moved.
 */
function repoWithRemote(): {
  work: string;
  remote: string;
  git: (...a: string[]) => string;
  cleanup: () => void;
} {
  const root = mkdtempSync(`${tmpdir()}/gs-push-`);
  const remote = `${root}/remote.git`;
  const work = `${root}/work`;
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", work]);
  const git = (...a: string[]): string => execFileSync("git", a, { cwd: work }).toString();
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "gc.auto", "0"); // no background gc racing the cleanup
  git("config", "core.autocrlf", "false"); // and no line-ending rewriting
  writeFileSync(`${work}/a.txt`, "a\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("remote", "add", "origin", remote);
  return { work, remote, git, cleanup: () => removeTempRepo(root) };
}

const heads = (remote: string): string[] =>
  execFileSync("git", ["ls-remote", "--heads", remote])
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t")[1]);

test("pushing a renamed branch updates the branch it tracks, not a new one", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    git("checkout", "-qb", "feature");
    writeFileSync(`${work}/b.txt`, "b\n");
    git("add", ".");
    git("commit", "-qm", "b");
    git("push", "-q", "-u", "origin", "feature");

    // The rename keeps `branch.feature-local-rename.merge = refs/heads/feature`.
    git("branch", "-m", "feature", "feature-local-rename");
    writeFileSync(`${work}/c.txt`, "c\n");
    git("add", ".");
    git("commit", "-qm", "c");

    // Push it from somewhere else, exactly as the Branches view does — this is
    // a branch you are not standing on.
    git("checkout", "-q", "master");

    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const r = await bridge.branchPush("refs/heads/feature-local-rename");
    assert.equal(r.ok, true, `push succeeds (${r.message ?? ""})`);

    assert.deepEqual(
      heads(remote),
      ["refs/heads/feature"],
      "no second remote branch is invented under the local name",
    );
    const pushed = execFileSync("git", ["log", "-1", "--format=%s", "refs/heads/feature"], {
      cwd: remote,
    })
      .toString()
      .trim();
    assert.equal(pushed, "c", "the tracked branch actually received the new commit");
  } finally {
    cleanup();
  }
});

/** The ordinary case must keep working: same name both sides, nothing clever. */
test("pushing an ordinary tracked branch still pushes it", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    git("checkout", "-qb", "topic");
    writeFileSync(`${work}/t.txt`, "t\n");
    git("add", ".");
    git("commit", "-qm", "t1");
    git("push", "-q", "-u", "origin", "topic");
    writeFileSync(`${work}/t2.txt`, "t\n");
    git("add", ".");
    git("commit", "-qm", "t2");
    git("checkout", "-q", "master");

    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const r = await bridge.branchPush("refs/heads/topic");
    assert.equal(r.ok, true, `push succeeds (${r.message ?? ""})`);
    assert.equal(
      execFileSync("git", ["log", "-1", "--format=%s", "refs/heads/topic"], { cwd: remote })
        .toString()
        .trim(),
      "t2",
    );
  } finally {
    cleanup();
  }
});

/**
 * A branch whose name is also a tag's.
 *
 * `git push <remote> <name>` resolves the bare name against refs/heads AND
 * refs/tags, so git refuses: "error: src refspec release matches more than
 * one". Confirmed against real git. The HEAD push path had always qualified its
 * refspec for exactly this reason; the Branches view's path did not.
 */
test("pushing a branch whose name is also a tag still works", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    git("checkout", "-qb", "release");
    writeFileSync(`${work}/r.txt`, "r\n");
    git("add", ".");
    git("commit", "-qm", "r1");
    git("push", "-q", "-u", "origin", "release");
    git("tag", "release"); // a TAG sharing the branch's name — legal in git
    writeFileSync(`${work}/r2.txt`, "r\n");
    git("add", ".");
    git("commit", "-qm", "r2");
    git("checkout", "-q", "master");

    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const r = await bridge.branchPush("refs/heads/release");
    assert.equal(r.ok, true, `push succeeds despite the tag (${r.message ?? ""})`);
    assert.equal(
      execFileSync("git", ["log", "-1", "--format=%s", "refs/heads/release"], { cwd: remote })
        .toString()
        .trim(),
      "r2",
      "and it pushed the BRANCH, not the tag",
    );
  } finally {
    cleanup();
  }
});

/**
 * Publishing a branch that shares a tag's name.
 *
 * The publish path has no upstream to resolve, so it fell through to a BARE
 * name — matched against refs/heads and refs/tags alike, which git refuses:
 * "error: src refspec v2 matches more than one". Verified against real git.
 */
test("publishing a branch whose name is also a tag works", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    git("checkout", "-qb", "v2");
    writeFileSync(`${work}/v.txt`, "v\n");
    git("add", ".");
    git("commit", "-qm", "v");
    git("tag", "v2"); // the collision
    git("checkout", "-q", "master");

    const repos = new RepoStore([]);
    await repos.open(work);
    const r = await new GitBridge(repos).branchPush("refs/heads/v2");
    assert.equal(r.ok, true, `publish succeeds despite the tag (${r.message ?? ""})`);
    assert.ok(heads(remote).includes("refs/heads/v2"), "the BRANCH reached the remote");
    assert.equal(
      git("config", "--get", "branch.v2.merge").trim(),
      "refs/heads/v2",
      "and tracking is still set up",
    );
  } finally {
    cleanup();
  }
});

/** An unpublished branch still publishes and starts tracking. */
test("pushing an unpublished branch publishes it and sets upstream", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    git("checkout", "-qb", "brand-new");
    writeFileSync(`${work}/n.txt`, "n\n");
    git("add", ".");
    git("commit", "-qm", "n");
    git("checkout", "-q", "master");

    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const r = await bridge.branchPush("refs/heads/brand-new");
    assert.equal(r.ok, true, `publish succeeds (${r.message ?? ""})`);
    assert.ok(heads(remote).includes("refs/heads/brand-new"), "it reached the remote");
    assert.equal(
      git("config", "--get", "branch.brand-new.merge").trim(),
      "refs/heads/brand-new",
      "and it now tracks what it published to",
    );
  } finally {
    cleanup();
  }
});

test("a leased rewrite uses the configured remote and renamed upstream off HEAD", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const ref = "refs/heads/topic";
    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    git("checkout", "-qb", "topic");
    assert.equal(await bridge.planLease(ref), null);
    execFileSync("git", ["commit", "--allow-empty", "-qm", "published"], {
      cwd: work, env: { ...process.env, GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" },
    });
    git("push", "-qu", "origin", "topic:published");
    assert.equal(await bridge.planLease(ref), null);
    git("commit", "--amend", "--allow-empty", "-qm", "local");
    const local = git("rev-parse", "HEAD").trim();
    git("checkout", "-qb", "other", "origin/published");
    const lease = await bridge.planLease(ref);
    assert.ok(lease);
    const mirror = work + "-mirror.git";
    git("clone", "--bare", "-q", remote, mirror);
    git("remote", "set-url", "--push", "origin", mirror);
    const redirected = await bridge.branchPush(ref, lease);
    assert.equal(redirected.ok, false);
    assert.equal(redirected.expected, true);
    assert.equal(git("-C", mirror, "rev-parse", "refs/heads/published").trim(), lease.expected);
    git("remote", "set-url", "--push", "origin", remote);

    git("config", "core.hooksPath", ".git/hooks");
    writeFileSync(`${work}/.git/hooks/pre-push`, '#!/bin/sh\necho "$1" > hook-remote\n', { mode: 0o755 });
    git("config", "push.followTags", "true");
    git("tag", "-a", "private-tag", "-m", "local only", local);
    const result = await bridge.branchPush(ref, lease);
    assert.equal(readFileSync(`${work}/hook-remote`, "utf8").trim(), "origin");
    assert.equal(git("ls-remote", "origin", "refs/tags/private-tag"), "");
    assert.ok(result.ok, result.message);
    assert.equal(git("ls-remote", "origin", "refs/heads/published").split("\t")[0], local);
    assert.equal(git("branch", "--show-current").trim(), "other");
    assert.equal(await bridge.planLease(ref), null);
  } finally {
    cleanup();
  }
});

test("a stale lease asks for a fetch and a fetch invalidates the reviewed plan", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const ref = "refs/heads/topic";
    git("checkout", "-qb", "topic");
    execFileSync("git", ["commit", "--allow-empty", "-qm", "published"], {
      cwd: work, env: { ...process.env, GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" },
    });
    git("push", "-qu", "origin", "topic:published");
    git("commit", "--amend", "--allow-empty", "-qm", "local");
    git("checkout", "-qb", "other", "origin/published");
    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const lease = await bridge.planLease(ref);
    assert.ok(lease);
    git("commit", "--allow-empty", "-qm", "new remote");
    // Advance the bare repository without updating the local tracking ref.
    git("-C", remote, "fetch", "-q", work, "HEAD:refs/heads/published");
    assert.equal(git("rev-parse", lease.upstreamRef).trim(), lease.expected);
    const stale = await bridge.branchPush(ref, lease);
    assert.equal(stale.ok, false);
    assert.equal(stale.expected, true);
    assert.match(stale.message ?? "", /The remote branch changed. Fetch and review it again/);
    git("fetch", "-q", "origin");
    assert.equal((await bridge.branchPush(ref, lease)).ok, false);
    const fresh = await bridge.planLease(ref);
    assert.equal(fresh?.behind, 2);
    assert.ok(fresh);
    assert.equal((await bridge.branchPush(ref, fresh)).ok, false);
  } finally {
    cleanup();
  }
});

test("the lease action only appears for local branches diverged from a remote", () => {
  const branch = {
    name: "topic", fullName: "refs/heads/topic", current: false,
    upstream: "origin/topic", upstreamRef: "refs/remotes/origin/topic",
    ahead: 1, behind: 1, aheadDefault: 2, behindDefault: 2, subject: "", date: 0,
  };
  assert.ok(canPushWithLease(branch));
  assert.ok(canPushWithLease({ ...branch, current: true }));
  for (const change of [
    { ahead: 0 }, { behind: 0 }, { ahead: 0, behind: 0 }, { gone: true },
    { upstream: undefined }, { upstreamRef: "refs/heads/main" },
    { fullName: "refs/remotes/origin/topic" },
  ]) assert.equal(canPushWithLease({ ...branch, ...change }), false);
});

test("a reviewed lease cannot be used in another repository with identical refs", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const ref = "refs/heads/topic";
    git("checkout", "-qb", "topic");
    git("push", "-qu", "origin", "topic");
    git("commit", "--allow-empty", "-qm", "remote");
    git("push", "-q", "origin", "topic");
    git("checkout", "-qb", "local", "HEAD~");
    git("commit", "--allow-empty", "-qm", "local");
    git("branch", "-f", "topic", "HEAD");
    const lease = await bridge.planLease(ref);
    assert.ok(lease);
    const other = work + "-other";
    git("clone", "-q", "-b", "topic", remote, other);
    git("-C", other, "fetch", "-q", work, "topic");
    git("-C", other, "reset", "--soft", "FETCH_HEAD");
    await repos.open(other);
    const otherLease = await bridge.planLease(ref);
    assert.ok(otherLease);
    assert.notEqual(otherLease.root, lease.root);
    assert.deepEqual(otherLease, { ...lease, root: otherLease.root });
    assert.equal((await bridge.branchPush(ref, lease)).ok, false);
    assert.equal(git("ls-remote", "origin", ref).split("\t")[0], lease.expected);
  } finally {
    cleanup();
  }
});

for (const sameAuthor of [false, true]) {
  test(`a fetched ${sameAuthor ? "unseen rewrite" : "teammate commit"} cannot be force pushed away`, async () => {
    const { work, remote, git, cleanup } = repoWithRemote();
    try {
      const ref = "refs/heads/main";
      git("branch", "-M", "main");
      git("push", "-qu", "origin", "main");
      const other = work + "-other";
      git("clone", "-q", "-b", "main", remote, other);
      const date = "2001-01-01T00:00:00Z";
      execFileSync("git", ["-c", "user.name=t", "-c", sameAuthor ? "user.email=t@t" : "user.email=peer@t",
        "commit", "--allow-empty", "-qm", "remote", "--date", date], {
        cwd: other, env: { ...process.env, GIT_COMMITTER_DATE: date },
      });
      git("-C", other, "push", "-q", "origin", "main");
      git("commit", "--allow-empty", "-qm", "local", "--date", date);
      git("fetch", "-q", "origin");
      const repos = new RepoStore([]);
      await repos.open(work);
      const bridge = new GitBridge(repos);
      const lease = await bridge.planLease(ref);
      assert.ok(lease);
      assert.equal(lease.behind, 1);
      const result = await bridge.branchPush(ref, lease);
      assert.equal(result.ok, false);
      assert.equal(result.expected, true);
      assert.match(result.message ?? "", sameAuthor ? /never had/ : /not yours to replace/);
      assert.match(result.message ?? "", /Pull them in/);
      assert.equal(git("-C", remote, "rev-parse", ref).trim(), lease.expected);
    } finally {
      cleanup();
    }
  });
}
