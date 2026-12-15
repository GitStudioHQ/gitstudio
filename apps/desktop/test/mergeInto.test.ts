import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitContext } from "@gitstudio/git-service/index";
import { GitBridge } from "../src/main/gitBridge";
import { mergeInto, mergeIntoItemLabel, mergeIntoTargets, type MergeIntoDeps } from "../src/renderer/mergeIntoFlow";
import { refCheckoutRequest } from "../src/renderer/refMenuItems";
import type { RefInfo } from "../src/shared/ipc";
import type { RepoStore } from "../src/main/repoStore";
import { removeTempRepo } from "./tmpRepo";

// "Merge <ref> into…" (#173) on the desktop: branch:mergeIntoPlan,
// branch:mergeInto and branch:mergeIntoUndo against real git, and the
// renderer's flow (mergeIntoFlow.ts) driven through them — the picker, the
// question for each kind, the doors it runs, and what it comes to. The
// planner's every kind is pinned in packages/git-service/test/
// mergeInto.test.ts; this is the desktop's wiring of it.

let repo: string;
let ctx: GitContext;
let bridge: GitBridge;
const scratch: string[] = [];

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
const git = (...args: string[]): string => g(repo, ...args);

beforeEach(() => {
  // main ── base; env/staging at base; feature ── f1 ── f2 off base,
  // checked out.
  repo = mkdtempSync(join(tmpdir(), "gitstudio-merge-into-"));
  scratch.push(repo);
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", repo]);
  for (const [k, v] of [["user.email", "dev@example.com"], ["user.name", "Dev"], ["gc.auto", "0"], ["commit.gpgsign", "false"]]) {
    git("config", k, v);
  }
  writeFileSync(join(repo, "f.txt"), "base\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("branch", "-q", "env/staging");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "g.txt"), "one\n");
  git("add", ".");
  git("commit", "-q", "-m", "feature one");
  writeFileSync(join(repo, "g.txt"), "two\n");
  git("commit", "-q", "-am", "feature two");
  ctx = new GitContext({ root: repo });
  bridge = new GitBridge({ getContext: () => ctx } as unknown as RepoStore);
});

afterEach(() => {
  ctx?.dispose();
  while (scratch.length) removeTempRepo(scratch.pop());
});

/** main moves on by a commit of its own, without being checked out. */
function mainMovesOn(file = "h.txt", text = "main's own\n"): void {
  git("checkout", "-q", "main");
  writeFileSync(join(repo, file), text);
  git("add", ".");
  git("commit", "-q", "-m", "main's own");
  git("checkout", "-q", "feature");
}

const refs = (): Promise<RefInfo[]> => bridge.refsList();

interface Seen {
  asked: string[];
  chose: string[][];
  checkedOut: string[];
  merged: string[];
}

/** The flow's doors, wired to the real bridge; `target` is what the picker answers. */
async function deps(target: string | undefined, answer = true): Promise<{ d: MergeIntoDeps; seen: Seen }> {
  const seen: Seen = { asked: [], chose: [], checkedOut: [], merged: [] };
  const d: MergeIntoDeps = {
    refs: await refs(),
    choose: async (q) => {
      seen.chose.push(q.choices.map((c) => `${c.id}${c.sub === "current branch" ? " (current)" : ""}`));
      return target ?? q.cancelId;
    },
    plan: (source, t) => bridge.branchMergeIntoPlan({ source, target: t }),
    ask: async (q) => {
      seen.asked.push(q.title);
      return answer;
    },
    fastForward: (p) => bridge.branchMergeInto({ root: repo, source: p.source, target: p.target, from: p.from, to: p.to }),
    checkout: async (fullName) => {
      seen.checkedOut.push(fullName);
      const r = await bridge.commitAction(refCheckoutRequest(fullName));
      return !!r?.ok;
    },
    merge: async (source) => {
      seen.merged.push(source);
      return bridge.branchMerge({ fullName: source });
    },
    stillHere: () => true,
  };
  return { d, seen };
}

test("the menu item and the picker: local branches, the checked-out one first, never the source", async () => {
  assert.equal(mergeIntoItemLabel("main"), "Merge main into…");
  const list = await refs();
  assert.deepEqual(mergeIntoTargets(list, "refs/heads/main").map((r) => r.fullName), ["refs/heads/feature", "refs/heads/env/staging"]);
  const { d, seen } = await deps(undefined);
  assert.deepEqual(await mergeInto("refs/heads/main", d), { kind: "cancelled" }, "dismissed: nothing ran");
  assert.deepEqual(seen.chose, [["refs/heads/feature (current)", "refs/heads/env/staging"]]);
});

test("fast-forward: asked, then the branch moves alone — no checkout — and the undo puts it back", async () => {
  writeFileSync(join(repo, "g.txt"), "my uncommitted edit\n");
  const before = git("rev-parse", "refs/heads/env/staging");
  const { d, seen } = await deps("refs/heads/env/staging");
  const out = await mergeInto("refs/heads/feature", d);
  assert.equal(out.kind, "fastForwarded");
  assert.deepEqual(seen.asked, ["Fast-forward 'env/staging' to 'feature'?"]);
  assert.deepEqual(seen.checkedOut, [], "nothing checked out");
  assert.equal(git("rev-parse", "refs/heads/env/staging"), git("rev-parse", "refs/heads/feature"));
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/feature");
  assert.equal(readFileSync(join(repo, "g.txt"), "utf8"), "my uncommitted edit\n");
  if (out.kind !== "fastForwarded") return;
  assert.equal(out.message, "Fast-forwarded env/staging.");
  assert.equal(out.plan.from, before);

  // What the toast's Undo sends.
  const back = await bridge.branchMergeIntoUndo({ root: repo, fullName: out.plan.target, was: out.plan.from, now: out.plan.to });
  assert.equal(back.ok, true, back.message);
  assert.equal(git("rev-parse", "refs/heads/env/staging"), before);
  // …and only once: the branch is not where the fast-forward left it any more.
  const again = await bridge.branchMergeIntoUndo({ root: repo, fullName: out.plan.target, was: out.plan.from, now: out.plan.to });
  assert.equal(again.ok, false);
  assert.equal(again.expected, true);
  assert.equal(again.message, "'env/staging' has moved since the merge — undoing it now would throw that away, so nothing was changed.");
});

test("fast-forward: a target that moved while the question was open is refused, in words, and left alone", async () => {
  const p = await bridge.branchMergeIntoPlan({ source: "refs/heads/feature", target: "refs/heads/env/staging" });
  assert.equal(p.plan?.kind, "fast-forward");
  const tip = git("rev-parse", "refs/heads/env/staging");
  const moved = git("commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "someone else's");
  git("update-ref", "refs/heads/env/staging", moved);
  const r = await bridge.branchMergeInto({ root: repo, source: "refs/heads/feature", target: "refs/heads/env/staging", from: p.plan!.from, to: p.plan!.to });
  assert.equal(r.ok, false);
  assert.equal(r.expected, true, "the user's state, not a crash");
  assert.match(r.message ?? "", /^'env\/staging' moved while you were being asked .* Nothing was merged — try again\.$/);
  assert.equal(git("rev-parse", "refs/heads/env/staging"), moved);
});

test("branch:mergeInto refuses a request from another repository, a short name, or a revision that is no commit id", async () => {
  const p = await bridge.branchMergeIntoPlan({ source: "refs/heads/feature", target: "refs/heads/env/staging" });
  const { from, to } = p.plan!;
  const elsewhere = await bridge.branchMergeInto({ root: "/somewhere/else", source: "refs/heads/feature", target: "refs/heads/env/staging", from, to });
  assert.equal(elsewhere.ok, false);
  assert.equal(elsewhere.message, "Another repository is open now — nothing was changed.");
  const short = await bridge.branchMergeInto({ root: repo, source: "feature", target: "refs/heads/env/staging", from, to });
  assert.equal(short.ok, false);
  const option = await bridge.branchMergeInto({ root: repo, source: "refs/heads/feature", target: "refs/heads/env/staging", from: "--all", to });
  assert.equal(option.ok, false);
  assert.equal(git("rev-parse", "refs/heads/env/staging"), from, "nothing moved");
  const badPlan = await bridge.branchMergeIntoPlan({ source: "refs/heads/feature", target: "env/staging" });
  assert.equal(badPlan.ok, false);
});

test("the checked-out branch: the merge-into-current door, nothing asked here", async () => {
  git("checkout", "-q", "main");
  const { d, seen } = await deps("refs/heads/main");
  assert.deepEqual(await mergeInto("refs/heads/feature", d), { kind: "current", source: "refs/heads/feature" });
  assert.deepEqual(seen.asked, []);
});

test("up to date, and checked out in another worktree: said, nothing asked, nothing run", async () => {
  {
    const { d, seen } = await deps("refs/heads/main");
    const out = await mergeInto("refs/heads/env/staging", d);
    assert.deepEqual(out, { kind: "said", message: "'main' already has every commit on 'env/staging'. Nothing to merge.", tone: "info" });
    assert.deepEqual(seen.asked, []);
  }
  const wt = mkdtempSync(join(tmpdir(), "gitstudio-merge-into-wt-"));
  scratch.push(wt);
  git("worktree", "add", "-q", "--force", wt, "env/staging");
  const before = git("rev-parse", "refs/heads/env/staging");
  const { d, seen } = await deps("refs/heads/env/staging");
  const out = await mergeInto("refs/heads/feature", d);
  assert.equal(out.kind, "said");
  if (out.kind !== "said") return;
  assert.equal(out.tone, "info");
  assert.ok(out.message.startsWith(`'env/staging' is checked out in the worktree at ${realpathSync.native(wt)}`), out.message);
  assert.deepEqual(seen.asked, []);
  assert.equal(git("rev-parse", "refs/heads/env/staging"), before);
});

test("needs a merge commit: asked, checked out through the checkout door, merged through the merge door, the way back offered", async () => {
  mainMovesOn();
  const { d, seen } = await deps("refs/heads/main");
  const out = await mergeInto("refs/heads/feature", d);
  assert.deepEqual(seen.asked, ["Check out 'main' and merge 'feature' into it?"]);
  assert.deepEqual(seen.checkedOut, ["refs/heads/main"]);
  assert.deepEqual(seen.merged, ["refs/heads/feature"]);
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3, "a merge commit");
  assert.equal(git("log", "-1", "--format=%s"), "Merge branch 'feature'");
  assert.deepEqual(out, {
    kind: "merged",
    plan: (out as { plan: unknown }).plan,
    message: "Merged feature into main.",
    back: { fullName: "refs/heads/feature", name: "feature" },
  });
});

test("needs a merge commit, and it conflicts: said in the neutral tone, left on the target to finish", async () => {
  mainMovesOn("g.txt", "main's own g\n");
  const { d } = await deps("refs/heads/main");
  const out = await mergeInto("refs/heads/feature", d);
  assert.equal(out.kind, "said");
  if (out.kind !== "said") return;
  assert.equal(out.tone, "info", out.message);
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.ok(git("rev-parse", "-q", "--verify", "MERGE_HEAD"));
});

test("needs a merge commit: Cancel at the question, a checkout that did not happen, a Cancel at the merge's Stash & Retry — nothing more runs", async () => {
  mainMovesOn();
  {
    const { d, seen } = await deps("refs/heads/main", false);
    assert.deepEqual(await mergeInto("refs/heads/feature", d), { kind: "cancelled" });
    assert.deepEqual(seen.checkedOut, []);
  }
  {
    const { d, seen } = await deps("refs/heads/main");
    d.checkout = async () => false; // the door said why
    assert.deepEqual(await mergeInto("refs/heads/feature", d), { kind: "cancelled" });
    assert.deepEqual(seen.merged, []);
  }
  {
    const { d } = await deps("refs/heads/main");
    d.checkout = async () => true;
    d.merge = async () => ({ ok: false, changed: false, expected: true, cancelled: true });
    assert.deepEqual(await mergeInto("refs/heads/feature", d), { kind: "cancelled" });
  }
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/feature");
});

test("a repository switched under the question runs nothing", async () => {
  const { d } = await deps("refs/heads/env/staging");
  let here = true;
  d.ask = async () => {
    here = false;
    return true;
  };
  d.stillHere = () => here;
  const before = git("rev-parse", "refs/heads/env/staging");
  assert.deepEqual(await mergeInto("refs/heads/feature", d), { kind: "cancelled" });
  assert.equal(git("rev-parse", "refs/heads/env/staging"), before);
});
