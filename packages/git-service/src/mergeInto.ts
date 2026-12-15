/**
 * "Merge 'feature' into…" — merge a branch, a remote branch or a tag into ANY
 * local branch, not only the one checked out (issue #173: "pull changes from
 * main into a feature branch", "deploy to an environment branch").
 *
 * Planned here, free of any host, so the extension's doors (the Changes
 * view's branch menu, the Commit Graph's chips, the palette) and the
 * desktop's say and do the same thing, and so every plan runs against real
 * git in tests. Which way it goes depends only on git's own state:
 *
 *   current         the target IS the checked-out branch: the ordinary
 *                   "Merge into the current branch" door, unchanged.
 *   up-to-date      the target already has every commit of the source.
 *                   Nothing to do, and nothing is done.
 *   elsewhere       the target is checked out in ANOTHER worktree: moving it
 *                   from here would leave that worktree's HEAD ahead of its
 *                   own index, and a merge needs it checked out here. Refused.
 *   fast-forward    the target has nothing of its own: it moves forward to
 *                   the source with `update-ref <new> <old>` — a compare-and-
 *                   swap, so a target that moved while the question was open
 *                   is left alone. No checkout; the working tree is untouched.
 *   needs-checkout  both sides have commits: a real merge commit is needed,
 *                   and git makes one only on a checked-out branch. The door
 *                   checks the target out, then merges through its usual door.
 *
 * What it hands git is never a short name: the target is refs/heads/<name>
 * and the source its full name — beside a tag of the same name the bare name
 * is the tag's.
 */

import type { GitProcess, GitRunOptions } from "./GitProcess";
import { refShortName } from "./checkoutRef";
import { checkedOutElsewhere } from "./branchElsewhere";
import { nativePath } from "./folderPath";
import { rebasingBranch } from "./worktreeState";
import * as l10n from "@vscode/l10n";

export type MergeIntoKind = "current" | "up-to-date" | "elsewhere" | "fast-forward" | "needs-checkout";

/** A merge of `source` into the local branch `target`, as git's state has it now. */
export interface MergeIntoPlan {
  kind: MergeIntoKind;
  /** What is merged, by full name: refs/heads/…, refs/remotes/… or refs/tags/…. */
  source: string;
  /** The source as a person reads it: "feature", "origin/main", "v1.2". */
  sourceName: string;
  /** What it is merged into: refs/heads/<name>. */
  target: string;
  /** The name under refs/heads/. */
  targetName: string;
  /** The commit the source names (a tag peeled to its commit). */
  sourceSha: string;
  /** The commit the target is at now — what a fast-forward swaps against. */
  targetSha: string;
  /** Commits on the source the target doesn't have — what the merge brings. */
  incoming: number;
  /** Commits on the target the source doesn't have — its own. */
  own: number;
  /** HEAD's branch in this worktree, by full name; "" when HEAD is detached. */
  head: string;
  /** `elsewhere` only: the folder of the worktree that has the target checked out. */
  where?: string;
}

/** Why no merge is planned — the whole sentence, for a person. */
export interface MergeIntoRefusal {
  refused: string;
}

export function isMergeIntoRefusal(x: unknown): x is MergeIntoRefusal {
  return typeof x === "object" && x !== null && typeof (x as MergeIntoRefusal).refused === "string";
}

/** How a fast-forward ended. `refused`: a check just before it stopped it, and nothing ran. */
export interface MergeIntoRun {
  ok: boolean;
  stderr: string;
  refused?: string;
}

/** What the door should ask — or, when there is nothing to do, say. */
export type MergeIntoQuestion =
  | { kind: "nothing"; message: string }
  | { kind: "confirm"; title: string; message: string; confirmLabel: string };

const short = (sha: string): string => sha.slice(0, 7);

/** The commit a full ref name points at (a tag peeled), or "" when there is none. */
async function commitOf(proc: GitProcess, fullName: string, opts?: GitRunOptions): Promise<string> {
  const r = await proc.run(["rev-parse", "--verify", "--quiet", `${fullName}^{commit}`], opts);
  return r.code === 0 ? r.stdout.trim() : "";
}

/**
 * The folder of a worktree — this one or another — that is in the middle of
 * rebasing the local branch `target`: its HEAD is detached then, so
 * %(worktreepath) does not see it, and `update-ref` would move the branch
 * under the rebase, which then finishes over it. Undefined when none is.
 */
