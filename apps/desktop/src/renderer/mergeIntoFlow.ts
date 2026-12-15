// "Merge <ref> into…" — merge a branch, a remote branch or a tag into ANY
// local branch, not only the one checked out (#173: "pull changes from main
// into a feature branch", "deploy to an environment's branch"). The VS Code
// extension's door does the same (branchActions.mergeBranchInto).
//
// The main process plans with git-service's planMergeInto and words it with
// git-service's mergeIntoQuestion (branch:mergeIntoPlan), so both products
// say the same thing; this is the order of the steps, DOM-free and injected
// like resetToUpstream.ts, so every path is testable without a browser
// (test/mergeIntoFlow.test.ts):
//
//   pick the target → plan → by its kind:
//     current         the merge-into-current door (its own question);
//     up-to-date      said, nothing runs;
//     elsewhere       said, with where, nothing runs;
//     fast-forward    asked, then branch:mergeInto (no checkout), undoable;
//     needs-checkout  asked, then the checkout door, then the merge door
//                     (branch:merge — Stash & Retry over work in the way,
//                     conflicts said as the user's state), and the way back
//                     to the branch you were on offered.

import type { ChoiceOption } from "./dialogs";
import type { CommitActionResult, MergeIntoPlanResult, MergeIntoWire, RefInfo } from "../shared/ipc";
import { branchName } from "./branchRequests";
import * as l10n from "@vscode/l10n";

/** The branch menu's item: the same verb as its "Merge {0} into current". */
export function mergeIntoItemLabel(name: string): string {
  return l10n.t("Merge {0} into…", name);
}

/** The local branches `source` can be merged into: the checked-out one
 *  first, then the rest as the list has them — never the source itself. */
export function mergeIntoTargets(refs: readonly RefInfo[], source: string): RefInfo[] {
  const heads = refs.filter((r) => r.type === "head" && !!r.fullName && r.fullName !== source);
  return [...heads.filter((r) => r.isCurrent), ...heads.filter((r) => !r.isCurrent)];
}

/** What it came to — the door turns each into a toast, or into a door of its own. */
export type MergeIntoOutcome =
  /** Dismissed at a question, or the repository changed under one. Nothing ran. */
  | { kind: "cancelled" }
  /** Nothing ran, and this says why (up to date, checked out elsewhere,
   *  refused, failed to plan) — or something ran and this is how it ended. */
  | { kind: "said"; message: string; tone: "info" | "error" | "success" }
  /** The target is the checked-out branch: the door's ordinary merge. */
  | { kind: "current"; source: string }
  /** Fast-forwarded without a checkout: undoable, from `plan.from` to `plan.to`. */
  | { kind: "fastForwarded"; plan: MergeIntoWire; message: string }
  /** Checked out and merged. `back`: the branch it was on, to offer the way back to. */
  | { kind: "merged"; plan: MergeIntoWire; message: string; back?: { fullName: string; name: string } };

export interface MergeIntoDeps {
  /** The local branches, as the renderer has them. */
  refs: readonly RefInfo[];
  /** The target picker (promptChoice): the chosen id, or `cancelId`. */
  choose: (q: { title: string; hint: string; choices: ChoiceOption[]; cancelId: string }) => Promise<string>;
  /** branch:mergeIntoPlan. */
  plan: (source: string, target: string) => Promise<MergeIntoPlanResult>;
  /** The confirm. */
  ask: (q: { title: string; message: string; confirmLabel: string }) => Promise<boolean>;
  /** branch:mergeInto with the plan's tips. */
  fastForward: (p: MergeIntoWire) => Promise<CommitActionResult>;
  /** The checkout door. It says its own failures (and a Cancel at its
   *  Stash & Retry says nothing); true when the target is checked out. */
  checkout: (fullName: string) => Promise<boolean>;
  /** branch:merge — the merge door, by the source's full name. */
  merge: (source: string) => Promise<CommitActionResult>;
  /** Is the repository the question was asked in still the open one? */
  stillHere: () => boolean;
}

