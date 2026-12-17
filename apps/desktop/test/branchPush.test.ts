import { resolve, sep } from "node:path";
import { canPushWithLease } from "../src/renderer/branchRequests";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync, symlinkSync } from "node:fs";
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

test("branch leases require divergence and protect a differently named upstream across fetches", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const ref = "refs/heads/topic";
    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    git("checkout", "-qb", "topic");
    assert.equal(await bridge.planLease(ref), null);
    git("push", "-qu", "origin", "topic:published");
    assert.equal(await bridge.planLease(ref), null);
    git("commit", "--allow-empty", "-qm", "local");
    assert.equal(await bridge.planLease(ref), null);
    const local = git("rev-parse", "HEAD").trim();
    git("checkout", "-qb", "other", "HEAD~");
    git("commit", "--allow-empty", "-qm", "remote");
    git("push", "-q", "origin", "HEAD:published");
    const lease = await bridge.planLease(ref);
    assert.ok(lease);
    git("commit", "--allow-empty", "-qm", "new remote");
    // Advance the bare repository without updating the local tracking ref.
    git("-C", remote, "fetch", "-q", work, "HEAD:refs/heads/published");
    assert.equal(git("rev-parse", lease.upstreamRef).trim(), lease.expected);
    const stale = await bridge.branchPush(ref, lease);
    assert.equal(stale.ok, false);
    assert.equal(stale.expected, true);
    assert.match(stale.message ?? "", /stale info/);
    git("fetch", "-q", "origin");
    assert.equal((await bridge.branchPush(ref, lease)).ok, false);
    const fresh = await bridge.planLease(ref);
    assert.equal(fresh?.behind, 2);
    assert.ok(fresh);
    git("config", "push.followTags", "true");
    git("tag", "-a", "private-tag", "-m", "local only", local);
    const result = await bridge.branchPush(ref, fresh);
    assert.equal(git("ls-remote", "origin", "refs/tags/private-tag"), "");
    assert.ok(result.ok, result.message);
    assert.equal(git("ls-remote", "origin", "refs/heads/published").split("\t")[0], local);
    assert.equal(git("branch", "--show-current").trim(), "other");
    assert.equal(await bridge.planLease(ref), null);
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

test("a lease pins every push URL, even when another repository has the same tip", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const ref = "refs/heads/topic";
    git("checkout", "-qb", "topic");
    git("commit", "--allow-empty", "-qm", "published");
    git("push", "-qu", "origin", "topic");
    git("commit", "--amend", "--allow-empty", "-qm", "local");
    const mirror = work + "-mirror.git";
    git("clone", "--bare", "-q", remote, mirror);
    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const lease = await bridge.planLease(ref);
    assert.ok(lease);
    assert.deepEqual(lease.pushUrls, [remote]);
    git("remote", "set-url", "--push", "origin", work + "-missing.git");
    const missing = await bridge.planLease(ref);
    assert.ok(missing);
    const failure = await bridge.branchPush(ref, missing);
    assert.equal(failure.ok, false);
    assert.equal(failure.changed, false);
    assert.ok(!failure.expected);

    git("remote", "set-url", "--push", "origin", remote);
    git("remote", "set-url", "--add", "--push", "origin", mirror);
    const refused = await bridge.branchPush(ref, lease);
    assert.equal(refused.ok, false);
    assert.equal(refused.expected, true);
    for (const url of [remote, mirror]) {
      assert.equal(git("ls-remote", url, ref).split("\t")[0], lease.expected);
    }
    const approved = await bridge.planLease(ref);
    assert.ok(approved);
    assert.deepEqual(approved.pushUrls, [remote, mirror]);
    assert.ok((await bridge.branchPush(ref, approved)).ok);
    for (const url of [remote, mirror]) {
      assert.equal(git("ls-remote", url, ref).split("\t")[0], lease.local);
    }

    git("commit", "--amend", "--allow-empty", "-qm", "rewrite again");
    git("remote", "set-url", "--push", "origin", work + "-missing.git", "mirror[.]git$");
    const partialLease = await bridge.planLease(ref);
    assert.ok(partialLease);
    const partial = await bridge.branchPush(ref, partialLease);
    assert.equal(partial.ok, false);
    assert.equal(partial.changed, true);
    assert.ok(!partial.expected);
    assert.equal(git("ls-remote", remote, ref).split("\t")[0], partialLease.local);
    assert.equal(git("ls-remote", mirror, ref).split("\t")[0], lease.local);
  } finally {
    cleanup();
  }
});