async function rebasingIn(proc: GitProcess, target: string, opts?: GitRunOptions): Promise<string | undefined> {
  const name = target.slice("refs/heads/".length);
  const r = await proc.run(["worktree", "list", "--porcelain"], opts);
  if (r.code !== 0) return undefined;
  for (const block of r.stdout.split("\n\n")) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (!path || !lines.includes("detached")) continue;
    if ((await rebasingBranch(proc, path, opts?.signal)) === name) return nativePath(path);
  }
  return undefined;
}

/** HEAD's branch, by full name ("" when detached). */
async function headRef(proc: GitProcess, opts?: GitRunOptions): Promise<string> {
  const r = await proc.run(["symbolic-ref", "--quiet", "HEAD"], opts);
  return r.code === 0 ? r.stdout.trim() : "";
}

const MERGEABLE = ["refs/heads/", "refs/remotes/", "refs/tags/"];

/**
 * Plan merging `source` (a full ref name — a local branch, a remote branch
 * or a tag) into the local branch `target` (refs/heads/<name>). Refused when
 * either is not a ref of that kind, or is not in the repository any more.
 */
export async function planMergeInto(
  proc: GitProcess,
  source: string,
  target: string,
  opts?: GitRunOptions,
): Promise<MergeIntoPlan | MergeIntoRefusal> {
  const run = { signal: opts?.signal };
  const targetName = target.startsWith("refs/heads/") ? target.slice("refs/heads/".length) : "";
  if (!targetName) {
    return { refused: `${target} is not a local branch.` };
  }
  const sourceName = refShortName(source);
  if (!MERGEABLE.some((p) => source.startsWith(p) && source.length > p.length)) {
    return { refused: `${source} is not a branch or a tag.` };
  }
  const [sourceSha, targetSha, head] = await Promise.all([
    commitOf(proc, source, run),
    commitOf(proc, target, run),
    headRef(proc, run),
  ]);
  if (!sourceSha) {
    return { refused: l10n.t("'{0}' is not in this repository any more — refresh and try again.", sourceName) };
  }
  if (!targetSha) {
    return { refused: l10n.t("'{0}' is not in this repository any more — refresh and try again.", targetName) };
  }

  // "<incoming>\t<own>": left = only on the source, right = only on the target.
  const counts = await proc.run(["rev-list", "--left-right", "--count", `${sourceSha}...${targetSha}`], run);
  const [incomingText = "0", ownText = "0"] = counts.stdout.trim().split(/\s+/);
  const incoming = Number(incomingText) || 0;
  const own = Number(ownText) || 0;
  const plan = { source, sourceName, target, targetName, sourceSha, targetSha, incoming, own, head };

  if (head === target) {
    return { kind: "current", ...plan };
  }
  if (incoming === 0) {
    return { kind: "up-to-date", ...plan };
  }
  const where = await checkedOutElsewhere(proc, target, run);
  if (where) {
    return { kind: "elsewhere", ...plan, where };
  }
  const rebasing = await rebasingIn(proc, target, run);
  if (rebasing) {
    return { refused: beingRebased(targetName, rebasing) };
  }
  return { kind: own === 0 ? "fast-forward" : "needs-checkout", ...plan };
}

const beingRebased = (name: string, where: string): string =>
  l10n.t("'{0}' is being rebased in the worktree at {1}. Finish or abort that rebase, then merge into it.", name, where);

const plural = (n: number): string => (n === 1 ? l10n.t("1 commit") : l10n.t("{0} commits", n));

/**
 * The question for a fast-forward or a merge that needs the target checked
 * out — or, when the target already has everything, the sentence that says
 * so. `current` asks the ordinary merge door's own question; `elsewhere` is
 * said by the door, with where. Both answer undefined here.
 */
export function mergeIntoQuestion(p: MergeIntoPlan): MergeIntoQuestion | undefined {
  const s = `'${p.sourceName}'`;
  const t = `'${p.targetName}'`;
  switch (p.kind) {
    case "up-to-date":
      return { kind: "nothing", message: l10n.t("{0} already has every commit on {1}. Nothing to merge.", t, s) };
    case "fast-forward":
      return {
        kind: "confirm",
        title: l10n.t("Fast-forward {0} to {1}?", t, s),
        message: l10n.t(
          "{0} has no commits of its own, so it moves forward {1} to {2} — no merge commit. Nothing is checked out and your working tree is not touched. Undo can move it back.",
          t,
          plural(p.incoming),
          s,
        ),
        confirmLabel: l10n.t("Fast-forward"),
      };
    case "needs-checkout": {
      const back = p.head
        ? l10n.t(" Afterwards you can switch back to '{0}'.", refShortName(p.head))
        : "";
      return {
        kind: "confirm",
        title: l10n.t("Check out {0} and merge {1} into it?", t, s),
        message:
          l10n.t(
            "{0} and {1} have both moved on, so this needs a merge commit, and git makes one only on the branch that is checked out. {0} is checked out first, then {2} from {1} join it. If the two sides touched the same lines you'll get conflicts to resolve, and Undo can take the merge back.",
            t,
            s,
            plural(p.incoming),
          ) + back,
        confirmLabel: l10n.t("Check Out and Merge"),
      };
    }
    default:
      return undefined;
  }
}