const CANCEL = "\u0000cancel";

/** Pick, plan, ask, run — each step only if the last allows it. */
export async function mergeInto(source: string, deps: MergeIntoDeps): Promise<MergeIntoOutcome> {
  const name = source.replace(/^refs\/(heads|remotes|tags)\//, "");
  const targets = mergeIntoTargets(deps.refs, source);
  if (targets.length === 0) {
    return { kind: "said", message: l10n.t("There is no other local branch to merge '{0}' into.", name), tone: "info" };
  }
  const target = await deps.choose({
    title: l10n.t("Merge '{0}' into…", name),
    hint: l10n.t("Choose the local branch to merge '{0}' into. One that is not checked out is fast-forwarded where it can be, and otherwise checked out first.", name),
    choices: targets.map((r) => ({
      id: r.fullName,
      label: branchName(r),
      icon: "git-branch",
      sub: r.isCurrent ? l10n.t("current branch") : r.subject || r.sha.slice(0, 7),
    })),
    cancelId: CANCEL,
  });
  if (target === CANCEL || !deps.stillHere()) return { kind: "cancelled" };

  let res: MergeIntoPlanResult;
  try {
    res = await deps.plan(source, target);
  } catch (e) {
    return { kind: "said", message: e instanceof Error ? e.message : l10n.t("Couldn't {0}.", l10n.t("merge {0}", name)), tone: "error" };
  }
  const p = res?.plan;
  if (!res?.ok || !p) {
    return {
      kind: "said",
      message: res?.message || l10n.t("Couldn't {0}.", l10n.t("merge {0}", name)),
      tone: res?.expected ? "info" : "error",
    };
  }
  if (!deps.stillHere()) return { kind: "cancelled" };
  switch (p.kind) {
    case "current":
      return { kind: "current", source };
    case "up-to-date":
    case "elsewhere":
      return { kind: "said", message: p.message ?? "", tone: "info" };
    case "fast-forward": {
      if (!(await deps.ask({ title: p.title ?? "", message: p.message ?? "", confirmLabel: p.confirmLabel ?? "" }))) {
        return { kind: "cancelled" };
      }
      if (!deps.stillHere()) return { kind: "cancelled" };
      const r = await deps.fastForward(p);
      if (!r?.ok) {
        return { kind: "said", message: r?.message || l10n.t("Couldn't {0}.", l10n.t("merge {0}", name)), tone: r?.expected ? "info" : "error" };
      }
      return { kind: "fastForwarded", plan: p, message: l10n.t("Fast-forwarded {0}.", p.targetName) };
    }
    case "needs-checkout": {
      if (!(await deps.ask({ title: p.title ?? "", message: p.message ?? "", confirmLabel: p.confirmLabel ?? "" }))) {
        return { kind: "cancelled" };
      }
      if (!deps.stillHere()) return { kind: "cancelled" };
      // The checkout door says how it went, a Cancel at its Stash & Retry
      // included; nothing more is said here when it did not check out.
      if (!(await deps.checkout(p.target))) return { kind: "cancelled" };
      const m = await deps.merge(p.source);
      // A Cancel at the merge's own Stash & Retry: nothing more ran.
      if (m?.cancelled) return { kind: "cancelled" };
      if (!m?.ok) {
        // Stopped on conflicts, or work still in the way: the user's state,
        // said in the neutral tone — and they are on the target to finish it.
        return { kind: "said", message: m?.message || l10n.t("Couldn't {0}.", l10n.t("merge {0}", name)), tone: m?.expected ? "info" : "error" };
      }
      const back = p.head ? { fullName: p.head, name: p.head.replace(/^refs\/heads\//, "") } : undefined;
      return { kind: "merged", plan: p, message: l10n.t("Merged {0} into {1}.", p.sourceName, p.targetName), ...(back ? { back } : {}) };
    }
  }
}