test("a relative push path cannot be redirected by a remote with the same name", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const ref = "refs/heads/topic";
    git("checkout", "-qb", "topic");
    git("commit", "--allow-empty", "-qm", "published");
    git("push", "-qu", "origin", "topic");
    git("clone", "--bare", "-q", remote, "backup.git");
    git("remote", "add", "backup.git", remote);
    git("remote", "set-url", "--push", "origin", "backup.git");
    git("commit", "--amend", "--allow-empty", "-qm", "local");

    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const lease = await bridge.planLease(ref);
    assert.ok(lease);
    const backup = resolve(lease.root, "backup.git");
    assert.deepEqual(lease.pushUrls, [backup]);
    const result = await bridge.branchPush(ref, lease);
    assert.ok(result.ok, result.message);
    assert.equal(git("ls-remote", backup, ref).split("\t")[0], lease.local);
    assert.equal(git("ls-remote", remote, ref).split("\t")[0], lease.expected);
  } finally {
    cleanup();
  }
});

test("a leased push applies chained insteadOf rules only once", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const ref = "refs/heads/topic";
    git("checkout", "-qb", "topic");
    git("commit", "--allow-empty", "-qm", "published");
    git("push", "-qu", "origin", "topic");
    const mirror = work + "-mirror.git";
    git("clone", "--bare", "-q", remote, mirror);
    git("commit", "--amend", "--allow-empty", "-qm", "local");
    git("config", "remote.origin.pushurl", "alias:");
    git("config", `url.${remote}.insteadOf`, "alias:");
    git("config", `url.${mirror}.insteadOf`, remote);

    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const lease = await bridge.planLease(ref);
    assert.ok(lease);
    assert.deepEqual(lease.pushUrls, [remote]);
    const result = await bridge.branchPush(ref, lease);
    assert.ok(result.ok, result.message);
    // Read the bare refs directly so the assertions bypass URL rewriting.
    assert.equal(git("-C", mirror, "rev-parse", ref).trim(), lease.expected);
    assert.equal(git("-C", remote, "rev-parse", ref).trim(), lease.local);
  } finally {
    cleanup();
  }
});

test("a leased relative push preserves .. after a directory symlink", { skip: process.platform === "win32" }, async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const ref = "refs/heads/topic";
    git("checkout", "-qb", "topic");
    git("commit", "--allow-empty", "-qm", "published");
    git("push", "-qu", "origin", "topic");
    // link points back to work, so link/.. reaches the parent of work.
    symlinkSync(".", resolve(work, "link"), "dir");
    const decoy = resolve(work, "remote.git");
    git("clone", "--bare", "-q", remote, decoy);
    const relative = "link/../remote.git";
    git("remote", "set-url", "--push", "origin", relative);
    git("commit", "--amend", "--allow-empty", "-qm", "local");

    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const lease = await bridge.planLease(ref);
    assert.ok(lease);
    assert.deepEqual(lease.pushUrls, [lease.root + sep + relative]);
    const result = await bridge.branchPush(ref, lease);
    assert.ok(result.ok, result.message);
    assert.equal(git("-C", decoy, "rev-parse", ref).trim(), lease.expected);
    assert.equal(git("-C", remote, "rev-parse", ref).trim(), lease.local);
  } finally {
    cleanup();
  }
});

test("leased pushes honor the reviewed remote's receivepack command", async () => {
  const { work, remote, git, cleanup } = repoWithRemote();
  try {
    const ref = "refs/heads/topic";
    git("checkout", "-qb", "topic");
    git("commit", "--allow-empty", "-qm", "published");
    git("push", "-qu", "origin", "topic");
    git("commit", "--amend", "--allow-empty", "-qm", "local");
    const repos = new RepoStore([]);
    await repos.open(work);
    const bridge = new GitBridge(repos);
    const original = await bridge.planLease(ref);
    assert.ok(original);
    git("config", "remote.origin.receivepack", "gitstudio-missing-receive-pack");
    const changed = await bridge.branchPush(ref, original);
    assert.equal(changed.ok, false);
    assert.equal(changed.expected, true);

    const reviewed = await bridge.planLease(ref);
    assert.ok(reviewed);
    const failed = await bridge.branchPush(ref, reviewed);
    assert.equal(failed.ok, false);
    assert.match(failed.message ?? "", /gitstudio-missing-receive-pack/);
    assert.equal(git("-C", remote, "rev-parse", ref).trim(), original.expected);
  } finally {
    cleanup();
  }
});