/**
 * Fast-forward the target to the source — after checking it is still that
 * fast-forward: the target where the question saw it, still not checked out
 * here or anywhere else. `update-ref <new> <old>` refuses a target that moved
 * in between itself, too. The working tree is never touched.
 */
export async function runMergeIntoFastForward(
  proc: GitProcess,
  p: MergeIntoPlan,
  opts?: GitRunOptions,
): Promise<MergeIntoRun> {
  const run = { signal: opts?.signal };
  const moved = (now: string): MergeIntoRun => ({
    ok: false,
    stderr: "",
    refused: now
      ? l10n.t("'{0}' moved while you were being asked (it is at {1} now, not {2}). Nothing was merged — try again.", p.targetName, short(now), short(p.targetSha))
      : l10n.t("'{0}' is not in this repository any more. Nothing was merged.", p.targetName),
  });
  const now = await commitOf(proc, p.target, run);
  if (now !== p.targetSha) {
    return moved(now);
  }
  if ((await headRef(proc, run)) === p.target || (await checkedOutElsewhere(proc, p.target, run))) {
    return {
      ok: false,
      stderr: "",
      refused: l10n.t("Which branch is checked out changed while you were being asked. Nothing was merged — try again."),
    };
  }
  const rebasing = await rebasingIn(proc, p.target, run);
  if (rebasing) {
    return { ok: false, stderr: "", refused: beingRebased(p.targetName, rebasing) };
  }
  // English on purpose: the `-m` text is the reflog entry git stores.
  const r = await proc.run(
    ["update-ref", "-m", `merge ${p.sourceName}: Fast-forward (GitStudio)`, p.target, p.sourceSha, p.targetSha],
    run,
  );
  if (r.code !== 0) {
    const after = await commitOf(proc, p.target, run);
    if (after !== p.targetSha) return moved(after);
  }
  return { ok: r.code === 0, stderr: r.stderr };
}

/**
 * Put a fast-forward back for a door without the extension's Undo ledger (the
 * desktop's): `target` to `was` — only while it is still at `now`, where the
 * fast-forward left it, and still not checked out anywhere. A compare-and-swap
 * again, so nothing that happened on top of it is thrown away.
 */
export async function undoMergeIntoFastForward(
  proc: GitProcess,
  target: string,
  was: string,
  now: string,
  opts?: GitRunOptions,
): Promise<MergeIntoRun> {
  const run = { signal: opts?.signal };
  const name = target.slice("refs/heads/".length);
  const at = await commitOf(proc, target, run);
  if (!at) {
    return { ok: false, stderr: "", refused: l10n.t("'{0}' is not in this repository any more. Nothing was changed.", name) };
  }
  if (at !== now) {
    return {
      ok: false,
      stderr: "",
      refused: l10n.t("'{0}' has moved since the merge — undoing it now would throw that away, so nothing was changed.", name),
    };
  }
  if ((await headRef(proc, run)) === target || (await checkedOutElsewhere(proc, target, run))) {
    return {
      ok: false,
      stderr: "",
      refused: l10n.t("'{0}' is checked out now, so moving it back here would leave its files behind. Nothing was changed.", name),
    };
  }
  // A rebase of it stopped in another worktree has HEAD detached there, so the
  // check above misses it — and moving the branch under that rebase makes its
  // --continue fail to update the branch, leaving the rebased commits on no
  // branch. The fast-forward refuses this too (rebasingIn).
  const rebasing = await rebasingIn(proc, target, run);
  if (rebasing) {
    return {
      ok: false,
      stderr: "",
      refused: l10n.t("'{0}' is being rebased in the worktree at {1}, so it was not moved back. Nothing was changed.", name, rebasing),
    };
  }
  const r = await proc.run(["update-ref", "-m", "GitStudio: undo merge (fast-forward)", target, was, now], run);
  return { ok: r.code === 0, stderr: r.stderr };
}
