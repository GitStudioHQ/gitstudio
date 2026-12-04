import * as vscode from "vscode";
import {
  pullDetachedMessage,
  pullPauseMessage,
  pullSeveralUpstreamsMessage,
  pushUnseenMessage,
  type PullBlock,
  type PullDirty,
  type PullDivergence,
  type PullMode,
  type PullSeveralUpstreams,
  type PullStop,
} from "@gitstudio/git-service/SyncOps";
import { promptPick } from "../ui/dialogs";
import { notifyPaused } from "./pauseNotice";
import * as l10n from "@vscode/l10n";

/**
 * A pull whose merge or rebase STOPPED on conflicts — said plainly, with the
 * count, and the user taken to the Changes view, where the conflicted files
 * sit in their own group and open in the merge editor.
 *
 * Returns true when the result WAS a stop, and the caller must then not report
 * it as a failure: git's "Resolve all conflicts manually… git rebase
 * --continue" in an error toast — or, for a merge, which says CONFLICT on
 * stdout and nothing on stderr, a bare "pull failed" — is report #12's symptom
 * reached through the door built to close it. A warning, not an error, the
 * same tone the branch view's merge and rebase use when they hit conflicts:
 * nothing failed, a person has to choose.
 *
 * Shared by every pull door (the branch view's Update / Pull using Merge /
 * Pull using Rebase and the status bar's Sync and Pull), for the reason
 * `askPullMode` is: an answer settled inside one door is an answer the next
 * door gets wrong.
 */
export function settlePullStop(result: {
  stopped?: PullStop;
  blocked?: PullBlock;
  dirty?: PullDirty;
}): boolean {
  // `blocked` is the same place reached the other way round: Pull pressed
  // AGAIN over the merge or rebase a stop left paused (the branch is still
  // ahead and behind, so every door still offers it). git refuses before doing
  // anything, and that refusal used to come back as git's "git add/rm" hint in
  // an error toast — or, from Update, as the divergence question all over again.
  //
  // `dirty` is the user's uncommitted work in the pull's way — git's "Your
  // local changes … would be overwritten by merge" or "cannot pull with rebase:
  // You have unstaged changes", which went out as an error. Nothing ran, and
  // Changes is where that work is committed or stashed.
  const message = pullPauseMessage(result);
  if (!message) {
    return false;
  }
  // Files left to resolve — the stop's own, or the ones an earlier stop left
  // behind — make this a pause like every other "git stopped for you": said
  // through notifyPaused, with Resolve Conflicts… opening the Conflicts
  // dashboard (Accept Yours / Theirs, Merge…, Continue / Skip / Abort). Work in
  // the way, or an operation with nothing left unmerged, has nothing to
  // resolve there: the plain warning, and the Changes view, where the
  // operation's own Continue / Abort banner is.
  const conflicted = result.stopped
    ? result.stopped.conflicted.length
    : (result.blocked?.conflicted ?? 0);
  if (conflicted > 0) {
    notifyPaused(l10n.t("GitStudio: {0}", message));
  } else {
    void vscode.window.showWarningMessage(l10n.t("GitStudio: {0}", message));
  }
  void vscode.commands.executeCommand("gitstudio.commit.focus");
  return true;
}

const PULL = l10n.t("Pull");

/**
 * A FORCE push the engine refused before it ran, because the remote branch's
 * tip was never part of this branch (`PushResult.unseen`) — the same commit
 * amended on another machine and fetched in the background, or somebody
 * else's push. Nothing was pushed and nothing failed: said plainly, in the
 * engine's words, as a warning with the way on — Pull, which asks how to
 * combine them.
 *
 * Returns true when the result WAS that refusal, and the caller must then not
 * report it as a failure. Shared by every extension force door (Sync, the
 * status bar's Push, the Changes view's push pill and its push modal), as
 * `settlePullStop` is by every pull door.
 */
export function settlePushUnseen(result: { unseen?: boolean }): boolean {
  if (!result.unseen) {
    return false;
  }
  void vscode.window
    .showWarningMessage(l10n.t("GitStudio: {0}", pushUnseenMessage()), PULL)
    .then((pick) => {
      if (pick === PULL) void vscode.commands.executeCommand("gitstudio.sync.pull");
    });
  return true;
}

const CHECK_OUT_BRANCH = l10n.t("Check Out a Branch…");

/**
 * A pull on a DETACHED HEAD — a commit or a tag checked out — has no branch to
 * pull into. git fetches and then prints advice for a terminal ("You are not
 * currently on a branch… git pull <remote> <branch>"), which the status bar's
 * Sync and Pull used to show verbatim as an error. Nothing failed: say so
 * plainly, and offer the way on — the branch UI, where a branch is checked out.
 *
 * The same for a branch whose config names several branches to pull
 * (`severalUpstreams`): git fetches, then refuses to bring in more than one —
 * the user's config, said with where to choose one, not git's words in red.
 *
 * Returns true when the result WAS one of these, and the caller must then not
 * report it as a failure. Shared by every extension pull door, as
 * `settlePullStop` is.
 */
export function settlePullDetached(
  result: { detached?: boolean; severalUpstreams?: PullSeveralUpstreams },
  checkOut: () => unknown,
): boolean {
  if (result.severalUpstreams) {
    void vscode.window.showWarningMessage(l10n.t("GitStudio: {0}", pullSeveralUpstreamsMessage(result.severalUpstreams)));
    return true;
  }
  if (!result.detached) {
    return false;
  }
  void vscode.window
    .showWarningMessage(l10n.t("GitStudio: {0}", pullDetachedMessage()), CHECK_OUT_BRANCH)
    .then((pick) => {
      if (pick === CHECK_OUT_BRANCH) void checkOut();
    });
  return true;
}

/**
 * The choice git itself asks for when a branch and its upstream have both
 * moved — asked as a question instead of printed as `git config` advice.
 *
 * Report #12: a user pressed Pull on a diverged branch and what reached them
 * was git's terminal advice — "You have divergent branches and need to specify
 * how to reconcile them", then three `git config` lines. `SyncOps.pull` now
 * answers that state with a `diverged` fact; this is the question to ask about
 * it, and whatever is picked goes to git as a flag on that one pull. Nothing is
 * written to the user's config: "remember this" is a setting, and a setting is
 * something to ask for.
 *
 * It lives here rather than inside either caller for the reason
 * `askForCommitAction` was lifted out of the context menu. The branch view's
 * "Update (pull)" and the status bar's Sync are two doors onto the same
 * operation, and a question that lives inside one door is a question the other
 * does not ask. A third door cannot be added without finding this.
 *
 * `undefined` means the user backed out — nothing should run.
 */
export async function askPullMode(
  d: PullDivergence,
): Promise<Exclude<PullMode, "ff-only"> | undefined> {
  const n = (c: number): string => `${c} commit${c === 1 ? "" : "s"}`;
  const choice = await promptPick({
    title: l10n.t("'{0}' and {1} have diverged", d.branch, d.upstream),
    hint:
      l10n.t("You have {0} {1} doesn't, and it has {2} you don't. ", n(d.ahead), d.upstream, n(d.behind)) +
      l10n.t("Git needs to know how to combine them — this applies to this pull only."),
    choices: [
      {
        id: "merge",
        label: l10n.t("Merge"),
        icon: "git-merge",
        description:
          l10n.t("Bring their commits in and record a merge commit. Yours keep their shas."),
      },
      {
        id: "rebase",
        label: l10n.t("Rebase"),
        icon: "git-pull-request",
        description:
          l10n.t("Replay your commits on top of theirs. Linear history, new shas."),
      },
    ],
  });
  return choice === "merge" || choice === "rebase" ? choice : undefined;
}
