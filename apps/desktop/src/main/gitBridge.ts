// The DesktopHostBridge: the main-process implementation of the IPC contract.
// Every handler wraps the SAME @gitstudio/git-service providers + @gitstudio/
// engine the VS Code extension uses, so the desktop app is a reuse of the proven
// core, not a rewrite. The graph handler in particular streams commits →
// computeGraphLayout → buildWireRows, the exact transformation the extension's
// graphPanel performs (now factored into @gitstudio/host-bridge/graphWire and
// shared by both hosts).

import { readFile, readdir, writeFile, lstat, readlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync } from "node:fs";
import { continueRebase, skipRebase } from "@gitstudio/git-service/RebaseRunner";
import type { RebaseOutcome } from "@gitstudio/git-service/RebaseRunner";
import { textWriteSafe } from "@gitstudio/git-service/ConflictOps";
import { noneOperationView } from "@gitstudio/git-service/OperationProvider";
import { stageOf } from "@gitstudio/engine/conflict/sides";
import { ExpectedError } from "./expectedError";
import { applyForDoor, checkoutOp, pullForDoor, stashGoneAnswer, type DoorApplied } from "./inTheWay";
import { newBranchAtHead, type ApplyOp } from "@gitstudio/git-service/changesInTheWay";
import { isAbsolute, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { computeGraphLayout } from "@gitstudio/engine/graph/layout";
import type { GraphInputCommit } from "@gitstudio/engine/graph/layout";
import { computeHunks, applySelectedChanges } from "@gitstudio/engine/staging/applyLineChanges";
import { selectionTakes, type LineRange } from "@gitstudio/engine/staging/applyLineChanges";
import { computeChangeBlocks } from "@gitstudio/engine/staging/blockStaging";
import { toOriginalSelection } from "@gitstudio/engine/staging/selectionStaging";
import { buildWireRows, wireRefs } from "@gitstudio/host-bridge/graphWire";
import { combinedChanges } from "@gitstudio/git-service/combinedChanges";
import { commitBlockerMessage } from "@gitstudio/git-service/StagingProvider";
import { stashBlockerMessage } from "@gitstudio/git-service/StashProvider";
import { restoreStash, stashStack, type StashPlace } from "@gitstudio/git-service/stashRestore";
import { optionLikeCheckout, planRefCheckout, refShortName } from "@gitstudio/git-service/checkoutRef";
import { checkedOutElsewhere, checkedOutElsewhereMessage } from "@gitstudio/git-service/branchElsewhere";
import {
  isMergeIntoRefusal,
  mergeIntoQuestion,
  planMergeInto,
  runMergeIntoFastForward,
  undoMergeIntoFastForward,
} from "@gitstudio/git-service/mergeInto";
import { branchNameOf, remoteBranchOf } from "@gitstudio/git-service/BranchOps";
import { headBranchName } from "@gitstudio/git-service/RefProvider";
import { fetchPrBranch, isSafeBranchName, isSafeRemoteName } from "@gitstudio/git-service/prBranch";
import { listUnstagedHunks, stageHunks } from "@gitstudio/git-service/hunkStaging";
import { setBlockStaged } from "@gitstudio/git-service/blockStaging";
import { unresolvedConflictsMessage } from "@gitstudio/git-service/ConflictProvider";
import { operationInTheWayMessage, pick, stoppedIn } from "@gitstudio/git-service/stoppedOperation";
import { applyManyArgs, mergesAmong, orderCommits } from "@gitstudio/git-service/multiCommit";
import { headBranch } from "@gitstudio/git-service/refRestore";
import { applyManyMessage } from "@gitstudio/engine/rebase/many";
import { selectedCommits } from "@gitstudio/host-bridge/graphSelection";
import {
  pullBlockedMessage,
  pullDetachedMessage,
  pullSeveralUpstreamsMessage,
  pullStoppedMessage,
  pushUnseenMessage,
} from "@gitstudio/git-service/SyncOps";
import { GitProcess } from "@gitstudio/git-service/GitProcess";
import { nativePath, sameFolder } from "@gitstudio/git-service/folderPath";
import { sshHome } from "@gitstudio/git-service/sshAliases";
import { worktreeChangedSinceAsked, worktreeRemovalRefusal } from "@gitstudio/host-bridge/worktreeRemoval";
import * as l10n from "@vscode/l10n";
import type {
  CommitRecord,
  GitContext,
  GitRef,
} from "@gitstudio/git-service/index";
import type {
  BranchInfo,
  BranchLease,
  BranchResetPlan,
  BranchResetRequest,
  BranchResetResult,
  BranchResetUndoRequest,
  MergeIntoPlanResult,
  MergeIntoRequest,
  MergeIntoUndoRequest,
  ChangedFile,
  CommitActionRequest,
  CommitActionResult,
  CommitDetailsPayload,
  CompareCommit,
  CompareMode,
  CompareResult,
  ChangeBlockWire,
  ConflictModel,
  FileDiff,
  GitIdentity,
  GitOpState,
  GraphLoadRequest,
  GraphPage,
  GraphRefEntry,
  GraphRefFilter,
  HeadCommit,
  HeadInfo,
  PullActionResult,
  PullBlockInfo,
  PullDirtyInfo,
  PullDivergence,
  PullMode,
  PullStopInfo,
  PushActionResult,
  RefInfo,
  RepoFile,
  FileHunkWire,
  RowStat,
  SshKey,
  StashInfo,
  SyncStatus,
  TreeEntry,
  WorktreeInfo,
  WorktreeRemovalInfo,
  WorktreeRemoveResult,
  CommitBranches,
  ConflictsSnapshot,
  OperationOutcome,
  SideRole,
  OkResult,
} from "../shared/ipc";
import type { WireRef } from "@gitstudio/host-bridge/graphProtocol";
import {
  chipRefsUnderFilter,
  filterWalk,
  type FilterWalk,
  normalizeRefFilter,
  refEntries,
  refListSignature,
  sameRefFilter,
} from "@gitstudio/host-bridge/graphRefFilter";
import type { CombinedChanges, CommitFileChange } from "@gitstudio/host-bridge/git";
import type { RepoStore } from "./repoStore";
import { planBranchReset, resetBranchToUpstream, undoBranchReset } from "./branchReset";

/**
 * Where the graph's branch filter (issue #30) is remembered, one selection per
 * repository — the app settings store in production, a Map in tests. Injected
 * so the bridge stays Electron-free.
 */
export interface GraphRefFilterStore {
  get(root: string): GraphRefFilter;
  set(root: string, refs: GraphRefFilter): void | Promise<void>;
}

/** Commits per graph page — matches the extension's PAGE_SIZE. */
const PAGE_SIZE = 500;
/**
 * How long a cached `conflict:state` may be served without the watcher or a
 * verb saying git moved (see GitBridge.conflictStateCache). Long enough to
 * collapse a burst of repaints into one read, short enough that a repository
 * with no working watcher is never stale for long.
 */
const CONFLICT_STATE_MAX_AGE_MS = 2000;

/** Max blob size the read-only file viewer / README will load (512 KiB). */
const FILE_CAP_BYTES = 512 * 1024;

/**
 * True when a renderer-supplied ref / branch name / SHA can't be mistaken by
 * git for a command-line option (it doesn't begin with "-"). Without this a
 * value like `--upload-pack=…` reaches git as a flag rather than a positional
 * (option injection). Git itself forbids ref names that start with "-", so this
 * never rejects a legitimate value.
 */
export function safeArg(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && !v.startsWith("-");
}

/**
 * The guard for a value that reaches git as a PATHSPEC, always after `--`.
 *
 * A leading dash is legal there — git stops reading options at the separator —
 * and `safeArg` was refusing it, so a conflicted file named `-fix.patch` (or
 * anything in a `--generated/` directory) could not be resolved at all: every
 * button the conflict view offered answered "That value isn't a valid git
 * reference", about a file the same view had just listed. The real hazards for
 * a path are emptiness and a NUL, which no filename can contain.
 */
export function safePath(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && !v.includes("\0");
}

/** A full commit id, as rev-parse prints it — the only revision a
 *  fast-forward (or its undo) hands `update-ref` from the renderer. */
function safeSha(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(v);
}

/** "1 commit" / "3 commits" — the main process has no renderer helpers. */
function commits(n: number): string {
  return `${n} commit${n === 1 ? "" : "s"}`;
}

/**
 * The only three reconciliations `sync:pull` accepts.
 *
 * `mode` is typed `PullMode` on the channel, but a type is not a check: what
 * arrives is whatever the renderer sent, and it ends up choosing a command-line
 * flag. Checking it against this set here — at the boundary, before it can
 * become an argument — is the same discipline `safeArg` applies to a ref.
 */
const PULL_MODES: readonly PullMode[] = ["merge", "rebase", "ff-only"];
function safePullMode(v: unknown): v is PullMode | undefined {
  return v === undefined || PULL_MODES.includes(v as PullMode);
}

/** Standard rejection for an unsafe ref/name reaching a mutation. A function,
 *  not a module-level constant: l10n.t() must run AFTER boot() configures the
 *  bundle, and this is imported (and its value would otherwise be captured)
 *  before that happens. */
function unsafeRefResult(): CommitActionResult {
  return {
    ok: false,
    changed: false,
    message: l10n.t("That value isn't a valid git reference."),
  };
}

/**
 * A FULL ref name in one of `namespaces` — what every branch op now requires
 * (see branchMerge). Full names start with "refs/", so they can never be read
 * as an option; a NUL is the only other hazard on argv.
 */
export function isFullRef(v: unknown, namespaces: readonly string[]): v is string {
  if (typeof v !== "string" || v.includes("\0")) return false;
  return namespaces.some((ns) => v.startsWith(`refs/${ns}/`) && v.length > `refs/${ns}/`.length);
}

/** The name `git branch` takes for the local branch `fullName` (the part
 *  under refs/heads/), or undefined when `fullName` is not one. */
export function localBranchOf(fullName: unknown): string | undefined {
  return isFullRef(fullName, ["heads"]) ? branchNameOf(fullName) : undefined;
}

/** A branch op that arrived without a full name — refused, not guessed at. */
function notABranch(what: string): CommitActionResult {
  return {
    ok: false,
    changed: false,
    message: l10n.t("Couldn't tell which branch to {0} — refresh and try again.", what),
  };
}

/** Is the repository a request was built in the one open now? A string from
 *  the renderer that is not a path at all is simply not the same one; a path
 *  is compared as a folder (git-service's folderPath), not as text — git's
 *  C:/Users/runneradmin/… and C:\Users\RUNNER~1\… are one repository. */
function sameRoot(a: unknown, b: string): boolean {
  return typeof a === "string" && a.length > 0 && sameFolder(a, b);
}

/** Standard rejection for an unusable path reaching a mutation. A function, not
 *  a module-level constant — see unsafeRefResult() above for why. */
function unsafePathResult(): CommitActionResult {
  return {
    ok: false,
    changed: false,
    message: l10n.t("That isn't a usable file path."),
  };
}

/**
 * Did a failed git command DECLINE — explain itself on stdout alone — rather
 * than fail?
 *
 * The one rule staged(), commitAction and checkoutRef share for a failure that
 * wrote nothing to stderr. git declining on stdout ("nothing to commit, working
 * tree clean" from a revert already made, a merge's CONFLICT report) is a state
 * of the user's repository, so it is `expected`: shown, not crash-reported.
 *
 * Silence on BOTH streams is not. git speaks when it refuses — a hook that
 * rejects a merge, a rebase or a ref update still gets "ref updates aborted by
 * hook" or "The pre-rebase hook refused to rebase." (checked against real git)
 * — so a failure with nothing on either stream is a process that died, a git
 * that is not git, or something we did. All three sites used to mark it
 * expected, which silenced the one report that could tell us, and painted
 * "The operation failed." in the neutral tone of a state the user is in.
 */
function declinedOnStdout(stdout: string, stderr: string): boolean {
  return stderr.trim() === "" && stdout.trim() !== "";
}

/**
 * Resolves a renderer-supplied repo-relative path and REFUSES anything that
 * escapes the repository root ("../../…" or an absolute path). safeArg alone
 * only blocks option injection — without this containment check a hostile
 * renderer payload like `../../.zshenv` turns writeFile/readFile into an
 * arbitrary file write/read primitive outside the repo.
 */
export function containedPath(root: string, rel: string): string | undefined {
  const abs = resolve(root, rel);
  const base = resolve(root);
  if (abs === base || abs.startsWith(base + sep)) {
    return abs;
  }
  return undefined;
}

/**
 * A git command that exited non-zero did not succeed with no output.
 *
 * `GitProcess.run` RESOLVES with the exit code (the caller decides), so a read
 * whose command failed comes back as `{ stdout: "", code: 128 }` on the success
 * path — and a parser handed "" returns an empty list. That empty list then
 * rendered as "Working tree clean · No changes to commit" over a working tree
 * full of uncommitted work, and as "No branches yet" in a repo full of branches.
 * A held `index.lock`, a corrupt `.git/index` or `.git/packed-refs`, wrong
 * permissions, or the folder moving out from under the app all produce exactly
 * that. It is the single most dangerous sentence this app can print: it reads as
 * "your changes are already committed".
 *
 * The renderer already knows what to do with a failure — Changes has an
 * errorState with a Retry, and Commits shows "Couldn't load history" precisely
 * because `graph:load` never swallowed. Those paths were unreachable, not
 * missing.
 */
function mustSucceed(result: { stdout: string; stderr?: string; code?: number }, what: string): string {
  if (result.code !== undefined && result.code !== 0) {
    const detail = (result.stderr ?? "").trim().split("\n")[0];
    // ExpectedError, not Error. Git failing here means the REPOSITORY is in a
    // state git refuses to read — a corrupt index, a held index.lock, wrong
    // permissions, the folder moved — which is a condition the user is in, not
    // a defect in this app. As a plain Error every one of those filed a crash
    // report, and the status read runs on a watcher: a single stuck lock would
    // have produced a report per tick. The renderer is unaffected; it receives
    // the same message and shows the same error state with its Retry.
    throw new ExpectedError(
      detail ? `${what}: ${detail}` : `${what} (git exited ${result.code})`,
    );
  }
  return result.stdout;
}

/**
 * Does another repository tab of this window have the folder at `path` open
 * (#32)? THE comparison: the worktree list marks a row with it (the renderer
 * cannot resolve a path on disk, and compared git's spelling with the tab's as
 * text), and a removal is refused by it — so the row's "open in a tab" and
 * its Remove never disagree.
 */
function heldByAnotherTab(path: string, otherTabs: readonly string[]): boolean {
  return otherTabs.some((root) => sameFolder(path, root));
}

/**
 * What removing the worktree at `path` takes, as the renderer's one question
 * needs it (git-service's removal): refused outright — the main worktree, this
 * window's own, one another of its tabs has open (while its folder is there),
 * one no longer listed — or the facts. Read fresh each time: for the question, and again when a remove
 * was refused because it changed since.
 */
async function removalInfo(ctx: GitContext, path: string, otherTabs: readonly string[]): Promise<WorktreeRemovalInfo> {
  const r = await ctx.worktrees.removal(path);
  if (r.kind === "notListed" || r.kind === "main") {
    return { kind: r.kind };
  }
  if (sameFolder(r.entry.path, ctx.root)) {
    return { kind: "current" };
  }
  // Only while its folder is there: a gone worktree's tab has nothing to lose,
  // and Forget is how that tab's worktree is let go.
  if (r.kind === "present" && heldByAnotherTab(r.entry.path, otherTabs)) {
    return { kind: "openInTab" };
  }
  return {
    kind: r.kind,
    branch: r.entry.branch,
    head: r.entry.head,
    locked: !!r.entry.locked,
    lockReason: r.entry.lockReason,
    ...(r.kind === "present" ? { changes: r.changes, operation: r.operation } : {}),
    ...(r.kind === "stale" && r.entry.prunableReason ? { staleWhy: r.entry.prunableReason } : {}),
  };
}

/** A worktree as the renderer names it: its branch, or "<sha> (detached)". */
function worktreeLabelOf(e: { branch?: string; head: string; bare?: boolean }): string {
  return e.branch ?? (e.bare ? "(bare)" : `${e.head.slice(0, 7)} (detached)`);
}


/**
 * One repository's graph accumulator.
 *
 * ONE PER OPEN TAB (issue #32). It used to be fields on the bridge, which held
 * because only one repository was ever open: with tabs, paging tab A after tab
 * B had loaded would find B's commits in the accumulator, treat A's `skip: 200`
 * as a fresh load, and hand back page 1 of a history the renderer believed it
 * was 200 rows into.
 */
class GraphState {
  /** sha → record, accumulated as the graph pages stream in (for details). */
  records = new Map<string, CommitRecord>();
  /** Every loaded input commit, so a page append relayouts the full DAG. */
  loaded: GraphInputCommit[] = [];
  refsBySha = new Map<string, GitRef[]>();
  /** Every ref of the last loadRefs, for the picker and for pruning. */
  refs: GitRef[] = [];
  /** False when that listing threw or found nothing — then `refs` is not the
   *  repository's list, and must not prune a stored selection (see below). */
  refsListed = false;
  refList: GraphRefEntry[] = [];
  /** refListSignature(refList), computed once per listing — a page request
   *  compares against it (see graphPage). */
  refListSig = refListSignature([]);
  /**
   * The branch filter the accumulated pages were walked with (issue #30) —
   * pruned against the refs that existed at load time, null for everything.
   * A request that changes it is a fresh load: the pages so far belong to a
   * different history. Presets stay symbolic here ("Current branch" is
   * CURRENT_BRANCH), so a request is compared with what was asked for.
   */
  refFilter: GraphRefFilter = null;
  /** What that filter walks for the accumulated pages — resolved against the
   *  fresh load's listing, HEAD only when detached (filterWalk). Every page,
   *  the chips and graph:reaches read this one value. */
  walk: FilterWalk = { refs: null, head: true };
  currentHeadSha = "";
  /** False until the first fresh load, so a page before it starts one. */
  primed = false;
  /** Serializes graph:load so two pages never interleave in the accumulator. */
  chain: Promise<unknown> = Promise.resolve();
  /** Bumped by a fresh load so queued stale pages discard themselves. */
  gen = 0;
}

export class GitBridge {
  /** Each open repository's graph accumulator, by root. See GraphState. */
  private readonly graphs = new Map<string, GraphState>();

  /** The accumulator for `root`, made on first use. Forgotten repositories'
   *  states are few and small (a closed tab's is dropped by forgetGraph). */
  private graphState(root: string): GraphState {
    let g = this.graphs.get(root);
    if (!g) {
      g = new GraphState();
      this.graphs.set(root, g);
    }
    return g;
  }

  /** Drop a closed tab's accumulator — its pages are the largest thing held here. */
  forgetGraph(root: string): void {
    this.graphs.delete(root);
    this.mutationChains.delete(root);
  }
  /**
   * Where each stash this app dropped sat — its index and the entries above
   * it then — by repo root + stash sha, so the drop's Undo (`stash:restore`)
   * puts it back THERE rather than on top. Bounded: the undo stack is short.
   */
  private readonly droppedStashes = new Map<string, StashPlace>();

  constructor(
    private readonly repos: RepoStore,
    private readonly refFilters?: GraphRefFilterStore,
  ) {}

  private ctx(): GitContext | undefined {
    return this.repos.getContext();
  }

  // ── Graph ────────────────────────────────────────────────────────────────

  /**
   * Streams a page of `git log --all`, lays it out with the engine, decorates
   * the rows with ref chips, and returns the wire rows. On the first page
   * (skip 0) it resets the accumulated state and reloads the refs; later pages
   * relayout the full loaded DAG so cross-page lanes stay continuous — exactly
   * the extension's loadInitial / loadMore behavior, server-side.
   */
  /**
   * Paging is a stateful accumulator (`loaded` / `records` / `loadedRoot`), and
   * until now nothing stopped two `graph:load` calls interleaving in it.
   *
   * That is reachable, not theoretical: the renderer's adapter clears its
   * `loading` flag on reset and immediately asks for page 0, so a refresh or a
   * repo switch fires skip:0 while a skip:N is still streaming server-side. The
   * two then interleave around the awaits below and build a gapped, out-of-order
   * list — wrong lane routing and totalColumns, and duplicate rows once paging
   * reaches a region already accumulated. The renderer's own generation guard
   * (added with the Branches push work) only protects the renderer's copy; this
   * state lives here.
   *
   * Two mechanisms, because they answer different questions:
   *   · the chain serializes calls, so no two ever interleave in the accumulator;
   *   · the generation lets a page that was already queued when a FRESH load
   *     arrived discard itself instead of appending pre-reload commits.
   */
  async graphLoad(opts: GraphLoadRequest): Promise<GraphPage> {
    // The repository is fixed HERE, when the request arrives, and each one
    // has its own chain and accumulator (GraphState) — two tabs paging at once
    // never wait on, or write into, each other.
    const ctx = this.ctx();
    if (!ctx) {
      const none = refListSignature([]);
      return {
        rows: [],
        head: "",
        totalColumns: 1,
        hasMore: false,
        nextSkip: 0,
        refFilter: null,
        ...(opts.refListSig === none ? {} : { refList: [] }),
        refListSig: none,
      };
    }
    const g = this.graphState(ctx.root);
    const run = g.chain.then(() => this.graphLoadInner(ctx, g, opts));
    // Never let one failure poison the chain for every later page.
    g.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async graphLoadInner(ctx: GitContext, g: GraphState, opts: GraphLoadRequest): Promise<GraphPage> {
    const maxCount = opts.maxCount ?? PAGE_SIZE;
    const skip = opts.skip ?? 0;
    // A request that SETS the filter (issue #30) is fresh whatever its skip
    // says: every page accumulated so far was walked under the old filter, and
    // appending a page of one history to another is the splice this chain
    // exists to prevent.
    const setsFilter = opts.refs !== undefined && !sameRefFilter(opts.refs, g.refFilter);
    const fresh = skip === 0 || !g.primed || setsFilter;

    if (fresh) {
      // Supersede anything queued behind us: those pages describe the history we
      // are about to throw away.
      g.gen++;
      g.records.clear();
      g.loaded = [];
      g.primed = true;
      await this.loadRefs(ctx, g);
      // The filter: the request's, else the one remembered for this repo —
      // pruned against the refs that exist now (a remembered branch can be
      // gone), and remembered back when that changed anything.
      const wanted = opts.refs !== undefined ? opts.refs : (this.refFilters?.get(ctx.root) ?? null);
      if (g.refsListed) {
        g.refFilter = normalizeRefFilter(wanted, g.refs);
        if (opts.refs !== undefined || !sameRefFilter(g.refFilter, wanted)) {
          await this.refFilters?.set(ctx.root, g.refFilter);
        }
      } else {
        // The listing threw or found nothing, so there is no list to prune
        // against — an empty one prunes EVERY remembered ref, and writing that
        // back turned one failed for-each-ref into a forgotten selection. The
        // selection is applied as it is (the walk's --ignore-missing takes a
        // gone ref) and the store keeps its value for a load that can prune.
        // Only a request that SETS the filter is remembered, as asked.
        g.refFilter = wanted && wanted.length > 0 ? wanted : null;
        if (opts.refs !== undefined) {
          await this.refFilters?.set(ctx.root, g.refFilter);
        }
      }
      // Resolved against the listing just read: a preset means the branch
      // HEAD is on NOW, and an attached HEAD is walked only when ticked.
      g.walk = filterWalk(g.refFilter, g.refList, g.refs);
    }
    const gen = g.gen;

    const page = await this.readPage(ctx, g, fresh ? 0 : skip, maxCount);
    if (gen !== g.gen) {
      // A fresh load landed while we were streaming. Appending now would splice
      // the old history into the new one.
      return {
        rows: [],
        head: g.currentHeadSha,
        totalColumns: 1,
        hasMore: false,
        nextSkip: g.loaded.length,
        ...this.filterFields(g),
        ...this.refListFor(g, opts),
      };
    }
    const before = fresh ? 0 : g.loaded.length;
    g.loaded = fresh ? page : g.loaded.concat(page);
    const hasMore = page.length === maxCount;

    const layout = computeGraphLayout(g.loaded, { colorCount: 8 });
    const allRows = buildWireRows({
      rows: layout.rows,
      records: g.records,
      // Branch chips follow the filter: a branch the graph is not walked from
      // draws no chip — the current one included, unless it is ticked. A tag
      // on a drawn commit always does (#159). commit:details keeps reading
      // the full map — it describes the commit.
      refsBySha: chipRefsUnderFilter(g.refsBySha, g.walk.refs),
    });

    return {
      rows: allRows.slice(before),
      head: g.currentHeadSha,
      totalColumns: layout.totalColumns,
      hasMore,
      nextSkip: g.loaded.length,
      ...this.filterFields(g),
      ...this.refListFor(g, opts),
    };
  }

  /** What a page says about the filter: the full names its rows were walked
   *  from (the picker ticks these) and the preset they stand for, if any. */
  private filterFields(g: GraphState): Pick<GraphPage, "refFilter" | "refPreset"> {
    return {
      refFilter: g.walk.refs,
      ...(g.walk.preset ? { refPreset: g.walk.preset } : {}),
    };
  }

  /**
   * The picker's list for this page — only when the caller does not already
   * hold it (issue #30). It is every branch and tag, about a megabyte on a
   * repository with ten thousand tags, and it crossed IPC with every page of
   * every load. The caller says which list it has (`refListSig`, what it last
   * handed the graph element), so a reloaded renderer — which holds none —
   * always gets one, whatever this process sent before.
   */
  private refListFor(g: GraphState, opts: GraphLoadRequest): Pick<GraphPage, "refList" | "refListSig"> {
    return opts.refListSig === g.refListSig
      ? { refListSig: g.refListSig }
      : { refList: g.refList, refListSig: g.refListSig };
  }

  /**
   * Whether the walk the graph is built on reaches `sha` (issue #30). Under
   * a branch filter that is git's answer (one rev-list, no walk); with none,
   * every commit is reached and the question does not arise.
   */
  async graphReaches(sha: string): Promise<{ reached: boolean }> {
    const ctx = this.ctx();
    const walk = ctx ? this.graphState(ctx.root).walk : undefined;
    if (!ctx || !walk?.refs) {
      return { reached: true };
    }
    return { reached: await ctx.log.walkReaches(sha, walk.refs, { head: walk.head }) };
  }

  private async readPage(
    ctx: GitContext,
    g: GraphState,
    skip: number,
    maxCount: number,
  ): Promise<GraphInputCommit[]> {
    const page: GraphInputCommit[] = [];
    if (!g.currentHeadSha && !g.refsListed) {
      // Nothing to walk: no ref, and HEAD names no commit — a freshly `git
      // init`ed repository. An empty page is what draws its "No commits yet"
      // tile, without spawning a walk that can only come back empty. An
      // unborn HEAD WITH refs beside it (an orphan branch, an init + fetch) is
      // walked: the walk skips a HEAD that names nothing (LogProvider,
      // crash report #97) and shows the branches that do.
      return page;
    }
    for await (const commit of ctx.log.streamCommits({
      revRange: "--all",
      // The branch filter: every page of one load walks the same ticked set,
      // so skip-based paging stays consistent across the load.
      refs: g.walk.refs ?? undefined,
      head: g.walk.head,
      maxCount,
      skip,
    })) {
      g.records.set(commit.sha, commit);
      page.push({ sha: commit.sha, parents: commit.parents });
    }
    return page;
  }

  private async loadRefs(ctx: GitContext, g: GraphState): Promise<void> {
    g.refsBySha.clear();
    g.currentHeadSha = "";
    let refs: GitRef[] = [];
    try {
      refs = await ctx.refs.listRefs();
    } catch {
      refs = [];
    }
    g.refs = refs;
    g.refsListed = refs.length > 0;
    g.refList = refEntries(refs);
    g.refListSig = refListSignature(g.refList);
    for (const ref of refs) {
      if (ref.type === "stash") {
        continue;
      }
      const list = g.refsBySha.get(ref.sha);
      if (list) {
        list.push(ref);
      } else {
        g.refsBySha.set(ref.sha, [ref]);
      }
      if (ref.type === "head" && ref.isCurrent) {
        g.currentHeadSha = ref.sha;
      }
    }
    if (!g.currentHeadSha) {
      // No branch is current: HEAD is detached (or unborn). It still sits on
      // a commit, and that is what a page's `head` means — the graph's "you
      // are here" and its header's "Detached HEAD at …". The extension had
      // the same gap (its header read "no commits yet" over the history).
      try {
        g.currentHeadSha = await ctx.refs.headCommit();
      } catch {
        /* no HEAD to point at */
      }
    }
  }

  // ── Refs / HEAD ────────────────────────────────────────────────────────────

  /** Branches containing `sha`. Best-effort: never throws at the renderer. */
  async refsContains(
    sha: string,
  ): Promise<{ branches: string[]; refs: string[]; truncated: boolean }> {
    const ctx = this.ctx();
    if (!ctx) {
      return { branches: [], refs: [], truncated: false };
    }
    try {
      return await ctx.refs.containingBranches(sha);
    } catch {
      return { branches: [], refs: [], truncated: false };
    }
  }

  async refsList(): Promise<RefInfo[]> {
    const ctx = this.ctx();
    if (!ctx) {
      return [];
    }
    try {
      const refs = await ctx.refs.listRefs();
      // Copy the whole shape through. This mapper used to drop date, subject,
      // objectType and symref on the floor — every one of them already parsed
      // one layer down — which is why a remote branch or a tag reached the UI
      // as a name and a sha with nothing to sort by, nothing to read, and no
      // way to tell an annotated tag from a lightweight one.
      return refs.map((r) => ({
        type: r.type,
        name: r.name,
        fullName: r.fullName,
        sha: r.sha,
        isCurrent: r.isCurrent,
        upstream: r.upstream,
        ...(r.gone ? { gone: true } : {}),
        ...(r.date ? { date: r.date } : {}),
        ...(r.subject ? { subject: r.subject } : {}),
        ...(r.objectType ? { objectType: r.objectType } : {}),
        ...(r.symref ? { symref: r.symref } : {}),
        ...(r.who ? { who: r.who } : {}),
      }));
    } catch {
      return [];
    }
  }

  async head(): Promise<HeadInfo | undefined> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    try {
      const h = await ctx.refs.getHead();
      // The plain name ("release"), never git's "heads/release" beside a tag
      // of that name: the top bar shows it, and the PR composer and the
      // workflow dispatch hand it to GitHub, which has no "heads/" anything.
      return h.detached
        ? { detached: true, sha: h.sha }
        : { detached: false, branch: headBranchName(h), sha: h.sha };
    } catch {
      return undefined;
    }
  }

  // ── Commit details ─────────────────────────────────────────────────────────

  /**
   * Which local branches contain this commit.
   *
   * FULL refnames, never `%(refname:short)`: the short form is the shortest
   * UNAMBIGUOUS name, so a branch colliding with a tag comes back as
   * `heads/release` — this repo has been bitten by that before, badly enough
   * that a rebase wrote a junk branch.
   */
  async commitBranches(sha: string): Promise<CommitBranches> {
    const ctx = this.ctx();
    if (!ctx || !safeArg(sha)) return { branches: [], onCurrent: false };
    const [contains, head] = await Promise.all([
      ctx.process.run(["branch", "--contains", sha, "--format=%(refname)"]),
      // FULL, like the list it is compared with: `--short` is "heads/release"
      // beside a tag "release", which never equalled the list's "release", so
      // the current branch was not recognised as containing the commit.
      ctx.process.run(["symbolic-ref", "--quiet", "HEAD"]),
    ]);
    if (contains.code !== 0) return { branches: [], onCurrent: false };
    const branches = contains.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("refs/heads/"))
      .map((l) => l.slice("refs/heads/".length));
    const headRef = head.code === 0 ? head.stdout.trim() : "";
    const current = headRef.startsWith("refs/heads/") ? headRef.slice("refs/heads/".length) || undefined : undefined;
    const onCurrent = !!current && branches.includes(current);
    // HEAD's own branch first — it is the one the reader is oriented by.
    branches.sort((a, b) => (a === current ? -1 : b === current ? 1 : a.localeCompare(b)));
    return { branches, onCurrent, ...(current ? { current } : {}) };
  }

  async commitDetails(sha: string): Promise<CommitDetailsPayload | undefined> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    const g = this.graphState(ctx.root);
    let record = g.records.get(sha);
    if (!record) {
      for await (const c of ctx.log.streamCommits({ revRange: sha, maxCount: 1 })) {
        record = c;
        break;
      }
    }
    if (!record) {
      return undefined;
    }
    let files: CommitFileChange[];
    try {
      files = await ctx.commitDetails.getCommitFiles(sha, record.parents[0]);
      // A stash made with -u keeps its new files in a third parent, which the
      // first-parent diff leaves out: a stash of only new files read as an
      // empty commit — easy to drop believing there was nothing in it. They
      // are listed as added, and fileDiff reads them from there.
      const untracked = record.parents.length === 3 ? await stashUntrackedParent(ctx, sha) : undefined;
      if (untracked) {
        const seen = new Set(files.map((f) => f.path));
        const added = await ctx.commitDetails.getCommitFiles(untracked);
        files = [...files, ...added.filter((f) => !seen.has(f.path))];
      }
    } catch {
      files = [];
    }
    // The graph row's own chips (wireRefs), full names and all (issue #30's
    // follow-up): the pane labels its chips by the full name, and its chip
    // menu resolves them through the graph's ref list. A copy of that mapping
    // kept refs/remotes/origin/HEAD, which the graph draws no chip for and the
    // list leaves out — an "origin/HEAD" chip whose menu could never act.
    const refs: WireRef[] = wireRefs(g.refsBySha.get(sha));
    const hasRemote = [...g.refsBySha.values()].some((list) =>
      list.some((r) => r.type === "remote"),
    );
    return {
      kind: "commit",
      sha: record.sha,
      shortSha: record.sha.slice(0, 7),
      parents: record.parents,
      author: record.author,
      authorEmail: record.authorEmail,
      authorDate: record.authorDate,
      committer: record.committer,
      committerEmail: record.committerEmail,
      committerDate: record.committerDate,
      subject: record.subject,
      body: record.body,
      refs,
      files,
      hasRemote,
    };
  }

  /** CHANGES-column stats (file count + add/del) for the given (visible) shas. */
  async rowStats(shas: string[]): Promise<RowStat[]> {
    const ctx = this.ctx();
    if (!ctx) {
      return [];
    }
    // The cap is a runaway guard, not a page size: the graph asks for exactly
    // the rows in view plus its overscan, and a tall window at compact row
    // height passes 60 easily. Truncating there meant the rows past it were
    // never answered — and the client marked them pending regardless, so their
    // CHANGES cells stayed blank. Sized above any real viewport.
    //
    // ONE git process for the whole window. This used to run per sha — a
    // `log -1` for any row the graph accumulator had not seen, then the two
    // diffs behind `getCommitFiles` — so a scroll through sixty rows was up to
    // a hundred and eighty spawns, all at once.
    return ctx.commitDetails.getCommitStats(shas.slice(0, 250));
  }

  /** Changed files for a commit via `git show --name-status` (or root-diff). */
  private async commitFiles(
    ctx: GitContext,
    record: CommitRecord,
  ): Promise<ChangedFile[]> {
    const range =
      record.parents.length > 0 ? `${record.parents[0]}..${record.sha}` : record.sha;
    // -z, always. Without it git C-QUOTES any path outside ASCII — "café.txt"
    // arrives as `"caf\303\251.txt"`, quotes and octal escapes included, and
    // that string is then what the row shows AND what every later `-- <path>`
    // is given, so the file's diff comes back empty. Verified against real git.
    // (`core.quotepath=false` fixes the escapes but not a path containing a tab
    // or a newline, which -z handles too.)
    const args =
      record.parents.length > 0
        ? ["diff", "--name-status", "-M", "-z", range]
        : ["show", "--name-status", "-M", "-z", "--format=", record.sha];
    const result = await ctx.process.run(args);
    return parseNameStatus(result.stdout);
  }

  // ── Working-tree status & diff ─────────────────────────────────────────────

  async status(): Promise<ChangedFile[]> {
    const ctx = this.ctx();
    if (!ctx) {
      return [];
    }
    // NOT wrapped in a catch that returns []. The old comment here claimed a
    // rejection "would leave the Changes view stuck on its skeleton" — that was
    // not true even when it was written: showChangesView catches a rejected
    // status and renders "Couldn't read the working tree" with a Retry. What the
    // swallow actually did was render a broken repo as a clean one.
    const result = await ctx.process.run(["status", "--porcelain=v1", "-z"]);
    return parsePorcelainStatus(mustSucceed(result, l10n.t("Couldn't read the working tree")));
  }

  async diffFiles(): Promise<ChangedFile[]> {
    return this.status();
  }

  /**
   * The two sides of a file diff. For a working-tree file, left = HEAD/index,
   * right = the working text; for a commit, left = parent, right = the commit's
   * version. Reuses StagingProvider.headContent / ConflictProvider.getHeadVersion
   * — the same content readers the extension's diff panel uses.
   */
  async fileDiff(req: { path: string; sha?: string; oldPath?: string }): Promise<FileDiff | undefined> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    const rel = req.path;

    if (req.sha) {
      let right = await showAt(ctx, req.sha, rel);
      // A new file a -u stash holds is in its third parent (see commitDetails).
      if (right.absent) {
        const untracked = await stashUntrackedParent(ctx, req.sha);
        if (untracked) right = await showAt(ctx, untracked, rel);
      }
      const parent = await parentOf(ctx, req.sha);
      // The parent side under the name the file had THERE. A commit that
      // renamed the file has nothing at the new name in its parent, and
      // reading it there showed the rename as a brand-new file.
      const before = req.oldPath || rel;
      const left = parent ? await showAt(ctx, parent, before) : { text: "", absent: true };
      return {
        path: rel,
        leftLabel: parent ? `${parent.slice(0, 7)} ${before}` : `(new) ${rel}`,
        rightLabel: `${req.sha.slice(0, 7)} ${rel}`,
        leftText: left.text,
        rightText: right.text,
        conflicted: false,
        ...diffKind(left, right),
      };
    }

    // Working-tree diff: is it conflicted?
    const conflicted = await ctx.conflict.isConflicted(rel).catch(() => false);
    // Under HEAD's OWN name for it — a staged rename means HEAD has only the
    // old path, and an empty left pane renders a rename as a brand-new file.
    const headName = await headSideName(ctx, rel).catch(() => rel);
    // Through `showAt`, which CLASSIFIES and CAPS — the same reader the commit
    // and compare diffs use for their sides.
    //
    // This was a raw `headContent`: no binary test, and no cap. The working
    // side is capped at FILE_CAP_BYTES, so on any file bigger than that the two
    // panes were read to different lengths and everything past the cap showed
    // up as DELETED LINES — a diff of a file nobody had touched, claiming its
    // entire tail had been removed. And a file that is binary in HEAD went to
    // the editor as decoded bytes on the left of whatever is on disk now.
    const head: { text: string; binary?: boolean; truncated?: boolean; absent?: boolean } = headName
      ? await showAt(ctx, "HEAD", headName).catch(() => ({ text: "" }))
      : { text: "" };
    const headText = head.text;
    // A DELETED file is not a file we failed to read. `readWorking` falls back
    // to the index and then HEAD when the path is gone — a fallback
    // conflictModel needs and this does not — so a deletion produced a right
    // pane identical to the left one: both panes the same, zero change markers,
    // the app showing a file as unchanged that is not on disk at all. Ask
    // whether it exists rather than inferring it from a failed read.
    const abs = containedPath(ctx.root, rel);
    // lstat, not stat: a DANGLING symlink exists as a link but `stat` follows it
    // and fails, so the file was reported "(deleted)" when it is right there.
    const lst = abs ? await lstat(abs).catch(() => undefined) : undefined;
    const gone = !abs || !lst;
    // A symlink's content is its TARGET. `readFile` follows the link, so the
    // right pane showed the pointed-at file's text — and a rename of the link
    // rendered as that file's whole contents appearing from nowhere.
    const isLink = !!lst?.isSymbolicLink();
    const working = gone
      ? { text: "" }
      : isLink
        ? { text: await readlink(abs!).catch(() => "") }
        : await readWorking(ctx, rel);
    return {
      path: rel,
      leftLabel: l10n.t("HEAD {0}", rel),
      rightLabel: gone ? l10n.t("(deleted) {0}", rel) : l10n.t("Working Tree {0}", rel),
      ...(gone ? { deleted: true } : {}),
      // Which side the file is missing from — the only way to tell an added
      // binary from a deleted one, since both sides' text is empty either way.
      ...(gone && headName
        ? { onlySide: "deleted" as const }
        : !headName || head.absent
          ? { onlySide: "added" as const }
          : {}),
      leftText: headText,
      rightText: working.text,
      conflicted,
      // The Changes view is the most-used diff surface in the app and was the
      // ONLY producer that did not classify its reads, so a PNG or a generated
      // bundle opened here went to the editor as text. BOTH sides — a cap or a
      // binary on the left is exactly as disqualifying as one on the right.
      ...diffKind(head, working),
      // Read alongside HEAD and the working tree so the ticks describe the same
      // revision as the panes. A conflicted file has no meaningful index entry
      // to stage against, so it gets no ticks.
      indexText: conflicted ? undefined : await ctx.staging.indexContent(rel).catch(() => ""),
    };
  }

  /** Stage or unstage exactly one change block of a working-tree file. */
  async blocksSet(req: {
    path: string;
    block: ChangeBlockWire;
    staged: boolean;
  }): Promise<CommitActionResult & { indexText?: string }> {
    const ctx = this.ctx();
    if (!ctx) {
      return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    }
    const abs = containedPath(ctx.root, req.path);
    if (!abs) {
      return unsafeRefResult();
    }
    return this.serialize(async () => {
      try {
        const working = await readFile(abs, "utf8");
        const r = await setBlockStaged(ctx, req.path, working, req.block, req.staged);
        if (!r.ok) {
          // The file moved under the tick — a user state, not a crash report.
          return { ok: false, changed: false, expected: true, message: r.stderr };
        }
        // Hand back the new index so the ticks repaint from the truth rather
        // than from an optimistic guess about what the click did.
        return {
          ok: true,
          changed: true,
          indexText: await ctx.staging.indexContent(req.path).catch(() => ""),
        };
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  /**
   * The three sides of a conflicted file for the shared 3-pane MergeView,
   * ALREADY mapped to roles (the S0 contract, decision D1): `ours` is the
   * Yours content — stage `op.yours.stage`, which during a rebase is git's
   * stage 3, your own commit — and is drawn on the left; `theirs` is the
   * Theirs content; the labels are the operation's pane titles, with real
   * branch names ("Rebasing 89876df from test").
   *
   * This used to read stage 2 as "ours" whatever the operation and only swap
   * the WORDS (`sideLabels`), so during a rebase the left pane was the branch
   * being rebased onto — and "Take ours" + Continue silently dropped the
   * user's commit (issue #12). The mapping now lives in ONE place
   * (`describeSides`, applied by `ConflictOps.readSides`) shared with both
   * extensions.
   *
   * `missingSide` stays in STAGE terms for the legacy `conflict:takeSide`;
   * `missingRole` is the same fact for `conflict:takeRole`.
   */
  async conflictModel(path: string): Promise<ConflictModel | undefined> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    const work = await readWorking(ctx, path);
    const workingText = work.text;
    // Which stages exist (from `ls-files -u -z`, never a failed read: a
    // MODIFY/DELETE side and a side that EMPTIED the file are both ""), the
    // shape, and the role mapping — one read.
    const sides = await ctx.conflictOps.readSides(path, { workingText });
    const op = sides.op;
    // A conflicted BINARY has no line-by-line merge to make. The working copy
    // was also CAPPED, so `result` — the text "Mark resolved" writes back — is
    // only the first 512KB of it: resolving would truncate the file. The
    // shape says both; the legacy flags stay for the current renderer.
    const truncated = work.truncated === true || sides.shape === "too-large";
    const binary =
      sides.shape === "binary" ||
      work.binary === true ||
      sides.yours.includes("\0") ||
      sides.theirs.includes("\0") ||
      replacementRatio(sides.yours) > 0.3 ||
      replacementRatio(sides.theirs) > 0.3;
    let shape = sides.shape;
    if (shape === "text" || shape === "added-both") {
      if (binary) shape = "binary";
      else if (truncated) shape = "too-large";
    }
    const missingSide = sides.missingRole
      ? stageOf(op, sides.missingRole) === 2
        ? ("ours" as const)
        : ("theirs" as const)
      : undefined;
    return {
      path,
      hasBase: sides.hasBase,
      base: sides.base,
      ours: sides.yours,
      theirs: sides.theirs,
      result: workingText,
      oursLabel: op.yours.paneTitle,
      theirsLabel: op.theirs.paneTitle,
      ...(binary ? { binary: true } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(missingSide ? { missingSide } : {}),
      ...(sides.shape === "both-deleted" ? { bothDeleted: true } : {}),
      op,
      shape,
      ...(sides.missingRole ? { missingRole: sides.missingRole } : {}),
    };
  }

  // ── Blame ──────────────────────────────────────────────────────────────────

  async blameFile(path: string): Promise<unknown> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    try {
      return await ctx.blame.blameFile(path);
    } catch {
      return undefined;
    }
  }

  // ── Working-tree staging + commit (Changes view) ────────────────────────────

  /**
   * Stage one path.
   *
   * The marker guard is NOT only a bulk-action nicety. `git add` on a conflicted
   * file is how you tell git the conflict is resolved, so adding one that still
   * contains `<<<<<<<` marks it resolved with the markers in it — and the next
   * commit carries them into the tree, where they compile as garbage and read,
   * in the history, as a deliberate change. `stageAll()` has refused this since
   * it was written; per-file Stage did not, and per-file Stage is the button
   * people actually press while resolving.
   *
   * A modify/delete conflict (UD / DU) is deliberately still allowed through:
   * it has no markers to find — git leaves one side's file in the tree and asks
   * you to choose — and choosing is exactly what pressing Stage on that one
   * file means. That is the distinction `stageAll()` draws too, and the reason
   * it refuses those in bulk while this permits them singly.
   */
  async stage(path: string): Promise<CommitActionResult> {
    return this.staged(async (ctx) => {
      // Only when git says the path is UNMERGED. `stageAll` draws the same line
      // and for the same reason: a marker check applied to every file refuses
      // to stage a perfectly ordinary one that happens to contain
      // marker-shaped lines — a merge tool's test fixture, documentation about
      // conflicts — and refuses it forever, with no way to override.
      //
      // On an unmerged path the markers mean what they say, and `git add` there
      // is the act of declaring the conflict resolved.
      const st = await ctx.process.run(["status", "--porcelain=v1", "-z", "--", path]);
      const unmerged = st.code === 0 && parsePorcelainStatus(st.stdout).some((f) => f.conflicted);
      if (unmerged && (await this.hasConflictMarkers(ctx, path))) {
        return {
          ok: false,
          changed: false,
          expected: true,
          message:
            `${path} still contains conflict markers. Staging it would mark the conflict ` +
            `resolved and commit the markers — resolve them first.`,
        };
      }
      return ctx.staging.stageFile(path);
    });
  }
  async unstage(path: string): Promise<CommitActionResult> {
    return this.staged(async (ctx) => ctx.staging.unstageFile(path));
  }
  /**
   * A restore point for a discard, taken without disturbing anything.
   *
   * `git stash create` only writes objects — no ref is moved, the working tree
   * and index are untouched, and the commit it prints is unreachable until
   * somebody names it. That makes it exactly right for "keep a copy in case
   * they meant it": free to take, invisible if never used, and garbage
   * collected on its own if the undo is never taken.
   */
  async discardSnapshot(): Promise<{ sha?: string }> {
    const ctx = this.ctx();
    if (!ctx) return {};
    const r = await ctx.process.run(["stash", "create", "gitstudio: before discard"]);
    const sha = r.code === 0 ? r.stdout.trim() : "";
    return { sha: sha || undefined };
  }

  /**
   * Put `paths` back to their state in `sha`'s tree.
   *
   * `--worktree` and no `--staged`: the discard did not change what was in the
   * index, so neither does undoing it. `git checkout <sha> -- <path>` would
   * have restored the file AND staged it, quietly turning an undo into a
   * staging change.
   */
  async discardUndo(req: { sha: string; paths: string[] }): Promise<OkResult> {
    const ctx = this.ctx();
    // Having no repo open, and having nothing to put back, are states the user
    // can simply be in — `expected` keeps them out of the crash reporter (see
    // main/expectedError.ts). An unusable restore point is NOT one of them: the
    // sha comes from a snapshot this app made, so a refusal here is our bug.
    if (!ctx) return { ok: false, expected: true, message: l10n.t(l10n.t("No repository is open.")) };
    if (!safeArg(req.sha)) return { ok: false, message: l10n.t("That restore point is not usable.") };
    const paths = req.paths.filter((p) => p);
    if (!paths.length) return { ok: false, expected: true, message: l10n.t("Nothing to restore.") };
    // Put back only what the discard took. It left each path as the index has
    // it; a path that differs from the index now was edited AGAIN since, and
    // restoring the old changes over it threw the new ones away under a
    // success toast. Say which instead, and change nothing. (A path already
    // back as it was is fine either way.) Likewise a path whose STAGED copy
    // has changed since — the index then is the snapshot's second parent.
    // Three git calls for the lot, however many files the discard took.
    const names = async (args: string[]): Promise<Set<string> | undefined> => {
      const r = await ctx.process.run(["--literal-pathspecs", "diff", "--name-only", "-z", "--no-ext-diff", "--no-renames", ...args, "--", ...paths]);
      return r.code === 0 ? new Set(r.stdout.split("\0").filter(Boolean)) : undefined;
    };
    const [edited, notAsTaken, restaged] = await Promise.all([
      names([]),
      names([req.sha]),
      names(["--cached", `${req.sha}^2`]),
    ]);
    if (!edited || !notAsTaken || !restaged) {
      return { ok: false, message: l10n.t("Couldn't tell whether those files have changed since. Nothing was changed.") };
    }
    const since = paths.filter((p) => (edited.has(p) && notAsTaken.has(p)) || restaged.has(p));
    if (since.length) {
      return {
        ok: false,
        expected: true,
        message:
          since.length === 1
            ? l10n.t("{0} has changed since its changes were discarded, and bringing them back would overwrite that. Nothing was changed.", since[0])
            : l10n.t("{0} files have changed since their changes were discarded ({1}), and bringing them back would overwrite that. Nothing was changed.", since.length, since.join(", ")),
      };
    }
    const r = await ctx.process.run([
      "--literal-pathspecs",
      "restore",
      `--source=${req.sha}`,
      "--worktree",
      "--",
      ...paths,
    ]);
    return r.code === 0 ? { ok: true } : { ok: false, message: r.stderr.trim() || l10n.t("Couldn't restore.") };
  }

  async discard(path: string): Promise<CommitActionResult> {
    return this.staged(async (ctx) => {
      // `git checkout --` only restores TRACKED paths; an untracked file must
      // be removed via `git clean` instead (StagingProvider's own contract) —
      // otherwise Discard on a new file always fails with "pathspec did not
      // match any file(s) known to git".
      const st = await ctx.process.run(["status", "--porcelain=v1", "-z", "--", path]);
      const untracked = st.code === 0 && st.stdout.startsWith("??");
      if (untracked) return ctx.staging.cleanFiles([path]);
      // An UNMERGED path is a third case. `git checkout -- <path>` refuses it
      // outright — "error: path 'x' is unmerged" — so Discard on a conflicted
      // row asked a frightening question and then failed with raw git stderr,
      // leaving the reader unsure whether anything had happened. `--merge`
      // recreates the conflict from the index, which is what "discard my
      // changes to this file" means while a merge is in progress: your edits
      // go, the conflict comes back, and you can start it again.
      const conflicted =
        st.code === 0 && parsePorcelainStatus(st.stdout).some((f) => f.conflicted);
      if (conflicted) {
        const r = await ctx.process.run(["checkout", "--merge", "--", path]);
        return r.code === 0
          ? { ok: true, changed: true }
          : { ok: false, changed: false, expected: true, message: r.stderr.trim() };
      }
      return ctx.staging.discardChanges(path);
    });
  }
  /**
   * Stage everything — except a conflict you have not actually resolved.
   *
   * `git add -A` marks an unmerged path RESOLVED. It does not care whether the
   * file still contains `<<<<<<<`. So during a conflicted merge, "Stage all"
   * followed by Commit was two clicks that produced a commit with conflict
   * markers in the source — and, because staging cleared the unmerged entries,
   * the app's conflict count dropped to zero and re-enabled Continue, so nothing
   * on screen suggested anything was wrong.
   *
   * The naive guard — "exclude every unmerged path" — is worse: someone who
   * resolved a conflict properly in another editor would find that file could
   * never be staged and Continue disabled forever, with nothing explaining why.
   * So resolutions are staged and only marker-bearing files are held back, by
   * name, so the message says what to go and fix.
   */
  async stageAll(): Promise<CommitActionResult> {
    return this.staged(async (ctx) => {
      const st = await ctx.process.run(["status", "--porcelain=v1", "-z"]);
      const unmerged =
        st.code === 0 ? parsePorcelainStatus(st.stdout).filter((f) => f.conflicted) : [];
      const unresolved: string[] = [];
      const needsChoice: string[] = [];
      for (const f of unmerged) {
        // A modify/delete conflict (UD / DU) never contains markers — git leaves
        // one side's file in the tree and asks you to choose keep-or-delete. So
        // "no markers" cannot mean "resolved" here, and staging it silently
        // picks a side on the user's behalf. Those need a decision, not a bulk
        // action, and per-file staging still makes one.
        const modifyDelete = f.conflictKind === "UD" || f.conflictKind === "DU";
        if (modifyDelete) {
          unresolved.push(f.path);
          needsChoice.push(f.path);
          continue;
        }
        // A BINARY conflict cannot contain markers either — and the whole guard
        // below is "no markers means somebody resolved it". So the one kind of
        // conflict the app itself refuses to open a text merge for was the one
        // kind "Stage all" waved straight through, marking it resolved with
        // whichever side happened to be in the worktree. It needs a decision
        // for the same reason a modify/delete does.
        // A BINARY conflict cannot contain markers either — and the whole guard
        // here is "no markers means somebody resolved it". So the one kind of
        // conflict the app itself refuses to open a text merge for was the one
        // kind "Stage all" waved straight through, marking it resolved with
        // whichever side happened to be in the worktree. It needs a decision
        // for the same reason a modify/delete does.
        if ((await readWorking(ctx, f.path)).binary) {
          unresolved.push(f.path);
          needsChoice.push(f.path);
          continue;
        }
        if (await this.hasConflictMarkers(ctx, f.path)) {
          unresolved.push(f.path);
        }
      }
      if (unresolved.length === 0) return ctx.process.run(["add", "-A"]);
      // An explicit ALLOW-LIST, not `:!` exclusions: verified against real git,
      // `add -A -- . ':!path'` stages the excluded path anyway, so the exclusion
      // would have been silent and this guard would have done nothing at all.
      //
      // And only paths with something LEFT to stage — a row with an unstaged
      // half (`staged: false`: a worktree edit, an untracked file, a resolved
      // conflict). A path whose change is already wholly in the index is
      // nothing to add, and one of them is not a pathspec git can match at
      // all: a staged deletion ("D ") is in neither the index nor the
      // worktree. A merge stages exactly that for every file the other side
      // deleted, so "Stage all" over any conflict whose merge also deleted a
      // file died with "fatal: pathspec '<file>' did not match any files"
      // (git exits 128 and stages NOTHING) — and filed it as a crash.
      //
      // `--literal-pathspecs`: these are file names, not patterns. A name
      // with `*` or `[…]` in it would otherwise also match its neighbours —
      // a held-back file among them — and one starting with `:` reads as
      // pathspec magic.
      const hold = new Set(unresolved);
      const allow = [
        ...new Set(
          parsePorcelainStatus(st.stdout)
            .filter((f) => !f.staged)
            .map((f) => f.path),
        ),
      ].filter((p) => !hold.has(p));
      if (allow.length > 0) {
        const add = await ctx.process.run(["--literal-pathspecs", "add", "-A", "--", ...allow]);
        if (add.code !== 0) return add;
      }
      // Two different reasons to hold a file back, needing two different things
      // done to them — say which is which rather than one vague sentence.
      const marked = unresolved.filter((p) => !needsChoice.includes(p));
      const list = (paths: string[]): string => {
        const head = paths.slice(0, 3).join(", ");
        return paths.length > 3 ? `${head} and ${paths.length - 3} more` : head;
      };
      const parts: string[] = [];
      if (marked.length) {
        parts.push(
          marked.length === 1
            ? l10n.t(
                "{0} still contains conflict markers ({1}) — staging a file with markers in it tells git the conflict is settled",
                marked.length,
                list(marked),
              )
            : l10n.t(
                "{0} still contain conflict markers ({1}) — staging a file with markers in it tells git the conflict is settled",
                marked.length,
                list(marked),
              ),
        );
      }
      if (needsChoice.length) {
        parts.push(
          needsChoice.length === 1
            ? l10n.t(
                "{0} is a modify/delete conflict ({1}) — one side edited the file and the other deleted it, so you have to choose keep or delete",
                needsChoice.length,
                list(needsChoice),
              )
            : l10n.t(
                "{0} are modify/delete conflicts ({1}) — one side edited the file and the other deleted it, so you have to choose keep or delete",
                needsChoice.length,
                list(needsChoice),
              ),
        );
      }
      return {
        ok: false,
        changed: true,
        expected: true,
        message: l10n.t("Staged everything else. {0}.", parts.join(". ")),
      };
    });
  }

  /** Does this working-tree file still carry `<<<<<<<` conflict markers? */
  private async hasConflictMarkers(
    ctx: { root: string },
    path: string,
  ): Promise<boolean> {
    try {
      const buf = await readFile(join(ctx.root, path), "utf8");
      return /^<{7}[ \t]/m.test(buf) && /^>{7}[ \t]/m.test(buf);
    } catch {
      // Unreadable (deleted by one side, binary, permissions) — not our call to
      // make here; let git decide when the user stages it explicitly.
      return false;
    }
  }
  async unstageAll(): Promise<CommitActionResult> {
    // A PATHSPEC, always. `git reset` with no pathspec is not the inverse of
    // "stage everything" — it is also `git merge --quit`: it clears MERGE_HEAD
    // and ends the merge. So unchecking everything mid-merge silently abandoned
    // it, and the next Commit recorded a ONE-PARENT commit carrying the merged
    // content, with no second parent and no way to abort. `git merge --abort`
    // afterwards answers "There is no merge to abort".
    //
    // `-- .` rather than a list of paths from `status`: `parsePorcelainStatus`
    // reports only the new half of a rename, so resetting the listed paths
    // would strand the `D old-name` half of every renamed file staged.
    return this.staged(async (ctx) => ctx.process.run(["reset", "-q", "HEAD", "--", "."]));
  }
  async commit(req: { message: string; amend?: boolean }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) {
      return { ok: false, changed: false, expected: true, message: l10n.t(l10n.t("No repository open.")) };
    }
    if (!req.message.trim() && !req.amend) {
      return { ok: false, changed: false, expected: true, message: l10n.t("A commit message is required.") };
    }
    // A plain commit does NOT finish a `git am`, it derails it: the session
    // stays open on disk, the remaining patches are never applied, and the
    // patch's own author and message are replaced by yours. git's own answer is
    // `git am --continue`, which reuses the patch's metadata. Every other
    // mid-operation state is left alone — committing IS how you finish a merge,
    // and `commit` then `--continue` is a legitimate way through a rebase.
    const am = await this.amInProgress();
    if (am) {
      return {
        ok: false,
        changed: false,
        expected: true,
        message: l10n.t(
          "A patch series is part-applied (git am). Use Continue in the banner above — a plain commit would leave the rest of the series unapplied and put your name on someone else's patch.",
        ),
      };
    }
    return this.serialize(async () => {
      const r = await ctx.staging.commit(req.message, { amend: req.amend });
      if (r.ok) {
        return { ok: true, changed: true };
      }
      // git refuses a commit with nothing staged on exit 1, explains itself on
      // STDOUT, and leaves stderr empty — so passing `r.stderr` through gave the
      // renderer an error toast with no text in it (issue #16). An empty stderr
      // is the cue to ask git what the situation is.
      const stderr = r.stderr.trim();
      const blocker = stderr
        ? undefined
        : await ctx.staging.whyNothingToCommit();
      if (blocker) {
        // `expected` matters here, and only became necessary once this path
        // started returning a message at all: the IPC wrapper crash-reports any
        // ok:false result that carries one, so giving "nothing is staged" a
        // message would otherwise have filed a report every time someone hit
        // Commit too early. See main/expectedError.ts.
        return {
          ok: false,
          changed: false,
          expected: true,
          message: commitBlockerMessage(blocker),
        };
      }
      // `expected` here too, and this one is a fix for the fix: giving this
      // branch a message at all made it crash-reportable, because the IPC
      // wrapper files any ok:false result that carries one. A pre-commit hook
      // that exits non-zero WITHOUT printing anything leaves both streams empty
      // (verified against real git), so the fallback text below would have been
      // filed as a GitStudio failure — for someone else's hook doing exactly
      // what it was written to do.
      //
      // The policy that settles it: `git commit` exiting non-zero is never our
      // defect. It means a hook rejected the commit, a signing key failed, files
      // are unmerged, or nothing was staged — every one of them a state of the
      // user's repo. Our own bugs in this path throw, and throws are still
      // reported.
      return {
        ok: false,
        changed: false,
        expected: true,
        message:
          stderr ||
          r.stdout.trim() ||
          "git refused the commit without saying why. If this repository has a pre-commit hook, check its output.",
      };
    });
  }

  // ── Stashes ─────────────────────────────────────────────────────────────────

  async stashList(): Promise<StashInfo[]> {
    const ctx = this.ctx();
    if (!ctx) {
      return [];
    }
    try {
      return (await ctx.stashes.list()).map((s) => ({
        sha: s.sha,
        ref: s.ref,
        message: s.message,
        time: s.time,
      }));
    } catch {
      return [];
    }
  }
  /**
   * Apply / pop, through the one door for commit-applying commands: refused
   * over uncommitted work in the stash's way, they say which files and the
   * renderer offers Stash & Retry. The request names the stash — by its sha,
   * which the engine finds in the list just before git runs (a `stash@{n}`
   * is a position the list renumbers while a question is up) — or, sent
   * again after Stash & Retry, `{ ref, stashFirst }`.
   */
  async stashApply(req: string | { ref: string; stashFirst?: string }): Promise<CommitActionResult> {
    const { ref, stashFirst } = stashRequest(req);
    if (!safeArg(ref)) return unsafeRefResult();
    // `index`: a stash that holds staged changes brings them back staged
    // where git can (see applyForDoor). A plain apply unstaged them, and a pop
    // then lost a staged version that differed from the file.
    return this.staged(async (ctx) => {
      const index = await ctx.stashes.holdsStaged(ref);
      return stagedFrom(await applyForDoor(ctx, { kind: "stash", stash: ref, pop: false, index }, stashFirst));
    });
  }
  async stashPop(req: string | { ref: string; stashFirst?: string }): Promise<CommitActionResult> {
    const { ref, stashFirst } = stashRequest(req);
    if (!safeArg(ref)) return unsafeRefResult();
    return this.staged(async (ctx) => {
      const index = await ctx.stashes.holdsStaged(ref);
      return stagedFrom(await applyForDoor(ctx, { kind: "stash", stash: ref, pop: true, index }, stashFirst));
    });
  }
  async stashDrop(ref: string): Promise<CommitActionResult> {
    if (!safeArg(ref)) return unsafeRefResult();
    // By sha, a stash that has left the list drops nothing: the user's state,
    // said, never filed.
    return this.staged(async (ctx) => {
      // Where it sits, read before it goes: the undo puts it back there. The
      // list and the stash page name it by its sha; an older caller may still
      // send its stash@{n}.
      const stack = await stashStack(ctx.process);
      const at = /^stash@\{(\d+)\}$/.exec(ref);
      const index = at ? Number(at[1]) : stack.findIndex((s) => s.sha === ref);
      const r = await ctx.stashes.drop(ref);
      if (r.gone) return { ...stashGoneAnswer(), stderr: r.stderr };
      if (r.ok && index >= 0 && stack[index]) {
        const key = `${ctx.root}\0${stack[index].sha}`;
        this.droppedStashes.delete(key);
        this.droppedStashes.set(key, { index, above: stack.slice(0, index).map((s) => s.sha) });
        while (this.droppedStashes.size > 50) {
          this.droppedStashes.delete(this.droppedStashes.keys().next().value as string);
        }
      }
      return r;
    });
  }
  /**
   * Undo a drop: `git stash store` re-creates a stash ref pointing at a commit
   * that was never deleted — dropping only removed the reflog entry.
   *
   * Back WHERE IT WAS, when this app dropped it and the entries above it are
   * still the same ones (git-service's restoreStash lifts them off, stores it,
   * and stores them back); on top otherwise. It used to land on top always, so
   * undoing "Drop stash@{1}" left the list in a different order than before.
   */
  async stashRestore(req: { sha: string; message?: string }): Promise<CommitActionResult> {
    if (!safeArg(req.sha)) return unsafeRefResult();
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t(l10n.t("No repository is open.")) };
    const key = `${ctx.root}\0${req.sha}`;
    const place = this.droppedStashes.get(key);
    return this.staged(async (c) => {
      const r = await restoreStash(c.process, { sha: req.sha, message: req.message ?? "" }, place);
      if (!r.ok) {
        return { ok: false, changed: false, ...(r.expected ? { expected: true as const } : {}), message: r.message };
      }
      this.droppedStashes.delete(key);
      return { ok: true, changed: !r.already };
    });
  }
  /**
   * The changes inside one file that are not staged yet (#20), so the Changes
   * view can offer a tick per change rather than only per file.
   *
   * Reads the file from DISK, because that is what git would stage.
   */
  async hunksList(rel: string): Promise<FileHunkWire[]> {
    const ctx = this.ctx();
    if (!ctx || !rel) {
      return [];
    }
    const abs = containedPath(ctx.root, rel);
    if (!abs) {
      return [];
    }
    // Do not OFFER what cannot be done safely. Reading with "utf8" succeeds on a
    // PNG — it just mangles it — so the catch below never fired for the case
    // that mattered, and the row listed hunks whose staging destroyed the file.
    if (!(await lineStageable(ctx, rel)).ok) {
      return [];
    }
    try {
      const text = await readFile(abs, "utf8");
      return await listUnstagedHunks(ctx, rel, text);
    } catch {
      return []; // deleted or unreadable — the row simply offers nothing
    }
  }

  async hunksStage(req: { path: string; index: number }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) {
      return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    }
    const abs = containedPath(ctx.root, req.path);
    if (!abs) {
      return unsafeRefResult();
    }
    return this.serialize(async () => {
      try {
        const safe = await lineStageable(ctx, req.path);
        if (!safe.ok) return { ok: false, changed: false, expected: true, message: safe.why };
        const text = await readFile(abs, "utf8");
        const r = await stageHunks(ctx, req.path, text, [req.index]);
        if (!r.ok) {
          // Positional indexes went stale — the file moved under the list.
          return { ok: false, changed: false, expected: true, message: r.stderr };
        }
        return { ok: true, changed: true };
      } catch (err) {
        return {
          ok: false,
          changed: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  async stashSave(opts: {
    message?: string;
    includeUntracked?: boolean;
    /** Repo-relative paths to stash; omitted or empty means the whole tree. */
    paths?: string[];
    /** Stash only what is staged. Cannot be combined with `paths` — see below. */
    stagedOnly?: boolean;
  }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) {
      return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    }
    // Every path is proved to be inside the repository before it reaches git,
    // like every other mutating handler here. A stash pathspec is a write.
    const paths = (opts.paths ?? []).filter((p) => p.length > 0);
    if (paths.some((p) => !containedPath(ctx.root, p))) {
      return unsafeRefResult();
    }
    return this.serialize(async () => {
      // NOT via `staged()`, which decides success from the exit code alone. `git
      // stash push` with nothing to save exits 0, so that would report a stash
      // that never happened — and then `changed: true` would refresh the views to
      // show the work still sitting there, contradicting its own success toast.
      const r = await ctx.stashes.save({
        message: opts.message,
        includeUntracked: opts.includeUntracked,
        paths,
        stagedOnly: opts.stagedOnly,
      });
      if (!r.ok) {
        return { ok: false, changed: false, message: r.stderr.trim() || l10n.t("The stash failed.") };
      }
      if (!r.created) {
        return {
          ok: false,
          changed: false,
          expected: true,
          // Scoped, so a selection that turned out to be clean does not claim
          // "the working tree is clean" over a tree full of other changes.
          message: stashBlockerMessage(
            r.blocker ?? "cleanTree",
            opts.stagedOnly ? "staged" : paths.length > 0 ? "selection" : "tree",
          ),
        };
      }
      return { ok: true, changed: true };
    });
  }

  // ── Worktrees ─────────────────────────────────────────────────────────────────

  async worktreeList(): Promise<WorktreeInfo[]> {
    const ctx = this.ctx();
    if (!ctx) {
      return [];
    }
    try {
      const otherTabs = this.otherTabRoots(ctx);
      return (await ctx.worktrees.list()).map((w, i) => {
        const current = sameFolder(w.path, ctx.root);
        const missing = !w.bare && !existsSync(w.path);
        return {
          path: w.path,
          shownPath: nativePath(w.path),
          head: w.head,
          branch: w.branch,
          bare: w.bare,
          locked: w.locked,
          lockReason: w.lockReason,
          prunable: w.prunable,
          current,
          // git lists the main worktree first.
          main: i === 0,
          missing,
          // As its Remove decides it: only while its folder is there.
          openInTab: !current && !missing && heldByAnotherTab(w.path, otherTabs),
          // Its folder there, its .git gone: git in it would read the
          // repository around it (the main one, for one nested in it).
          unlinked: !w.bare && i > 0 && !missing && (!!w.prunable || !existsSync(join(w.path, ".git"))),
        };
      });
    } catch {
      return [];
    }
  }
  async worktreeAdd(path: string, ref: string, newBranch?: boolean): Promise<CommitActionResult> {
    if (!safeArg(ref)) return unsafeRefResult();
    return this.staged(async (ctx) => ctx.worktrees.add(path, ref, { newBranch }));
  }
  /**
   * What removing the worktree at `path` takes, read before the renderer asks
   * anything: the main worktree and the one this window has open are refused
   * outright; otherwise the facts its one question names — a lock's reason,
   * the uncommitted files that would be lost. It used to ask "Any uncommitted
   * work goes with it", run a plain remove, and show git's refusal: a dirty
   * worktree was never removed, and a locked one could not be.
   */
  async worktreeRemoval(req: { path: string }): Promise<WorktreeRemovalInfo> {
    const ctx = this.ctx();
    if (!ctx) {
      return { kind: "notListed" };
    }
    return removalInfo(ctx, req.path, this.otherTabRoots(ctx));
  }

  /**
   * The roots the window's OTHER repository tabs have open (#32). "This
   * window's own worktree" used to be one folder; with tabs, a worktree of
   * this repository can be open in the tab beside it, and removing it would
   * delete that tab's folder from under it.
   */
  private otherTabRoots(ctx: GitContext): string[] {
    return this.repos
      .state()
      .tabs.map((t) => t.root)
      .filter((root) => !sameFolder(root, ctx.root));
  }

  /**
   * Remove a worktree as the person agreed — and nothing it holds that the
   * question did not name. A change made while the question was open (an
   * agent still at work in it) runs nothing: clean when asked, git refuses
   * the remove without --force; dirty when asked, removeAsAgreed finds a path
   * `listed` never had. Either way the answer is `changedSince` with what it
   * holds NOW, and `expected` — the renderer asks again from those facts, as
   * the extension does. It used to hand git's refusal ("use --force to delete
   * it") to a red toast and the crash reporter, or, dirty when asked, delete
   * the new file with the rest.
   */
  async worktreeRemove(opts: {
    path: string;
    discardChanges?: boolean;
    listed?: string[];
    pastLock?: boolean;
  }): Promise<WorktreeRemoveResult> {
    // The provider passes the path after `--` now; the guard stays, as on
    // every other mutation here that takes a renderer string.
    if (!safeArg(opts.path)) return unsafeRefResult();
    let changedSince: WorktreeRemovalInfo | undefined;
    const r = await this.staged(async (ctx) => {
      // Never the window's own worktree, whatever the renderer sent — nor
      // one another of its tabs has open.
      if (sameFolder(opts.path, ctx.root)) {
        return { ok: false, expected: true, message: worktreeRemovalRefusal("current", "that worktree", "tab") };
      }
      // One whose folder is gone deletes nothing from under its tab: forgetting it goes on.
      if (existsSync(opts.path) && heldByAnotherTab(opts.path, this.otherTabRoots(ctx))) {
        return { ok: false, expected: true, message: worktreeRemovalRefusal("openInTab", l10n.t("That worktree")) };
      }
      // The lock's reason, to put back if git refuses (see removeAsAgreed).
      const entry = (await ctx.worktrees.list()).find((e) => sameFolder(e.path, opts.path));
      const label = entry ? worktreeLabelOf(entry) : "the worktree";
      const done = await ctx.worktrees.removeAsAgreed(opts.path, {
        discardChanges: opts.discardChanges ? { listed: opts.listed } : undefined,
        pastLock: opts.pastLock ? { reason: entry?.lockReason } : undefined,
      });
      if (done.ok) {
        return done;
      }
      const now = await removalInfo(ctx, opts.path, this.otherTabRoots(ctx));
      const dirtyNow = now.kind === "present" && (now.changes === undefined || now.changes.length > 0);
      if (done.changedSince || (!opts.discardChanges && dirtyNow)) {
        changedSince = now;
        return { ok: false, expected: true, message: worktreeChangedSinceAsked(label) };
      }
      // Anything else git refuses a remove over is the repository's state
      // (a submodule in it, a lock put back in the meantime), said by git.
      const detail = done.stderr.trim() || l10n.t("git worktree remove failed.");
      return {
        ok: false,
        expected: true,
        message:
          now.kind === "present"
            ? l10n.t("Couldn't remove worktree {0}: {1}", label, detail)
            : l10n.t("Couldn't forget worktree {0}: {1}", label, detail),
      };
    });
    return changedSince ? { ...r, changedSince } : r;
  }

  // ── Compare (base…head) ───────────────────────────────────────────────────────

  async compareRefs(req: {
    base: string;
    head: string;
    mode?: CompareMode;
  }): Promise<CompareResult | undefined> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    const { base, head } = req;
    if (!safeArg(base) || !safeArg(head)) {
      return undefined;
    }
    const threeDot = req.mode !== "two-dot"; // default: GitHub-style 3-dot
    const commits: CompareCommit[] = [];
    try {
      for await (const c of ctx.log.streamCommits({ revRange: `${base}..${head}`, maxCount: 400 })) {
        commits.push({
          sha: c.sha,
          shortSha: c.sha.slice(0, 7),
          subject: c.subject,
          // `git log`'s pretty format already parses %b and %P into the record;
          // dropping them here is why Compare's commit rows could not show a
          // commit's reasoning or mark a merge.
          body: c.body,
          author: c.author,
          date: c.authorDate,
          isMerge: (c.parents?.length ?? 0) > 1,
        });
      }
    } catch {
      // leave commits empty
    }
    let files: ChangedFile[] = [];
    try {
      // 3-dot (base...head) = "what head introduced since the merge-base";
      // 2-dot (base head)   = the literal difference between the two tips.
      const range = threeDot ? [`${base}...${head}`] : [base, head];
      const r = await ctx.process.run(["diff", "--name-status", "-M", "-z", ...range]);
      files = parseNameStatus(r.stdout);
    } catch {
      files = [];
    }
    const behind = await this.revCount(ctx, `${head}..${base}`);
    // `commits.length` is the CAP (400), not the answer. It was reported as
    // `ahead` beside `behind`, which is a real count from rev-list — so a
    // comparison of 900 commits read "400 ahead · 12 behind", with the lie
    // wearing the same authority as the truth. Count it properly and say when
    // the list below is only the first page of it.
    const ahead = await this.revCount(ctx, `${base}..${head}`);
    return { commits, files, ahead, behind, commitsTruncated: ahead > commits.length };
  }

  /**
   * The files several selected commits changed, as one change (#161): the
   * "N commits selected" summary's Files list. Its rows open through
   * compareFileDiff, two-dot, between the revisions each one names.
   */
  async commitsFiles(req: { shas: string[] }): Promise<CombinedChanges> {
    const ctx = this.ctx();
    if (!ctx) return { kind: "pieces", files: [] };
    return combinedChanges(ctx.process, selectedCommits(req?.shas));
  }

  async compareFileDiff(req: {
    base: string;
    head: string;
    path: string;
    leftPath?: string;
    mode?: CompareMode;
  }): Promise<FileDiff | undefined> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    if (!safeArg(req.base) || !safeArg(req.head)) {
      return undefined;
    }
    const threeDot = req.mode !== "two-dot";
    // 3-dot diffs the merge-base of (base, head) against head.
    let leftRef = req.base;
    if (threeDot) {
      try {
        const mb = await ctx.process.run(["merge-base", req.base, req.head]);
        if (mb.code === 0 && mb.stdout.trim()) leftRef = mb.stdout.trim();
      } catch {
        leftRef = req.base;
      }
    }
    // A RENAME's left side lives under the OLD name. Asking the base for the
    // new one returns nothing, and a 12-line edit then renders as a brand-new
    // file — the diff "not showing" what actually changed.
    const leftPath = req.leftPath && safeArg(req.leftPath) ? req.leftPath : req.path;
    const left = await showAt(ctx, leftRef, leftPath);
    const right = await showAt(ctx, req.head, req.path);
    // A side that is a commit (Compare these two commits, issue #32) by its
    // short sha, as the pickers above name it; a ref by its name.
    const side = (ref: string): string => (/^[0-9a-f]{40,64}$/i.test(ref) ? ref.slice(0, 7) : ref);
    return {
      path: req.path,
      leftLabel: `${threeDot ? side(req.base) + " (merge-base)" : side(req.base)} ${leftPath}`,
      rightLabel: `${side(req.head)} ${req.path}`,
      leftText: left.text,
      rightText: right.text,
      conflicted: false,
      ...diffKind(left, right),
    };
  }

  // ── Code browser (GitHub-style file tree at HEAD) ───────────────────────────

  /**
   * Lists the immediate children of a directory at HEAD via
   * `git ls-tree --long -z HEAD -- <dir>/`. The trailing slash + non-recursive
   * ls-tree gives exactly one level (folders + files); -z is NUL-delimited so
   * paths with spaces parse cleanly. Sorted folders-first then alphabetical —
   * github.com's order. An empty `path` lists the repo root.
   */
  /**
   * The tip commit of HEAD — and, only when asked, the total commit count that
   * backs the Code browser's "latest commit" bar. One cheap call (`log -1`);
   * failures degrade to `undefined` (the bar is simply omitted).
   *
   * The count is opt-in because `rev-list --count HEAD` walks the ENTIRE
   * history, and two of the three readers never look at it: the amend prefill
   * wants the message, the dashboard wants the subject. Both used to wait for
   * the walk regardless — on a large, cold repo, ticking Amend paused for a
   * second before the message appeared, for a number nothing would show.
   */
  async headCommit(opts?: { count?: boolean }): Promise<HeadCommit | undefined> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    // The separator has TWO spellings and they are not interchangeable.
    // In the ARGUMENT it must be git's escape `%x00`: node's spawn() refuses
    // any argv entry containing a literal NUL, and it throws rather than
    // failing the command — which the catch below swallowed, so headCommit
    // returned undefined on every single call and nothing downstream knew.
    // In the OUTPUT it is a real NUL, which is what we split on.
    const SEP = "\x00";
    try {
      const r = await ctx.process.run([
        "log",
        "-1",
        "--no-color",
        // %B (whole message) LAST: it is the only field containing newlines,
        // and the fields are NUL-separated, so it cannot run into another.
        "--format=%H%x00%h%x00%an%x00%ae%x00%at%x00%s%x00%B",
        "HEAD",
      ]);
      if (r.code !== 0 || !r.stdout.trim()) {
        return undefined;
      }
      const [sha, shortSha, author, authorEmail, at, subject, message] = r.stdout
        .replace(/\n$/, "")
        .split(SEP);
      let total: number | undefined;
      if (opts?.count) {
        const c = await ctx.process.run(["rev-list", "--count", "HEAD"]);
        total = c.code === 0 ? parseInt(c.stdout.trim(), 10) || 0 : 0;
      }
      return {
        sha: sha ?? "",
        shortSha: shortSha ?? "",
        author: author ?? "",
        authorEmail: authorEmail ?? "",
        date: parseInt(at ?? "", 10) || 0,
        subject: subject ?? "",
        // git pads %B with a trailing newline, and --format adds one more.
        message: (message ?? "").replace(/\n+$/, ""),
        ...(total !== undefined ? { total } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async treeList(req: { path: string }): Promise<TreeEntry[]> {
    const ctx = this.ctx();
    if (!ctx) {
      return [];
    }
    const dir = req.path.replace(/^\/+|\/+$/g, "");
    const spec = dir ? `${dir}/` : "";
    try {
      const args = ["ls-tree", "--long", "-z", "HEAD", "--", ...(spec ? [spec] : [])];
      const r = await ctx.process.run(args);
      if (r.code !== 0) {
        return [];
      }
      const entries = parseLsTree(r.stdout);
      entries.sort((a, b) => {
        if (a.type !== b.type) {
          return a.type === "tree" ? -1 : 1; // folders first
        }
        return a.name.localeCompare(b.name);
      });
      return entries;
    } catch {
      return [];
    }
  }

  /**
   * Reads a blob's text at HEAD via `git show HEAD:<path>`. Probes the size
   * first (so huge files never hit the buffer) and flags binary content (a NUL
   * byte) — mirroring the empty-string fallbacks used by showAt elsewhere.
   */
  async fileText(req: { path: string }): Promise<RepoFile | undefined> {
    const ctx = this.ctx();
    if (!ctx) {
      return undefined;
    }
    const rel = req.path.replace(/^\/+/, "");
    if (!rel) {
      return undefined;
    }
    try {
      const probe = await ctx.process.run(["ls-tree", "--long", "-z", "HEAD", "--", rel]);
      if (probe.code !== 0 || !probe.stdout.trim()) {
        return undefined; // not a tracked path at HEAD
      }
      const probed = parseLsTree(probe.stdout)[0];
      if (probed && probed.type !== "blob") {
        return undefined; // it's a directory, not a file
      }
      if (probed && typeof probed.size === "number" && probed.size > FILE_CAP_BYTES) {
        return { path: rel, text: "", truncated: true };
      }
      const r = await ctx.process.run(["show", `HEAD:${rel}`]);
      if (r.code !== 0) {
        return undefined;
      }
      // Binary: a NUL byte, OR a high density of U+FFFD replacement chars — git's
      // stdout is decoded utf8, so a non-UTF-8 / NUL-free binary surfaces as FFFD.
      if (r.stdout.includes("\0") || replacementRatio(r.stdout) > 0.3) {
        return { path: rel, text: "", binary: true };
      }
      // Bytes, not UTF-16 code units — see `showAt` for why the distinction
      // matters when two sides of one diff are capped by different rulers.
      if (Buffer.byteLength(r.stdout, "utf8") > FILE_CAP_BYTES) {
        return { path: rel, text: "", truncated: true };
      }
      return { path: rel, text: r.stdout };
    } catch {
      return undefined;
    }
  }

  // ── Settings: git identity + local SSH keys ─────────────────────────────────

  /**
   * Where a `git config --global` runs: the open repository when there is one,
   * and a repository-less git otherwise.
   *
   * The identity is the USER's, not the open repository's. This card used to
   * need a repository anyway: with none open it showed two blank fields over a
   * perfectly good ~/.gitconfig, and Save answered "No repository open." —
   * which is report #15, filed from Settings on a machine with no repository
   * open yet (the very moment a new user sets their name). Marking that answer
   * `expected` silenced the report and kept the defect; this removes the need
   * for the answer. The open repository still wins when there is one, so an
   * `includeIf "gitdir:…"` in the global file reads as it always has.
   */
  private globalConfigGit(): Pick<GitProcess, "run"> {
    const ctx = this.ctx();
    if (ctx) return ctx.process;
    // The OS temp dir, not the home dir: a home directory that is itself a
    // git work tree (dotfiles) would otherwise be discovered, and its own
    // config or ownership could get in the way of a global read or write.
    this.globalGit ??= new GitProcess({ cwd: tmpdir(), ...this.repos.runnerOptions?.() });
    return this.globalGit;
  }
  private globalGit: GitProcess | undefined;

  /** The global git author identity (`git config --global user.name/email`). */
  async gitIdentity(): Promise<GitIdentity> {
    const git = this.globalConfigGit();
    const read = async (key: string): Promise<string> => {
      try {
        const r = await git.run(["config", "--global", key]);
        return r.code === 0 ? r.stdout.trim() : "";
      } catch {
        return "";
      }
    };
    return { name: await read("user.name"), email: await read("user.email") };
  }

  /** Set the global git author identity — with or without a repository open. */
  async setGitIdentity(req: GitIdentity): Promise<CommitActionResult> {
    const git = this.globalConfigGit();
    const name = req.name.trim();
    const email = req.email.trim();
    // The three refusals below are all about what is in the two text fields:
    // the user is mid-edit, or has typed something git cannot record. None is a
    // defect, so none is crash-reported (see main/expectedError.ts). A `git
    // config` that then fails IS reported — that one is news.
    //
    // A value starting with "-" would be read by `git config` as an option.
    if ((name && name.startsWith("-")) || (email && email.startsWith("-"))) {
      return { ok: false, changed: false, expected: true, message: l10n.t("Name and email can't start with “-”.") };
    }
    // An identity is a PAIR. git refuses to commit without both
    // ("Please tell me who you are"), so a half-filled card is not a saveable
    // state — and the code below only wrote the fields that were non-empty, so
    // clearing one and pressing Save reported "Identity updated" while leaving
    // the old value in ~/.gitconfig, untouched and unmentioned.
    if (!name && !email) {
      return { ok: false, changed: false, expected: true, message: l10n.t("Enter a name and an email to save.") };
    }
    if (!name || !email) {
      return {
        ok: false,
        changed: false,
        expected: true,
        message: name
          ? l10n.t("Git needs both a name and an email to record a commit. Add an email to save, or leave the card as it is — nothing has been changed.")
          : l10n.t("Git needs both a name and an email to record a commit. Add a name to save, or leave the card as it is — nothing has been changed."),
      };
    }
    try {
      const writes: Array<[string, string]> = [
        ["user.name", name],
        ["user.email", email],
      ];
      for (const [key, value] of writes) {
        const r = await git.run(["config", "--global", key, value]);
        // `git config` exits non-zero WITHOUT throwing (run() resolves with the
        // code) — e.g. a read-only or locked ~/.gitconfig, or a broken include.
        // This used to fall through to "updated ✓" while writing nothing.
        if (r.code !== 0) {
          return {
            ok: false,
            changed: false,
            message:
              r.stderr.trim() || `git config --global ${key} failed (exit ${r.code}).`,
          };
        }
      }
      return { ok: true, changed: true };
    } catch (err) {
      return { ok: false, changed: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  /** List the local SSH public keys under ~/.ssh (read-only) — the folder
   *  git's ssh reads (sshHome: %HOME% on Windows when it is set). */
  async sshKeys(): Promise<SshKey[]> {
    try {
      const dir = join(sshHome(), ".ssh");
      const files = await readdir(dir);
      const out: SshKey[] = [];
      for (const f of files) {
        if (!f.endsWith(".pub")) {
          continue;
        }
        try {
          const content = (await readFile(join(dir, f), "utf8")).trim();
          const parts = content.split(/\s+/);
          out.push({ file: f, type: parts[0] || "", comment: parts.slice(2).join(" ") });
        } catch {
          // unreadable key file — skip
        }
      }
      out.sort((a, b) => a.file.localeCompare(b.file));
      return out;
    } catch {
      return [];
    }
  }

  // ── Sync (control remote changes) ───────────────────────────────────────────

  async syncStatus(): Promise<SyncStatus> {
    const ctx = this.ctx();
    if (!ctx) {
      return { ahead: 0, behind: 0, noUpstream: true };
    }
    let branch: string | undefined;
    try {
      const h = await ctx.refs.getHead();
      // Shown in the sync widget: the plain name, never "heads/release".
      branch = headBranchName(h);
    } catch {
      branch = undefined;
    }
    const upstream = (await ctx.sync.currentUpstream().catch(() => null)) ?? undefined;
    if (!upstream) {
      return { branch, ahead: 0, behind: 0, noUpstream: true };
    }
    const ab = await ctx.sync.aheadBehind().catch(() => ({ ahead: 0, behind: 0 }));
    return { branch, upstream, ahead: ab.ahead, behind: ab.behind, noUpstream: false };
  }

  async syncFetch(opts?: { prune?: boolean }): Promise<CommitActionResult> {
    return this.staged((ctx) => ctx.sync.fetch({ prune: opts?.prune }));
  }
  /**
   * Pull — and when git cannot reconcile on its own, ASK rather than fail.
   *
   * With no `mode`, a diverged branch comes back as `{ ok: false, diverged }`
   * with nothing changed: `SyncOps.pull` refuses as `--ff-only`, which aborts
   * before touching the worktree. `expected: true` keeps that out of the crash
   * reporter — a branch that diverged is a state of the user's repo, not a
   * defect — and it is the same flag the renderer reads to show the message as
   * information rather than as a red error.
   *
   * Report #12: what reached the user instead was git's own terminal advice,
   * "You have divergent branches and need to specify how to reconcile them",
   * followed by three `git config` lines. The mode is passed as a flag on the
   * one command; the user's config is never written.
   *
   * The answer to that question is a merge or a rebase, and either can STOP on
   * conflicts — the commonest outcome a diverged branch has. That comes back as
   * `stopped`, with the count, `changed: true` (the repository is now mid-merge
   * or mid-rebase) and `expected: true`: the user is at a choice point, not
   * looking at a defect. Before this, a merge that conflicted said "The
   * operation failed." (git writes CONFLICT to stdout, and only stderr came
   * back), and a rebase that conflicted put git's "Resolve all conflicts
   * manually… git rebase --continue" hint in a red toast and a crash report —
   * report #12's symptom, reached through the door built to close it.
   */
  async syncPull(opts?: { mode?: PullMode; stashFirst?: string }): Promise<PullActionResult> {
    if (!safePullMode(opts?.mode)) {
      // Only a malformed renderer request can get here: the mode comes from two
      // buttons in one dialog. That is our defect, so it REPORTS — marking it
      // expected would hide the one signal that a door is sending garbage.
      return {
        ok: false,
        changed: false,
        message: l10n.t("That isn't a way to reconcile a pull."),
      };
    }
    let diverged: PullDivergence | undefined;
    let stopped: PullStopInfo | undefined;
    let blocked: PullBlockInfo | undefined;
    let dirty: PullDirtyInfo | undefined;
    let noUpstream = false;
    const r = await this.staged(async (ctx) => {
      // A branch that tracks nothing has nothing to pull from. git's answer is
      // terminal advice — "There is no tracking information for the current
      // branch… git pull <remote> <branch>… git branch --set-upstream-to=" —
      // which reached the user in red and the crash tracker as "Pull". The
      // top bar offers Publish rather than Pull for such a branch, but ⌘K's
      // Pull is always there, and a widget painted before the upstream went
      // away is still showing Pull. So it is asked here, before git runs, and
      // said as the state it is; `noUpstream` lets the renderer offer Publish.
      //
      // By the tracking CONFIG, not `@{u}`: a branch whose remote branch was
      // deleted still has `branch.<name>.merge`, and that is a different
      // answer (the upstream is gone) that this sentence would get wrong.
      // Only on a branch (a detached HEAD has its own sentence, below), and
      // only with nothing stopped: a paused merge or rebase is what is in the
      // way then, and the door below says so. Not on a Stash & Retry either:
      // that is the second press of a pull this already let through, and the
      // door's own refusals (another repository open now) come first there.
      const head = await ctx.process.run(["symbolic-ref", "-q", "HEAD"]);
      const full = head.code === 0 ? head.stdout.trim() : "";
      if (opts?.stashFirst === undefined && full.startsWith("refs/heads/")) {
        const name = full.slice("refs/heads/".length);
        const merge = await ctx.process.run(["config", "--get", `branch.${name}.merge`]);
        if (merge.code === 1 && !(await stoppedIn(ctx.process))) {
          noUpstream = true;
          return {
            ok: false,
            changed: false,
            expected: true,
            message: l10n.t(
              "'{0}' has no upstream branch, so there is nothing to pull from. Publish it to start tracking a remote branch, or choose one with Set upstream… in Branches.",
              name,
            ),
          };
        }
      }
      // Through the one door for commands that apply commits (main/inTheWay.ts):
      // the user's uncommitted work in the pull's way answers which files,
      // `expected`, and the renderer offers Stash & Retry — which sends this
      // request again with `stashFirst`. It used to be said as "commit or stash
      // them, then pull again", with nothing to do it.
      const door = await pullForDoor(ctx, opts?.mode, opts?.stashFirst);
      if ("answer" in door) {
        if (door.answer.inTheWay) dirty = { files: door.answer.inTheWay.files.length };
        return door.answer;
      }
      const out = door.pulled;
      const note = door.stashNote ? { stashNote: door.stashNote } : {};
      if (out.stopped) {
        stopped = { operation: out.stopped.operation, conflicts: out.stopped.conflicted.length };
        return {
          ok: false,
          changed: true,
          expected: true,
          message: pullStoppedMessage(out.stopped),
          ...note,
        };
      }
      // A merge or rebase still paused — the one a stop above lands the user
      // in, with Pull still on offer because the branch is still ahead and
      // behind. git refused before running anything. Pressing Pull again from
      // there used to ask "merge or rebase?" all over again, and then show
      // git's "git add/rm" hint in red and file it as a crash.
      if (out.blocked) {
        blocked = { operation: out.blocked.operation, conflicts: out.blocked.conflicted };
        return {
          ok: false,
          changed: false,
          expected: true,
          message: pullBlockedMessage(out.blocked),
          ...note,
        };
      }
      // A commit or a tag checked out: no branch to pull into. The user's
      // state, in the app's words rather than git's terminal advice.
      if (out.detached) {
        return { ok: false, changed: false, expected: true, message: pullDetachedMessage(), ...note };
      }
      // The branch's config names several branches to pull, and git refused
      // to bring in more than one — the user's config, said with where to
      // choose one (report: "Cannot fast-forward to multiple branches").
      if (out.severalUpstreams) {
        return { ok: false, changed: false, expected: true, message: pullSeveralUpstreamsMessage(out.severalUpstreams), ...note };
      }
      // The user's uncommitted work in the way (a rebase needs a clean tree, a
      // merge will not overwrite an edit it brings changes to) never gets
      // here: the door answered it above, naming the files — it used to be
      // git's "error: Your local changes to the following files would be
      // overwritten by merge" wall, in red, and a crash report.
      if (!out.diverged) {
        return { ...out, ...note };
      }
      diverged = out.diverged;
      const { branch, upstream, ahead, behind } = out.diverged;
      return {
        ok: false,
        changed: false,
        expected: true,
        message:
          `'${branch}' and ${upstream} have both moved on — ${commits(ahead)} here, ` +
          `${commits(behind)} there. Choose how to combine them.`,
        ...note,
      };
    });
    if (noUpstream) return { ...r, noUpstream: true };
    if (stopped) return { ...r, stopped };
    if (blocked) return { ...r, blocked };
    if (dirty) return { ...r, dirty };
    return diverged ? { ...r, diverged } : r;
  }
  /**
   * `force` is never a bare `--force`: SyncOps.push leases it on the
   * remote-tracking tip explicitly (`--force-with-lease=<ref>:<sha>`), adds
   * `--force-if-includes` where git has it, and refuses before pushing a tip
   * this branch never had. Required after amending a commit that was already
   * pushed, where a plain push can only ever be rejected non-fast-forward.
   */
  async syncPush(
    opts: { setUpstream?: boolean; force?: boolean } | undefined,
  ): Promise<PushActionResult> {
    let pullFirst = false;
    let detached = false;
    const r = await this.staged(async (ctx) => {
      // HEAD on no branch: a commit or a tag checked out. Every push door ends
      // up here with nothing to name — the top bar's Push, ⌘K's Push, and
      // Commit & Push, which asks for `setUpstream` because a detached HEAD
      // has no upstream either — and SyncOps.push, finding no branch to
      // resolve, fell through to a bare `git push`. git's answer is terminal
      // advice ("You are not currently on a branch. To push the history
      // leading to the current (detached HEAD) state now, use git push origin
      // HEAD:<name-of-remote-branch>"), which reached the user in red and the
      // crash tracker as "Push". It is the user's state, not a failure: said
      // in the app's words, before git runs, and `detached` lets the renderer
      // offer what is actually the way on — a branch here (createBranchFlow).
      //
      // Exit 1 from `symbolic-ref -q` is "detached" and nothing else (the
      // test SyncOps.pull makes for the same state). A stopped REBASE
      // detaches HEAD too, and there the way on is to finish it, not to put a
      // new branch in the middle of it — so that one is said as the stop.
      if ((await ctx.process.run(["symbolic-ref", "-q", "HEAD"])).code === 1) {
        const stop = await stoppedIn(ctx.process);
        if (stop?.operation === "rebase") {
          return {
            ok: false,
            changed: false,
            expected: true,
            message: operationInTheWayMessage({ kind: "push", ...pick(stop) }),
          };
        }
        detached = true;
        return {
          ok: false,
          changed: false,
          expected: true,
          message: l10n.t(
            "You're not on a branch — HEAD is detached, so there is no branch to push. Create a branch here, then push it.",
          ),
        };
      }
      // A force push is offered for ONE situation: we rewrote commits the
      // remote already has (an amend, a rebase), so a plain push is refused.
      // The same refusal comes back when somebody ELSE pushed — and once their
      // commits have been fetched, the lease (the remote-tracking ref) matches
      // the remote, so --force-with-lease deletes them. "Commit & Push" offered
      // exactly that after any non-fast-forward. Refused here, for every door.
      if (opts?.force && !(await ctx.sync.rewroteUpstream())) {
        pullFirst = true;
        return {
          ok: false,
          changed: false,
          expected: true,
          message: l10n.t(
            "The remote branch has commits that are not yours to replace. Pull them in (merge or rebase) and push again — a force push would delete them.",
          ),
        };
      }
      const pushed = await ctx.sync.push({ setUpstream: opts?.setUpstream, force: opts?.force });
      // …and a rewrite test passed by somebody else's version of the same
      // commit: amended on another machine, fetched in the background, same
      // author and author date. The engine refused it before it ran — the tip
      // it would replace was never on this branch — and it is the same state
      // as the refusal above, said the same way.
      if (pushed.unseen) {
        pullFirst = true;
        return { ok: false, changed: false, expected: true, message: pushUnseenMessage() };
      }
      return pushed;
    });
    if (detached) return { ...r, detached: true };
    return pullFirst ? { ...r, pullFirst: true } : r;
  }

  /** Fast-forward a local branch straight from its upstream WITHOUT checking it
   *  out: `git fetch <remote> <remoteBranch>:<localBranch>`. Git itself refuses
   *  a non-fast-forward and the currently checked-out branch, so the worktree
   *  is never touched.
   *
   *  By FULL name: "heads/release" (the short name beside a tag "release")
   *  made this `fetch origin release:heads/release` — which CREATES a branch
   *  called heads/release and leaves the real one where it was.
   *
   *  Delegates to `SyncOps.pullFastForward` with the name under refs/heads/,
   *  which is the SAME op the extension calls. It reads the upstream through
   *  for-each-ref's own remote atoms and writes both sides of the refspec
   *  fully qualified — this arm used to spell it out again and split
   *  `%(upstream:short)` on its first slash, so a remote named with one
   *  ("team/eu") was read as a remote called "team", and "remotes/origin/x"
   *  (beside a local branch "origin/x") as a remote called "remotes". */
  async branchPullFf(fullName: string): Promise<CommitActionResult> {
    const name = localBranchOf(fullName);
    if (!name) return notABranch("pull into");
    return this.staged((ctx) => ctx.sync.pullFastForward(name));
  }

  // ── Reset a branch to its upstream (#32) — see branchReset.ts ──────────────

  /** Fetch the branch's upstream and say what resetting to it would cost. */
  async branchResetPlan(req: { fullName: string }): Promise<BranchResetPlan> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, expected: true, message: l10n.t("No repository open.") };
    const name = localBranchOf(req?.fullName);
    if (!name) return { ok: false, message: l10n.t("Couldn't tell which branch to reset — refresh and try again.") };
    // Serialized: the fetch WRITES the remote-tracking ref.
    return this.serialize(() => planBranchReset(ctx, req.fullName, name));
  }

  /** Reset a local branch to its upstream, against the state its plan read. */
  async branchResetToUpstream(req: BranchResetRequest): Promise<BranchResetResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    const name = localBranchOf(req?.fullName);
    if (!name) return notABranch("reset");
    // The plan was read in ONE repository. A reset that arrives after a
    // switch would run the right verb in the wrong place.
    if (!sameRoot(req.root, ctx.root)) {
      return { ok: false, changed: false, expected: true, message: l10n.t("Another repository is open now — nothing was changed.") };
    }
    return this.serialize(() => resetBranchToUpstream(ctx, name, req));
  }

  /** Undo a reset to upstream — the tip, and any changes it discarded. */
  async branchResetUndo(req: BranchResetUndoRequest): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    const name = localBranchOf(req?.fullName);
    if (!name) return notABranch("put back");
    // An undo belongs to ONE repository (renderer/undo.ts clears the stack on
    // a switch); this is the same rule, held where the git runs.
    if (!sameRoot(req.root, ctx.root)) {
      return { ok: false, changed: false, expected: true, message: l10n.t("Another repository is open now — nothing was changed.") };
    }
    return this.serialize(() => undoBranchReset(ctx, name, req));
  }

  // ── Merge a branch into ANY local branch (#173) — see git-service's mergeInto.ts ──

  /**
   * What merging `source` (a branch, a remote branch or a tag) into the local
   * branch `target` would be, with the words to say or ask. Reads only: the
   * renderer then runs the merge-into-current door, branch:mergeInto, or the
   * checkout door and the merge door, by the plan's kind.
   */
  async branchMergeIntoPlan(req: { source: string; target: string }): Promise<MergeIntoPlanResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, expected: true, message: l10n.t("No repository open.") };
    if (!isFullRef(req?.source, ["heads", "remotes", "tags"]) || !localBranchOf(req?.target)) {
      return { ok: false, message: l10n.t("Couldn't tell which branch to {0} — refresh and try again.", "merge into") };
    }
    const p = await planMergeInto(ctx.process, req.source, req.target);
    if (isMergeIntoRefusal(p)) return { ok: false, expected: true, message: p.refused };
    const q = mergeIntoQuestion(p);
    const message =
      p.kind === "elsewhere" && p.where
        ? checkedOutElsewhereMessage(p.targetName, p.where, "checkout", !existsSync(p.where))
        : q?.message;
    return {
      ok: true,
      plan: {
        kind: p.kind,
        source: p.source,
        sourceName: p.sourceName,
        target: p.target,
        targetName: p.targetName,
        from: p.targetSha,
        to: p.sourceSha,
        head: p.head,
        ...(q?.kind === "confirm" ? { title: q.title, confirmLabel: q.confirmLabel } : {}),
        ...(message ? { message } : {}),
      },
    };
  }

  /**
   * Fast-forward a local branch that is not checked out to the source, as
   * planned: only while the target is still at `from` and the source still
   * names `to` — `update-ref <to> <from>`, a compare-and-swap. No checkout;
   * the working tree is never touched.
   */
  async branchMergeInto(req: MergeIntoRequest): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    if (!isFullRef(req?.source, ["heads", "remotes", "tags"]) || !localBranchOf(req?.target)) return notABranch("merge into");
    if (!safeSha(req.from) || !safeSha(req.to)) return unsafeRefResult();
    // The plan was read in ONE repository; a fast-forward that arrives after
    // a switch would move a branch of the same name somewhere else.
    if (!sameRoot(req.root, ctx.root)) {
      return { ok: false, changed: false, expected: true, message: l10n.t("Another repository is open now — nothing was changed.") };
    }
    return this.serialize(async () => {
      const p = await planMergeInto(ctx.process, req.source, req.target);
      if (isMergeIntoRefusal(p)) return { ok: false, changed: false, expected: true, message: p.refused };
      // The target as the question saw it is the run's own check (it names
      // where the target is now); a source that moved, or a fast-forward that
      // is one no longer, is refused here.
      if (p.targetSha === req.from && p.kind !== "fast-forward") {
        // The target did not move, yet it is a fast-forward no longer: it was
        // checked out (here or in another worktree) while the question was up.
        return {
          ok: false,
          changed: false,
          expected: true,
          message: l10n.t("Which branch is checked out changed while you were being asked. Nothing was merged — try again."),
        };
      }
      if (p.targetSha === req.from && p.sourceSha !== req.to) {
        return {
          ok: false,
          changed: false,
          expected: true,
          message: l10n.t("'{0}' moved while you were being asked. Nothing was merged — try again.", p.sourceName),
        };
      }
      const r = await runMergeIntoFastForward(ctx.process, { ...p, targetSha: req.from, sourceSha: req.to });
      if (r.refused) return { ok: false, changed: false, expected: true, message: r.refused };
      if (!r.ok) return { ok: false, changed: false, message: r.stderr.trim() || l10n.t("The operation failed.") };
      return { ok: true, changed: true };
    });
  }

  /** Put a fast-forward back — only while the branch is where it left it. */
  async branchMergeIntoUndo(req: MergeIntoUndoRequest): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    if (!localBranchOf(req?.fullName)) return notABranch("put back");
    if (!safeSha(req.was) || !safeSha(req.now)) return unsafeRefResult();
    if (!sameRoot(req.root, ctx.root)) {
      return { ok: false, changed: false, expected: true, message: l10n.t("Another repository is open now — nothing was changed.") };
    }
    return this.serialize(async () => {
      const r = await undoMergeIntoFastForward(ctx.process, req.fullName, req.was, req.now);
      if (r.refused) return { ok: false, changed: false, expected: true, message: r.refused };
      if (!r.ok) return { ok: false, changed: false, message: r.stderr.trim() || l10n.t("The operation failed.") };
      return { ok: true, changed: true };
    });
  }

  /**
   * Push a SPECIFIC branch, publishing it when it has no upstream yet. The
   * Branches view previously had no push at all — only the top-bar widget could
   * push, and only the checked-out branch — so an ahead or unpublished branch
   * was unpushable from the list it was displayed in.
   */
  /**
   * Push a branch under its own name and set it as the upstream.
   *
   * `setUpstream: true` is load-bearing, not a convenience: without it
   * SyncOps.push rewrites the destination to the upstream this branch already
   * tracks — and every caller is here BECAUSE that upstream is wrong. With it
   * the push is refs/heads/<name>:refs/heads/<name> --set-upstream.
   */
  async branchPublishAs(req: { name: string; remote: string }): Promise<CommitActionResult> {
    if (!safeArg(req.name) || !safeArg(req.remote)) return unsafeRefResult();
    // push-force-reviewed: publishes under a name with no remote history, so
    // there is nothing on the server this could overwrite.
    return this.staged((ctx) =>
      ctx.sync.push({ remote: req.remote, branch: req.name, setUpstream: true }),
    );
  }

  async planLease(fullName: string, ctx = this.ctx()): Promise<BranchLease | null> {
    return (await this.planLeasePush(fullName, ctx))?.lease ?? null;
  }

  private async planLeasePush(fullName: string, ctx: GitContext | undefined) {
    if (!ctx || !localBranchOf(fullName)) return null;
    const info = await ctx.process.run([
      "for-each-ref",
      "--format=%(refname) %(objectname) %(upstream) %(upstream:remotename) %(upstream:remoteref)",
      fullName,
    ]);
    const [ref, local, upstreamRef, remote, destination] = info.stdout.trim().split(" ");
    if (info.code || ref !== fullName || !upstreamRef?.startsWith("refs/remotes/") ||
        !remote || remote === "." || !destination?.startsWith("refs/heads/")) return null;
    const tip = await ctx.process.run(["rev-parse", "--verify", upstreamRef]);
    if (tip.code) return null;
    const expected = tip.stdout.trim();
    const counts = await ctx.process.run(["rev-list", "--left-right", "--count", `${local}...${expected}`, "--"]);
    const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
    if (counts.code || !(ahead > 0 && behind > 0)) return null;
    const urls = await ctx.process.run(["remote", "get-url", "--push", "--all", "--", remote]);
    const destinations = urls.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    if (urls.code || destinations.some((url) => !url)) return null;
    // Git can interpret a relative path as a remote name. Keep transport URLs
    // and scp-style addresses (a colon before the first slash) intact.
    // Preserve ".." after symlinks so the filesystem resolves it at the target.
    // Git reports Windows roots with forward slashes.
    const root = ctx.root.replaceAll("/", sep);
    const prefix = root.endsWith(sep) ? root : root + sep;
    const pushUrls = destinations.map((url) =>
      isAbsolute(url) || /^[^/]+:/.test(url) ? url : prefix + url,
    );
    // Only inherit push transport settings. Copying refspecs, mirror or URLs
    // could widen the push. Keep proxy credentials out of the renderer's lease.
    const config = await ctx.process.run([
      "config", "--null", "--get-regexp", "^remote\\..*\\.(receivepack|proxy|proxyauthmethod|vcs)$",
    ]);
    if (config.code !== 0 && config.code !== 1) return null; // 1 means no matches.
    const transport: [string, string][] = [];
    for (const entry of config.stdout.split("\0")) {
      if (!entry) continue;
      const split = entry.indexOf("\n");
      const key = split < 0 ? entry : entry.slice(0, split);
      const dot = key.lastIndexOf(".");
      if (key.slice(0, dot) !== `remote.${remote}`) continue;
      if (split < 0) return null;
      transport.push([key.slice(dot + 1), entry.slice(split + 1)]);
    }
    const transportHash = createHash("sha256").update(JSON.stringify(transport)).digest("hex");
    const lease = { root: ctx.root, fullName, upstreamRef, remote, pushUrls, transportHash, destination, local, expected, behind };
    return { lease, transport };
  }

  async branchPush(fullName: string, lease?: BranchLease): Promise<CommitActionResult> {
    // By FULL name: SyncOps qualifies the name it is handed as refs/heads/<name>,
    // and the short "heads/release" became refs/heads/heads/release — nothing.
    const name = localBranchOf(fullName);
    if (!name) return notABranch("push");
    return this.staged(async (ctx) => {
      if (lease !== undefined) {
        // A fetch during confirmation must never widen the approved lease.
        const plan = await this.planLeasePush(fullName, ctx);
        if (!plan || !isDeepStrictEqual(plan.lease, lease)) {
          return { ok: false, expected: true, message: l10n.t("Branch or upstream changed. Review the branch again before pushing.") };
        }
        const { lease: fresh, transport } = plan;
        // Pin each push to the reviewed URL even if the remote is reconfigured.
        let changed = false;
        for (const url of fresh.pushUrls) {
          // Git rewrites even literal URLs. Give its single insteadOf pass a
          // unique alias and an explicit pushurl so pushInsteadOf cannot redirect it.
          const pinned = `gitstudio-${randomUUID()}`;
          const alias = `${pinned}:`;
          // Pass the key separately because the reviewed URL can contain "=".
          const env: Record<string, string> = {};
          let index = Number(process.env.GIT_CONFIG_COUNT || 0);
          const addConfig = (key: string, value: string) => {
            env[`GIT_CONFIG_KEY_${index}`] = key;
            env[`GIT_CONFIG_VALUE_${index}`] = value;
            index++;
          };
          addConfig(`url.${url}.insteadOf`, alias);
          for (const [key, value] of transport) addConfig(`remote.${pinned}.${key}`, value);
          env.GIT_CONFIG_COUNT = String(index);
          const result = await ctx.process.run([
            "-c", `remote.${pinned}.url=${alias}`,
            "-c", `remote.${pinned}.pushurl=${alias}`,
            "push", "--porcelain", "--no-follow-tags",
            `--force-with-lease=${fresh.destination}:${fresh.expected}`,
            "--", pinned, `${fresh.local}:${fresh.destination}`,
          ], { env });
          if (result.code !== 0) {
            const stale = /^!\t[^\t\r\n]+\t\[rejected\] \(stale info\)\r?$/m.test(result.stdout);
            return { ...result, changed, expected: stale };
          }
          changed = true;
        }
        // URL pushes don't refresh the remote-tracking ref. Preserve concurrent fetches.
        await ctx.process.run(["update-ref", "-m", "update by push", fresh.upstreamRef, fresh.local, fresh.expected]);
        return { ok: true };
      }
      // The upstream by its FULL name, as branchPullFf reads it: the short one
      // is "remotes/origin/x" beside a local branch called "origin/x".
      const up = await ctx.process.run(["for-each-ref", "--format=%(upstream)", fullName]);
      const tracked = up.code === 0 ? remoteBranchOf(up.stdout.trim()) : undefined;
      if (tracked) {
        // Tracked: push it to the remote it already tracks.
        // push-force-reviewed: a named OTHER branch, not the checked-out
        // one; see the extension's branchActions for the same reasoning.
        return ctx.sync.push({ remote: tracked.remote, branch: name });
      }
      // Unpublished: pick a remote and set upstream. Prefer origin, else the
      // only remote; with several non-origin remotes there is no safe guess.
      const remotes = await ctx.remotes.list();
      const names = remotes.map((r) => r.name);
      const remote =
        names.find((n) => n === "origin") ?? (names.length === 1 ? names[0] : undefined);
      if (!remote) {
        // The repository's state, said in the app's own words — so `expected`,
        // never git's stderr. Returned as stderr it was filed as a crash of
        // "Push branch" (report #87), and in every language the sentence is
        // translated into (#102): no classifier can match our own words.
        return {
          ok: false,
          expected: true,
          message:
            names.length === 0
              ? l10n.t("No remote is configured, so '{0}' can't be published.", name)
              : l10n.t("Several remotes are configured — publish '{0}' from the branch's Set upstream… action.", name),
        };
      }
      // push-force-reviewed: publish — nothing on the remote to overwrite.
      return ctx.sync.push({ remote, branch: name, setUpstream: true });
    });
  }

  // ── Branch management ───────────────────────────────────────────────────────

  /**
   * The repository's default branch, as cheaply as it can be known.
   *
   * `refs/remotes/origin/HEAD` is a symbolic ref pointing at it, set by clone.
   * When it is absent (a repo initialised locally, or a clone whose origin/HEAD
   * was never fetched), fall back to the checked-out branch — which is wrong
   * only in the case where nothing better exists anyway.
   */
  private async defaultBranch(ctx: GitContext): Promise<string | undefined> {
    try {
      // NOT origin's only. `git clone -o upstream`, a `git remote rename`, or a
      // fork clone leaves the default branch's pointer under another remote —
      // and this value decides `merged`, which decides what the branch list
      // offers to delete. Asking only origin made every ancestor of HEAD read
      // as merged (the fallback below is the CURRENT branch), so a bulk delete
      // was measured against a ref nobody chose.
      const US = "\x1f";
      const r = await ctx.process.run([
        "for-each-ref",
        `--format=%(refname:short)${US}%(symref:short)`,
        "refs/remotes/*/HEAD",
      ]);
      if (r.code === 0) {
        const rows = r.stdout
          .split("\n")
          .map((l) => l.split(US).map((x) => x.trim()))
          .filter(([n, s]) => n && s);
        // Prefer origin when it is there; take whatever exists otherwise.
        const [remote, symref] = rows.find(([n]) => n === "origin") ?? rows[0] ?? [];
        if (remote && symref) {
          const prefix = `${remote}/`;
          return symref.startsWith(prefix) ? symref.slice(prefix.length) : symref;
        }
      }
    } catch {
      /* fall through */
    }
    try {
      // The name under refs/heads/ — git's `--short` is "heads/x" beside a
      // tag "x", and this is compared with names and qualified as refs/heads/.
      return headBranchName(await ctx.refs.getHead());
    } catch {
      return undefined;
    }
  }

  /**
   * How far each local branch is ahead of and behind the local branch `base`
   * (a name under refs/heads/), keyed by each branch's FULL name.
   *
   * Asked for in its own `for-each-ref` because `%(ahead-behind:)` needs git
   * >= 2.41: an older git does not recognise the atom and fails the WHOLE read,
   * which would take the branch list down with it. Here a failure is just an
   * empty map, and the divergence bar does not render.
   */
  private async divergenceFrom(
    ctx: GitContext,
    base: string,
  ): Promise<Map<string, { ahead: number; behind: number }>> {
    const out = new Map<string, { ahead: number; behind: number }>();
    if (!safeArg(base)) return out;
    try {
      // Named US (unit separator), not the name the NUL-separated reader one
      // screen up uses: this file has both, a format argument interpolating the
      // shared name cannot be read as safe at a glance, and a NUL in argv makes
      // spawn THROW — a throw this function's catch would swallow whole. The
      // repo's scan flags that shape by name, and it is right to.
      const US = "\x1f";
      // Measured against the BRANCH, by its full name, and keyed by each
      // branch's full name. A bare "main" is a revision, and git resolves a
      // revision to refs/tags/ before refs/heads/: beside a tag called
      // "main" every branch's "merged" was measured against the TAG.
      const r = await ctx.process.run([
        "for-each-ref",
        `--format=%(refname)${US}%(ahead-behind:refs/heads/${base})`,
        "refs/heads",
      ]);
      if (r.code !== 0) return out;
      for (const line of r.stdout.split("\n")) {
        if (!line.trim()) continue;
        const [name, pair] = line.split(US);
        // git prints "<ahead> <behind>"; on an unsupported git the atom comes
        // back as the literal format string, which parses to NaN and is
        // dropped here rather than rendering as a bar of zero.
        const [a, b] = (pair ?? "").trim().split(/\s+/).map(Number);
        if (Number.isFinite(a) && Number.isFinite(b)) out.set(name, { ahead: a, behind: b });
      }
    } catch {
      /* an older git, or a bad base — no bar, no error */
    }
    return out;
  }

  /** One `for-each-ref` gives every local branch with upstream + ahead/behind. */
  async branchesList(): Promise<BranchInfo[]> {
    const ctx = this.ctx();
    if (!ctx) {
      return [];
    }
    const SEP = "\x1f";
    // Divergence from the DEFAULT branch, not just from the upstream. It
    // answers a different and more useful question — "how far is this from
    // main" — and `ahead === 0` against the default IS the definition of
    // merged, so one field buys the bar, the Merged state and "what is safe to
    // delete" at once.
    //
    // `%(ahead-behind:)` needs git >= 2.41. On an older git the atom is not
    // recognised and for-each-ref FAILS the whole read rather than returning a
    // blank column — which would take the branch list down with it — so it is
    // asked for separately and the result is optional.
    const base = await this.defaultBranch(ctx);
    // %(refname) rides beside the short name: the short one is for reading,
    // and it is "heads/release" the moment a tag shares the name — so a
    // checkout (or anything else that writes) goes by the full one. First, so
    // the free-text subject stays the last field.
    // %(upstream) beside %(upstream:short) for the same reason: the short one
    // is "remotes/origin/x" beside a local branch called "origin/x", and
    // everything that SPLITS an upstream into remote and branch goes by the
    // full one (upstreamRef).
    const fmt =
      `%(refname)${SEP}%(refname:short)${SEP}%(HEAD)${SEP}%(upstream:short)${SEP}%(upstream)${SEP}` +
      `%(upstream:track)${SEP}%(committerdate:unix)${SEP}%(authorname)${SEP}%(authoremail)${SEP}%(contents:subject)`;
    // No catch-and-return-[]: `for-each-ref` exits 0 with no output in a repo
    // that genuinely has no branches, so a non-zero exit means the read FAILED
    // and "No branches yet" would be a lie about a repo full of them.
    const r = await ctx.process.run([
      "for-each-ref",
      `--format=${fmt}`,
      "--sort=-committerdate",
      "refs/heads",
    ]);
    const out = mustSucceed(r, l10n.t("Couldn't list branches"));
    const divergence = base ? await this.divergenceFrom(ctx, base) : new Map();
    const branches: BranchInfo[] = [];
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      const [fullName, name, head, upstream, upstreamRef, track, date, authorName, authorEmail, subject] =
        line.split(SEP);
      const { ahead, behind, gone } = parseTrack(track ?? "");
      const vs = base ? divergence.get(fullName) : undefined;
      branches.push({
        ...(vs ? { aheadDefault: vs.ahead, behindDefault: vs.behind, merged: vs.ahead === 0 } : {}),
        // By the name under refs/heads/: beside a tag "main" git lists the
        // default branch as "heads/main", which never equalled "main".
        ...(base && branchNameOf(fullName) === base ? { isDefault: true } : {}),
        name,
        fullName,
        current: head === "*",
        upstream: upstream || undefined,
        ...(upstreamRef ? { upstreamRef } : {}),
        ahead,
        behind,
        ...(gone ? { gone: true } : {}),
        subject: subject ?? "",
        // %(authoremail) arrives wrapped in angle brackets.
        ...(authorName
          ? { tipAuthor: { name: authorName, email: (authorEmail ?? "").replace(/^<|>$/g, "") } }
          : {}),
        date: Number(date) || 0,
      });
    }
    return branches;
  }

  /** Recent commits reachable from one ref — the browsable history a peek card
   *  shows for a branch/remote/tag without loading the whole graph. */
  async refLog(req: { ref: string; maxCount?: number }): Promise<CompareCommit[]> {
    const ctx = this.ctx();
    if (!ctx || !safeArg(req.ref)) {
      return [];
    }
    const max = Math.min(Math.max(req.maxCount ?? 25, 1), 100);
    const out: CompareCommit[] = [];
    try {
      for await (const c of ctx.log.streamCommits({ revRange: req.ref, maxCount: max })) {
        out.push({
          sha: c.sha,
          shortSha: c.sha.slice(0, 7),
          subject: c.subject,
          author: c.author,
          date: c.authorDate,
        });
      }
    } catch {
      // An unknown/unborn ref is a state, not an error — the peek shows empty.
      return [];
    }
    return out;
  }

  async branchCreate(req: {
    name: string;
    checkout?: boolean;
    startPoint?: string;
    upstream?: string;
    stashFirst?: string;
  }): Promise<CommitActionResult> {
    if (!safeArg(req.name)) return unsafeRefResult();
    if (req.startPoint && !safeArg(req.startPoint)) return unsafeRefResult();
    if (req.upstream && !safeArg(req.upstream)) return unsafeRefResult();
    const made = await this.staged(async (ctx) =>
      // Switching to a new branch that starts somewhere else is a checkout,
      // refused like one over uncommitted work in its way — so it goes through
      // the same door (main/inTheWay.ts). At HEAD it changes no file, so
      // nothing of the user's can be in its way (its target is HEAD itself) —
      // but it is a switch all the same, and `git checkout -b` over a stopped
      // merge, cherry-pick or revert ENDS it: the door refuses it there, as
      // `git switch -c` does.
      req.checkout && req.startPoint
        ? stagedFrom(
            await applyForDoor(ctx, checkoutOp(["checkout", "-b", req.name, req.startPoint]), req.stashFirst),
          )
        : req.checkout
          ? stagedFrom(await applyForDoor(ctx, newBranchAtHead(req.name), req.stashFirst))
          : ctx.branches.create(req.name, req.startPoint),
    );
    // Best-effort: a branch that exists again but tracks nothing is still the
    // branch back, and failing the whole call over the tracking config would
    // turn a working undo into a failed one.
    if (made.ok && req.upstream) {
      const ctx = this.ctx();
      if (ctx) await ctx.branches.setUpstream(req.name, req.upstream);
    }
    return made;
  }
  /**
   * Who is behind each branch — see the ipc.ts contract.
   *
   * `git log <base>..<branch>` per branch, oldest-first so the FIRST line is
   * the branch's first unique commit: its author is the nearest thing git
   * records to "who created this branch". Bounded twice — at most 40 branches
   * walked, at most 200 commits read per branch — because this is a garnish on
   * a list, not an audit, and an unbounded walk of a long-lived branch is a
   * minute of disk. Failures per branch are skipped: one odd ref must not
   * blank everyone else's faces.
   */
  async branchesPeople(): Promise<
    Record<string, { creator: { name: string; email: string }; contributors: Array<{ name: string; email: string; count: number }> }>
  > {
    const ctx = this.ctx();
    if (!ctx) return {};
    const base = await this.defaultBranch(ctx);
    if (!base) return {};
    // Local heads AND remote branches — "who created the remote branch" is
    // the same question with the same answer. The remote HEAD pointer and the
    // default branch's own mirror are skipped (measuring main against main
    // yields nothing). The 40-branch cap is SPLIT between the namespaces:
    // for-each-ref lists refs/heads first, so on a repo with 40+ local
    // branches a shared cap starved every remote of its "created by" — the
    // exact fact the owner asked for on remote branches.
    const heads = await ctx.process.run([
      "for-each-ref",
      "--format=%(refname)\x1f%(refname:short)",
      "refs/heads",
      "refs/remotes",
    ]);
    if (heads.code !== 0) return {};
    const all = heads.stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [full, short] = l.split("\x1f");
        return { full, short };
      })
      .filter((r) => r.short && !/\/HEAD$/.test(r.short));
    const locals = all.filter((r) => r.full.startsWith("refs/heads/")).map((r) => r.short);
    const remotes = all.filter((r) => r.full.startsWith("refs/remotes/")).map((r) => r.short);
    const CAP = 40;
    const half = CAP / 2;
    // Each side gets half; whatever one side leaves unused, the other may take.
    const takeLocals = Math.min(locals.length, Math.max(half, CAP - remotes.length));
    const names = [
      ...locals.slice(0, takeLocals),
      ...remotes.slice(0, CAP - takeLocals),
    ];
    const US = "\x1f";
    const out: Record<string, { creator: { name: string; email: string }; contributors: Array<{ name: string; email: string; count: number }> }> = {};
    await Promise.all(
      names.map(async (name) => {
        // The base itself, and any remote mirror OF the base.
        if (name === base || name.endsWith(`/${base}`)) return;
        try {
          const r = await ctx.process.run([
            "log",
            "--reverse",
            `--format=%aN${US}%aE`,
            "--max-count=200",
            // The base BRANCH by its full name — a bare "main" is the tag
            // beside a tag of that name (see divergenceFrom). `name` is
            // %(refname:short), unambiguous by construction.
            `refs/heads/${base}..${name}`,
            "--",
          ]);
          if (r.code !== 0) return;
          const lines = r.stdout.split("\n").filter(Boolean);
          if (!lines.length) return; // nothing unique — merged, or base itself
          const byEmail = new Map<string, { name: string; email: string; count: number }>();
          for (const line of lines) {
            const [n, e] = line.split(US);
            const key = (e ?? "").toLowerCase();
            const held = byEmail.get(key);
            if (held) held.count++;
            else byEmail.set(key, { name: n ?? "", email: e ?? "", count: 1 });
          }
          const [firstName, firstEmail] = lines[0].split(US);
          out[name] = {
            creator: { name: firstName ?? "", email: firstEmail ?? "" },
            contributors: [...byEmail.values()].sort((a, b) => b.count - a.count),
          };
        } catch {
          /* one branch's failure is that branch's alone */
        }
      }),
    );
    return out;
  }

  async branchDelete(
    req: { fullName: string; force?: boolean },
  ): Promise<CommitActionResult & { was?: string; upstream?: string; notMerged?: boolean }> {
    // By FULL name — see the branch ops below. `git branch -d heads/release`
    // (the short name beside a tag "release") finds no branch at all.
    const name = localBranchOf(req.fullName);
    if (!name) return notABranch("delete");
    // Read the tip and the tracking config FIRST. After the delete both are
    // gone, and an undo that re-creates the branch at HEAD instead of where it
    // was is not an undo — it is a new branch wearing the old name.
    const ctx = this.ctx();
    let was: string | undefined;
    let upstream: string | undefined;
    if (ctx) {
      // Another worktree has it checked out: git refuses the delete, in its
      // own words. Say where instead.
      const elsewhere = await checkedOutElsewhere(ctx.process, req.fullName);
      if (elsewhere) {
        return {
          ok: false,
          changed: false,
          expected: true,
          message: checkedOutElsewhereMessage(name, elsewhere, "delete", !existsSync(elsewhere)),
        };
      }
      const tip = await ctx.process.run(["rev-parse", "--verify", req.fullName]);
      if (tip.code === 0) was = tip.stdout.trim() || undefined;
      const up = await ctx.branches.upstreamOf(name);
      if (up) upstream = `${up.remote}/${up.branch}`;
    }
    const r = await this.staged((c) => c.branches.delete(name, { force: req.force }));
    if (r.ok) return { ...r, was, upstream };
    // `git branch -d` refuses a branch with commits its upstream — or HEAD,
    // when it tracks nothing that still exists — does not have. That is the
    // question the Branches view asks next ("Force-delete branch?"), not a
    // failure: it went to the crash tracker as "Delete branch" (crash report
    // 37), and with a git that does not speak English the question was never
    // asked, because the view looked for git's English words. Asked of git
    // the way git decides it, so the answer does not depend on the language.
    if (!req.force && ctx && was && (await this.notMergedForDelete(ctx, req.fullName, was))) {
      return { ...r, expected: true, notMerged: true };
    }
    return r;
  }

  /**
   * Whether `git branch -d` would refuse `fullName` (at `tip`) as not merged:
   * the tip is not in its upstream's history, or — with no upstream that still
   * resolves — not in HEAD's. git's own rule (branch_merged in builtin/branch.c).
   */
  private async notMergedForDelete(ctx: GitContext, fullName: string, tip: string): Promise<boolean> {
    const up = await ctx.process.run(["for-each-ref", "--format=%(upstream)", fullName]);
    const tracked = up.code === 0 ? up.stdout.trim() : "";
    let reference = "HEAD";
    if (tracked) {
      const there = await ctx.process.run(["rev-parse", "--verify", "--quiet", `${tracked}^{commit}`]);
      if (there.code === 0) reference = tracked;
    }
    const merged = await ctx.process.run(["merge-base", "--is-ancestor", tip, reference]);
    return merged.code === 1;
  }

  /**
   * Check out a ref that sits on a commit, rather than the commit itself
   * (issues #12/#19). The extension has offered this since 1.5.0; the app only
   * ever offered a detaching checkout, so landing on a branch tip meant either a
   * detached HEAD or a trip to the Branches view.
   *
   * The remote case reuses the extension's planner from git-service verbatim, so
   * "check out origin/x" means the same thing in both products: switch to a local
   * x if it exists, otherwise create it tracking the remote.
   */
  /**
   * Was this git failure explained by the repo still having unresolved conflicts?
   *
   * Then it is a state the user is in, not a defect: the message is worth showing
   * and the crash report is not (gitstudio-reports#9). Deliberately keyed on the
   * unmerged index and NOT on the operation markers — an empty cherry-pick leaves
   * a marker with zero unmerged files, and that report is one we want.
   */
  private async conflictExplains(ctx: GitContext): Promise<string | undefined> {
    try {
      const n = await ctx.conflict.unmergedCount();
      // In the stopped operation's own words: a rebase or a pick CONTINUES.
      return n > 0 ? unresolvedConflictsMessage(n, await stoppedIn(ctx.process)) : undefined;
    } catch {
      return undefined;
    }
  }

  private async checkoutRef(
    ctx: GitContext,
    req: CommitActionRequest,
  ): Promise<CommitActionResult> {
    const name = req.name;
    // A branch whose NAME starts with "-" is refused — git would read it as an
    // option, and `git checkout -f` throws away every uncommitted change. It
    // was refused as "That value isn't a valid git reference", about a branch
    // the list had just shown. Say what is true, and hand the renderer what it
    // needs to offer the rename (by the FULL name) that fixes it.
    const refusal = req.fullName !== undefined && safePath(req.fullName) ? optionLikeCheckout(req.fullName) : undefined;
    if (refusal && req.fullName) {
      return {
        ok: false,
        changed: false,
        expected: true,
        message: refusal.message,
        optionLike: { fullName: req.fullName, name: refusal.name, local: refusal.local },
      };
    }
    if (!name || !safeArg(name)) {
      return unsafeRefResult();
    }
    if (req.fullName !== undefined && !safeArg(req.fullName)) {
      return unsafeRefResult();
    }
    // By the FULL name, from every door. The planner reads the namespace and
    // checks a branch out by its name under refs/heads/, where `name` — git's
    // short form — is "heads/release" beside a tag of that name, and
    // `git checkout heads/release` DETACHES at the branch tip while reporting
    // success. The Branches view, the branch switcher and the ref page used to
    // send the short name alone and take exactly that path; a request without
    // a full name is refused now rather than guessed at, so a door that forgets
    // it fails loudly instead of detaching quietly.
    if (req.fullName === undefined) {
      return {
        ok: false,
        changed: false,
        message: l10n.t("Couldn't tell which {0} to check out — refresh and try again.", name),
      };
    }
    const fullName = req.fullName;
    return this.serialize(async () => {
      const plan = await planRefCheckout(ctx.process, fullName);
      if (!plan) {
        return unsafeRefResult();
      }
      // The branch it lands on is checked out in another worktree: git
      // refuses ("already used by worktree at …"). Say where instead.
      const elsewhere = plan.branch ? await checkedOutElsewhere(ctx.process, plan.branch) : undefined;
      if (plan.branch && elsewhere) {
        return {
          ok: false,
          changed: false,
          expected: true,
          message: checkedOutElsewhereMessage(refShortName(plan.branch), elsewhere, "checkout", !existsSync(elsewhere)),
        };
      }
      // Through the one door for commit-applying commands: a switch refused
      // over uncommitted work in its way answers which files, `expected`, and
      // the renderer offers Stash & Retry.
      const applied = await applyForDoor(ctx, checkoutOp(plan.args), req.stashFirst);
      if ("answer" in applied) return applied.answer;
      const r = applied.result;
      const withNote = applied.stashNote ? { stashNote: applied.stashNote } : {};
      if (r.code === 0) {
        return { ok: true, changed: true, ...withNote };
      }
      const stderr = r.stderr.trim();
      const conflicts = await this.conflictExplains(ctx);
      if (conflicts) {
        return { ok: false, changed: false, expected: true, message: conflicts, ...withNote };
      }
      return {
        ok: false,
        changed: false,
        message: stderr || r.stdout.trim() || l10n.t("The checkout failed."),
        ...(declinedOnStdout(r.stdout, stderr) ? { expected: true } : {}),
        ...withNote,
      };
    });
  }

  private async revCount(ctx: GitContext, range: string): Promise<number> {
    try {
      const r = await ctx.process.run(["rev-list", "--count", range]);
      return Number(r.stdout.trim()) || 0;
    } catch {
      return 0;
    }
  }

  /**
   * Serialize working-tree / index / ref mutations. A fast double-action (a
   * double-clicked Stage, or a checkout fired while a stage is mid-flight) would
   * otherwise run two `git` processes against the same index at once and hit
   * `index.lock`, or leave a half-applied state. Every mutation runs through this
   * single chain; reads stay concurrent.
   */
  /**
   * One chain PER REPOSITORY (issue #32). The index a mutation protects belongs
   * to one repository, and with tabs a single chain meant a thirty-second push
   * in one tab held every commit, stage and checkout in every other tab behind
   * it, for no reason git has.
   */
  private readonly mutationChains = new Map<string, Promise<unknown>>();
  private serialize<T>(op: () => Promise<T>): Promise<T> {
    // Every mutation can move git's state, so the cached conflict state goes —
    // both when it starts and when it ends (a read that raced the mutation
    // must not be served after it).
    this.invalidateConflictState();
    const run = async (): Promise<T> => {
      try {
        return await op();
      } finally {
        this.invalidateConflictState();
      }
    };
    const key = this.ctx()?.root ?? "";
    const chain = this.mutationChains.get(key) ?? Promise.resolve();
    const result = chain.then(run, run);
    // Keep the chain alive whatever this op does; swallow on the chain copy so a
    // failed mutation can't surface as an unhandled rejection (the caller still
    // receives the real outcome via `result`).
    this.mutationChains.set(
      key,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  /**
   * Run a working-tree mutation, mapping the git-service result to the IPC shape.
   *
   * Falls back to STDOUT when stderr is empty, which is the only reason a failed
   * mutation ever reached the renderer with nothing to say. A handful of git
   * commands report a refusal on stdout — reverting something already reverted,
   * `rebase --continue` with conflicts still unresolved, `commit --no-edit`
   * finishing a merge that is not ready — and every one of those produced a blank
   * toast, because `"" ?? fallback` is `""`.
   *
   * And when the message came ONLY from stdout, it is marked `expected`. That is
   * the honest reading: git exiting non-zero while writing nothing to stderr is
   * git DECLINING to do something, not GitStudio failing at it — a state of the
   * user's repo. Without this, teaching these paths to speak would have turned
   * every "nothing to do" into a crash report, which is exactly the trap the
   * commit fix fell into first. A failure with NOTHING on either stream is not
   * that — git always says why it declines — so it is reported, under the plain
   * "The operation failed." (see declinedOnStdout).
   */
  private async staged(
    op: (
      ctx: GitContext,
    ) => Promise<{
      ok?: boolean;
      code?: number;
      stderr?: string;
      stdout?: string;
      /** A message the OP composed. It knows more than stderr does. */
      message?: string;
      changed?: boolean;
      expected?: boolean;
      /** Carried through untouched — see applyForDoor. */
      inTheWay?: CommitActionResult["inTheWay"];
      stashNote?: string;
      stashKept?: true;
    }>,
  ): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) {
      return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    }
    return this.serialize(async () => {
      try {
        const r = await op(ctx);
        const ok = r.ok ?? r.code === 0;
        if (ok) {
          return {
            ok,
            changed: true,
            ...(r.stashNote ? { stashNote: r.stashNote } : {}),
            ...(r.stashKept ? { stashKept: true as const } : {}),
          };
        }
        const stderr = r.stderr?.trim() ?? "";
        const stdout = r.stdout?.trim() ?? "";
        // An op's OWN message wins. stageAll composes one naming the files it
        // held back; replacing it with "The operation failed." threw away the
        // only part the user could act on.
        if (r.message) {
          return {
            ok: false,
            changed: r.changed ?? false,
            message: r.message,
            ...(r.expected ? { expected: true } : {}),
            ...(r.inTheWay ? { inTheWay: r.inTheWay } : {}),
            ...(r.stashNote ? { stashNote: r.stashNote } : {}),
          };
        }
        const both = `${stdout}\n${stderr}`;
        // git explains some ordinary situations on STDERR, and the IPC wrapper
        // crash-reports any ok:false result carrying a message that is not
        // marked expected. "The previous cherry-pick is now empty" is the
        // commonest of them — picking something already on the branch — and it
        // filed a report on every press of a button the app itself had enabled.
        //
        // Matching on English strings is the wrong mechanism for that, and it
        // proved it: `git am --continue` stopping on the next patch of a series
        // — the most ordinary outcome there is — matched none of these
        // wordings and was reported as a crash. Callers that KNOW their failure
        // is always a condition say so with `expected`, and the strings stay
        // only as a fallback for the callers that do not.
        const ordinary =
          r.expected === true ||
          /is now empty|nothing to commit|no changes .* patch already applied/i.test(both);
        return {
          ok: false,
          changed: r.changed ?? false,
          // BOTH streams, stdout first. git splits one explanation across them
          // — `am --continue` puts "error: Failed to merge in the changes." on
          // stderr and the file it stopped on, plus what to do next, on stdout
          // — and showing only stderr threw away the half that helps.
          message: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || l10n.t("The operation failed."),
          ...(ordinary || declinedOnStdout(stdout, stderr) ? { expected: true } : {}),
          ...(r.stashNote ? { stashNote: r.stashNote } : {}),
        };
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  // ── Commit actions (graph context menu) ─────────────────────────────────────

  /**
   * Runs a git action against a commit via `ctx.process.run`. Destructive ops
   * (reset --hard) are still confirm-gated in the renderer before this fires.
   */
  async commitAction(req: CommitActionRequest): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) {
      return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    }
    if (req.action !== "copy-sha" && !safeArg(req.sha)) {
      return unsafeRefResult();
    }
    if ((req.action === "branch" || req.action === "tag") && !safeArg(req.name)) {
      return unsafeRefResult();
    }
    if (req.action === "checkout-ref") {
      return this.checkoutRef(ctx, req);
    }
    // Several commits in one cherry-pick or revert (issue #32).
    if ((req.action === "cherry-pick" || req.action === "revert") && Array.isArray(req.shas) && req.shas.length > 1) {
      return this.applyMany(ctx, req.action, req);
    }
    const refused = await commitActionRefusal(ctx, req);
    if (refused) {
      return refused;
    }
    const args = actionArgs(req);
    if (!args) {
      // copy-sha is handled entirely in the renderer; nothing to run here.
      return { ok: true, changed: false };
    }
    return this.serialize(async () => {
      try {
        // Checkout, cherry-pick and revert go through the one door for
        // commit-applying commands (main/inTheWay.ts). Report #18 was a revert
        // refused over the user's uncommitted edit, filed as a crash with git's
        // "would be overwritten by merge" text; refused like that, these now
        // answer which files are in the way, `expected`, and the renderer
        // offers Stash & Retry. The rest (branch, tag, reset) run as before.
        const op = applyOpFor(req, args);
        let note: string | undefined;
        let result: { code: number; stdout: string; stderr: string };
        if (op) {
          const applied = await applyForDoor(ctx, op, req.stashFirst);
          if ("answer" in applied) return applied.answer;
          result = applied.result;
          note = applied.stashNote;
        } else {
          result = await ctx.process.run(args);
        }
        const withNote = note ? { stashNote: note } : {};
        if (result.code !== 0) {
          // Same stdout fallback and same `expected` rule as staged(): reverting
          // a commit that is already reverted exits non-zero with stderr EMPTY
          // and "nothing to commit, working tree clean" on stdout, which used to
          // arrive as a blank toast. It is git declining, not us failing — but
          // only when stdout says so; silence on both is reported.
          const stderr = result.stderr.trim();
          const stdout = result.stdout.trim();
          const conflicts = await this.conflictExplains(ctx);
          if (conflicts) {
            return { ok: false, changed: !!note, expected: true, message: conflicts, ...withNote };
          }
          // Paused, not failed: the pick or revert stopped to ask the user,
          // with nothing unmerged — most often a commit already on this
          // branch ("The previous cherry-pick is now empty…"), which filed a
          // crash report on every press (report #94). Read from git's own
          // state, never its words: the door refuses these over any stop that
          // is not a rebase's, so a stopped pick here is the one this ran.
          // staged() matched the sentence, and this path never went through it.
          if (op && (op.kind === "cherry-pick" || op.kind === "revert") && (await stoppedIn(ctx.process))?.operation === op.kind) {
            return {
              ok: false,
              changed: true,
              expected: true,
              message: stderr || stdout || l10n.t("The operation failed."),
              ...withNote,
            };
          }
          return {
            ok: false,
            changed: false,
            message: stderr || stdout || l10n.t("The operation failed."),
            ...(declinedOnStdout(stdout, stderr) ? { expected: true } : {}),
            ...withNote,
          };
        }
        return { ok: true, changed: true, ...withNote };
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  /**
   * Cherry-pick or revert SEVERAL commits (issue #32): one git command over
   * all of them, in the order git says — oldest first for a pick, newest
   * first for a revert — through the one door for commit-applying commands,
   * which asks about uncommitted changes in the way of ANY of them before git
   * starts. A merge among them is refused (it needs a side chosen, one at a
   * time). A run git stopped part-way (a conflict, an emptied commit) answers
   * `stopped` for Changes' Continue / Skip / Abort; one that finished answers
   * the two tips its Undo moves between.
   */
  private async applyMany(
    ctx: GitContext,
    verb: "cherry-pick" | "revert",
    req: CommitActionRequest,
  ): Promise<CommitActionResult> {
    const shas = selectedCommits(req.shas);
    if (shas.length < 2) return unsafeRefResult();
    return this.serialize(async () => {
      try {
        const [merges, ordered] = await Promise.all([
          mergesAmong(ctx.process, shas),
          orderCommits(ctx.process, shas, verb === "cherry-pick" ? "oldest-first" : "newest-first"),
        ]);
        if (!merges || !ordered) {
          return {
            ok: false,
            changed: false,
            expected: true,
            message: l10n.t("Those commits could not be read any more — refresh the graph and try again."),
          };
        }
        if (merges.length > 0) {
          return {
            ok: false,
            changed: false,
            expected: true,
            message: `${merges[0].slice(0, 7)} is a merge commit — ${verb} it on its own, where you can choose which side to keep.`,
          };
        }
        const head = async (): Promise<string> =>
          (await ctx.process.run(["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
        const before = await head();
        // The branch the run moves, by full name (null: HEAD detached) — its
        // Undo puts THAT branch back, not whichever HEAD is on by then: a
        // branch made and checked out at the new tip shares HEAD's commit.
        const branch = await headBranch(ctx.process);
        const op: ApplyOp = { kind: verb, commit: ordered[0], commits: ordered, args: applyManyArgs(verb, ordered) };
        const applied = await applyForDoor(ctx, op, req.stashFirst);
        if ("answer" in applied) return applied.answer;
        const withNote = applied.stashNote ? { stashNote: applied.stashNote } : {};
        const { code, stdout, stderr } = applied.result;
        if (code === 0) {
          const after = await head();
          return { ok: true, changed: true, ...(before && after ? { before, after, branch } : {}), ...withNote };
        }
        const stop = await stoppedIn(ctx.process);
        if (stop?.operation === verb) {
          // Neutral: nothing failed. The run waits on the user in Changes.
          return {
            ok: false,
            changed: true,
            expected: true,
            paused: true,
            message: applyManyMessage(verb, ordered.length, "stopped"),
            ...withNote,
          };
        }
        return {
          ok: false,
          changed: false,
          message: stderr.trim() || stdout.trim() || l10n.t("The operation failed."),
          ...(declinedOnStdout(stdout.trim(), stderr.trim()) ? { expected: true } : {}),
          ...withNote,
        };
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  // ── Branch ops (merge / rebase / rename / upstream) ─────────────────────────

  // Every branch op below takes the branch by its FULL name (issue #30's
  // follow-up), and refuses a request without one — the same contract as
  // checkout-ref: a door that forgets it fails loudly instead of acting on
  // the wrong ref. The renderer used to send `%(refname:short)`, which beside
  // a tag of the same name is "heads/release": `git branch -m/-d` find no
  // such branch, `git merge` recorded "Merge branch 'heads/release'", and a
  // bare "release" would have been the TAG.
  //
  // Merge and rebase run through the one door for commit-applying commands
  // (main/inTheWay.ts): refused over the user's uncommitted work, they answer
  // which files are in the way, `expected`, and the renderer offers Stash &
  // Retry — they used to answer git's "would be overwritten by merge" /
  // "cannot rebase: You have unstaged changes" in red, and file it.

  async branchMerge(req: { fullName: string; noFf?: boolean; stashFirst?: string }): Promise<CommitActionResult> {
    // A tag merges too (issue #141), as in the extension: git names it
    // itself ("Merge tag 'v1'"), with the tag's message for an annotated one.
    if (!isFullRef(req.fullName, ["heads", "remotes", "tags"])) return notABranch("merge");
    const fullName = req.fullName;
    return this.staged(async (ctx) => {
      // The argv BranchOps.merge runs — which records "Merge branch
      // 'release'" for a full name.
      const args = await ctx.branches.mergeArgs(fullName, { noFf: req.noFf });
      return stagedFrom(
        await applyForDoor(ctx, { kind: "merge", target: fullName, noFf: req.noFf, args }, req.stashFirst),
      );
    });
  }

  async branchRebase(req: { fullName: string; stashFirst?: string }): Promise<CommitActionResult> {
    if (!isFullRef(req.fullName, ["heads", "remotes", "tags"])) return notABranch("rebase onto");
    const onto = req.fullName;
    return this.staged(async (ctx) =>
      // The argv BranchOps.rebaseOnto runs.
      stagedFrom(await applyForDoor(ctx, { kind: "rebase", onto, args: ["rebase", onto] }, req.stashFirst)),
    );
  }

  async branchRename(req: { fullName: string; to: string }): Promise<CommitActionResult> {
    const from = localBranchOf(req.fullName);
    if (!from) return notABranch("rename");
    // `to` is a NEW name, typed: one that starts with "-" is still refused.
    // `from` may be one (a branch update-ref made) — BranchOps puts it after
    // `--`, and renaming such a branch away is exactly what a refused
    // checkout offers (see checkoutRef).
    if (!safeArg(req.to)) return unsafeRefResult();
    return this.staged((ctx) => ctx.branches.rename(from, req.to));
  }

  async branchSetUpstream(req: { fullName: string; upstream: string }): Promise<CommitActionResult> {
    const name = localBranchOf(req.fullName);
    if (!name) return notABranch("set the upstream of");
    if (!safeArg(req.upstream)) return unsafeRefResult();
    return this.staged(async (ctx) => {
      // `--set-upstream-to` only takes a ref this repository already HAS. Set
      // upstream… is a typed name ("origin/<branch>" is the prompt's hint), and
      // the branch someone means is very often one that exists on the remote
      // and has not been fetched yet — a colleague just pushed it. git refused
      // that with "fatal: the requested upstream branch '…' does not exist" and
      // six lines of hints, in red, and the crash tracker filed it as "Branch
      // setUpstream". git's own hint is the fix: fetch it first. So a name
      // that resolves to nothing here, but reads as <remote>/<branch> for a
      // remote this repository has, is fetched into its remote-tracking ref
      // (fetchPrBranch: the one ref git's own fetch keeps for it) and then set
      // — and one the remote does not have either is said as that, expected.
      const known = await ctx.process.run(["rev-parse", "--verify", "--quiet", `${req.upstream}^{commit}`]);
      if (known.code !== 0) {
        const refused = await this.fetchUpstreamFirst(ctx, req.upstream);
        if (refused) return refused;
      }
      return ctx.branches.setUpstream(name, req.upstream);
    });
  }

  /**
   * Fetch `<remote>/<branch>` (or `refs/remotes/<remote>/<branch>`) so it can
   * be set as an upstream — undefined once it is here, or the answer to give
   * when it cannot be. The remote is matched against the repository's own,
   * LONGEST first: a remote may have a slash in its name ("team/eu"), and so
   * may a branch ("feature/x"), so splitting on the first slash guesses.
   */
  private async fetchUpstreamFirst(
    ctx: GitContext,
    upstream: string,
  ): Promise<{ ok: false; changed: false; expected?: true; message: string } | undefined> {
    const spelled = upstream.startsWith("refs/remotes/") ? upstream.slice("refs/remotes/".length) : upstream;
    const remotes = (await ctx.remotes.list()).map((r) => r.name).sort((a, b) => b.length - a.length);
    const remote = remotes.find((r) => spelled.startsWith(`${r}/`) && spelled.length > r.length + 1);
    if (!remote) {
      return {
        ok: false,
        changed: false,
        expected: true,
        message: l10n.t(
          "There is no remote branch called {0}. Name one as remote/branch — origin/main, for example.",
          upstream,
        ),
      };
    }
    const branch = spelled.slice(remote.length + 1);
    // A remote name git takes but fetchPrBranch's stricter rule does not:
    // nothing to guess about, so git answers as it did before.
    if (!isSafeRemoteName(remote)) return undefined;
    // The branch half is TYPED, so a name git would never take is the user's
    // input, not our defect — said before anything runs.
    if (!isSafeBranchName(branch)) {
      return { ok: false, changed: false, expected: true, message: l10n.t("\"{0}\" isn't a branch name git takes.", branch) };
    }
    const fetched = await fetchPrBranch(ctx.process, { remote, headRef: branch });
    if ("sha" in fetched) return undefined;
    if (fetched.gone) {
      return {
        ok: false,
        changed: false,
        expected: true,
        message: l10n.t(
          "{0} has no branch called '{1}'. Push the branch to publish it there, or pick a branch {0} has.",
          remote,
          branch,
        ),
      };
    }
    // The fetch itself failed — the network, credentials, a name git would not
    // take. git's words, reported as any fetch's are (remoteOutcome decides).
    return { ok: false, changed: false, message: fetched.error };
  }

  async branchDeleteRemote(
    req: { remote: string; name: string },
  ): Promise<CommitActionResult & { was?: string }> {
    if (!safeArg(req.remote) || !safeArg(req.name)) return unsafeRefResult();
    // The remote-tracking ref is the local record of where that branch was,
    // and the delete removes it too — so read it first or there is nothing to
    // push back.
    const ctx = this.ctx();
    let was: string | undefined;
    if (ctx) {
      const r = await ctx.process.run([
        "rev-parse",
        "--verify",
        `refs/remotes/${req.remote}/${req.name}`,
      ]);
      if (r.code === 0) was = r.stdout.trim() || undefined;
    }
    const out = await this.staged((c) => c.branches.deleteRemoteBranch(req.remote, req.name));
    return out.ok ? { ...out, was } : out;
  }

  /**
   * Push a deleted remote branch back to where it was.
   *
   * Not a force push: `refs/heads/<name>` is expected to be absent, so this is
   * a create. If somebody has re-made the branch in the meantime the push is
   * refused by the remote rather than overwriting their work, and that refusal
   * is reported as-is.
   */
  async branchRestoreRemote(req: {
    remote: string;
    name: string;
    sha: string;
  }): Promise<CommitActionResult> {
    if (!safeArg(req.remote) || !safeArg(req.name) || !safeArg(req.sha)) return unsafeRefResult();
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository is open.") };
    // `--force-with-lease=<ref>:` with an EMPTY expected value means "only if
    // that ref does not exist". Without it this is an ordinary push, and an
    // ordinary push to a branch somebody has re-made in the meantime is a
    // fast-forward whenever the old tip happens to be an ancestor of theirs —
    // so the undo silently moved another person's branch. Tested.
    const r = await ctx.process.run([
      "push",
      `--force-with-lease=refs/heads/${req.name}:`,
      req.remote,
      `${req.sha}:refs/heads/${req.name}`,
    ]);
    return r.code === 0
      ? { ok: true, changed: true }
      : {
          ok: false,
          changed: false,
          expected: true,
          message: r.stderr.trim() || l10n.t("Couldn't push {0} back to {1}.", req.name, req.remote),
        };
  }

  // ── In-progress operation state + abort/continue ────────────────────────────

  async opState(): Promise<GitOpState> {
    const ctx = this.ctx();
    const empty: GitOpState = {
      merging: false,
      rebasing: false,
      cherryPicking: false,
      reverting: false,
      amApplying: false,
      conflicts: 0,
      nothingToCommit: false,
      kind: null,
      canContinue: false,
      canSkip: false,
    };
    if (!ctx) return empty;
    // A thin adapter over the shared OperationProvider: the capability table
    // this method used to own (which operation, what Continue and Skip can do)
    // is decided THERE now, once, for the desktop and both extensions — with
    // the same rules it had here (see OperationProvider.inspect and the state
    // table in packages/git-service/test/operationControl.test.ts), plus the
    // gates it lacked: staged conflict markers, and the unstaged change
    // `rebase --continue` refuses with a misleading message.
    //
    // The IPC shape is unchanged, byte for byte: the raw marker booleans are
    // still the raw files, and `kind` keeps its five values — a
    // `--rebase-merges` merge step is a "rebase" (only rebase verbs end it),
    // and a stash re-apply is no operation at all to the banner.
    let ins;
    try {
      ins = await ctx.operation.inspect();
    } catch {
      return empty;
    }
    const m = ins.markers;
    const v = ins.view;
    const kind: GitOpState["kind"] =
      v.kind === "rebase" || v.kind === "rebase-merge-step"
        ? "rebase"
        : v.kind === "am" || v.kind === "cherry-pick" || v.kind === "revert" || v.kind === "merge"
          ? v.kind
          : null;
    const conflicts = ins.unmerged.length;
    return {
      merging: m.mergeHead,
      // `git am` shares rebase-apply/ — git marks it `applying`.
      rebasing: m.rebaseMerge || (m.rebaseApply && !m.applying),
      amApplying: m.rebaseApply && m.applying,
      cherryPicking: m.cherryPickHead,
      reverting: m.revertHead,
      conflicts,
      kind,
      // Both false when nothing is stopped — a field that is wrong in a state
      // nobody reads is a field the next caller will trust.
      canContinue: kind !== null && v.canContinue,
      canSkip: kind !== null && v.canSkip,
      // The raw fact ("the index equals HEAD"), asked only while stopped.
      nothingToCommit: kind !== null && conflicts === 0 && ins.indexMatchesHead,
    };
  }

  /**
   * `alwaysExpected` keeps a command's failures OUT OF THE CRASH REPORTS, and
   * does nothing else.
   *
   * The sequencer's continue and skip verbs fail routinely — "stopped on the
   * next patch", "nothing to do" — and the classifier's fallback is matching
   * git's English on stderr, which matched no `git am` wording at all and filed
   * a report on every press. But the flag is per-CALLER, so it cannot tell that
   * routine failure from "I could not take the index lock", and it must not be
   * read as "this was fine": the banner shows every failure in red regardless,
   * because in all of these cases the operation did not finish.
   */
  private runResult(args: string[], opts?: { alwaysExpected?: boolean }): Promise<CommitActionResult> {
    return this.staged(async (ctx) => {
      const r = await ctx.process.run(args);
      // stdout matters here: rebase --continue with unresolved conflicts, and
      // merge-continue's `commit --no-edit`, both explain themselves there.
      return {
        ok: r.code === 0,
        code: r.code,
        stderr: r.stderr,
        stdout: r.stdout,
        ...(opts?.alwaysExpected ? { expected: true } : {}),
      };
    });
  }

  /** Is a `git am` stopped mid-series? The provider tells an am from a rebase
   *  by git's own `applying` marker inside the shared `rebase-apply/`, found
   *  through --git-path (so a linked worktree's is found too). */
  private async amInProgress(): Promise<boolean> {
    const ctx = this.ctx();
    if (!ctx) return false;
    return (await ctx.operation.detect().catch(() => ({ kind: "none" }))).kind === "am";
  }
  /**
   * Finishing, and abandoning, a part-applied patch series.
   *
   * `--continue` takes no `--no-edit`: it reuses the patch's own message and
   * author, which is the whole reason a plain commit is the wrong way out.
   *
   * `--abort` is the destructive one. It rewinds to where the series started,
   * discarding patches it already applied — and when HEAD has moved since, git
   * declines to rewind, prints "Not rewinding to ORIG_HEAD" and still exits 0.
   * Reporting that as "Done." would be a lie about the repository's state, so
   * the warning is passed back as the result's message.
   */
  /**
   * Drop the patch git is stuck on and carry on with the rest of the series.
   *
   * The banner offered Continue and Abandon and nothing between them, so a
   * patch that simply would not apply left "finish it" (which git refuses) and
   * "throw the whole series away" as the only choices — while git's own advice
   * on that screen is `git am --skip`.
   */
  amSkip(): Promise<CommitActionResult> {
    return this.runResult(["am", "--skip"], { alwaysExpected: true });
  }
  amContinue(): Promise<CommitActionResult> {
    return this.runResult(["am", "--continue"], { alwaysExpected: true });
  }
  async amAbort(): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    const r = await ctx.process.run(["am", "--abort"]);
    if (r.code !== 0) {
      return { ok: false, changed: false, message: r.stderr.trim() || `git am --abort failed (${r.code}).` };
    }
    const warned = /not rewinding to orig_head/i.test(`${r.stdout}\n${r.stderr}`);
    return {
      ok: true,
      changed: true,
      ...(warned
        ? {
            message: l10n.t(
              "The patch series was abandoned, but HEAD had moved since it started, so git left it where it is rather than rewinding. Check the log before carrying on.",
            ),
          }
        : {}),
    };
  }
  mergeAbort(): Promise<CommitActionResult> {
    return this.runResult(["merge", "--abort"]);
  }
  /**
   * `--cleanup=strip`: a plain `commit --no-edit` keeps git's "# Conflicts:"
   * block in the merge commit's message (git-semantics continue.out: "Merge
   * branch 'test'||# Conflicts:|#	f.txt"). `merge --continue` is not the
   * answer either — it takes no arguments, and an inherited GIT_EDITOR beats
   * `-c core.editor`. Same command as OperationProvider.continue for a merge.
   */
  mergeContinue(): Promise<CommitActionResult> {
    return this.runResult(["commit", "--no-edit", "--cleanup=strip"]);
  }
  /**
   * Cherry-pick and revert abort and continue THEMSELVES.
   *
   * The banner names four operations and then collapsed them into two
   * channels, so a stopped cherry-pick or revert was aborted with
   * `git merge --abort` — which fails outright, because MERGE_HEAD does not
   * exist. The banner correctly said "cherry-pick in progress" and its only
   * way out did nothing.
   */
  cherryPickAbort(): Promise<CommitActionResult> {
    return this.runResult(["cherry-pick", "--abort"]);
  }
  cherryPickContinue(): Promise<CommitActionResult> {
    return this.runResult(["cherry-pick", "--continue", "--no-edit"], { alwaysExpected: true });
  }
  /**
   * Skipping the stopped commit. This is git's own answer to "the previous
   * cherry-pick is now empty", and it was the one way out the banner never
   * offered.
   */
  cherryPickSkip(): Promise<CommitActionResult> {
    return this.runResult(["cherry-pick", "--skip"], { alwaysExpected: true });
  }
  revertSkip(): Promise<CommitActionResult> {
    return this.runResult(["revert", "--skip"], { alwaysExpected: true });
  }
  revertAbort(): Promise<CommitActionResult> {
    return this.runResult(["revert", "--abort"]);
  }
  revertContinue(): Promise<CommitActionResult> {
    return this.runResult(["revert", "--continue", "--no-edit"], { alwaysExpected: true });
  }
  /**
   * Continue / skip through the RUNNER, not `-c core.editor=true`.
   *
   * A no-op editor discards every reword message queued for the commits AFTER
   * the one that stopped — the plan the user composed, applied silently and
   * only in part, reported as "Rebase continued." The runner re-installs the
   * queue (keyed by sha, so it can only ever apply to this rebase).
   */
  rebaseContinue(): Promise<CommitActionResult> {
    return this.resumeRebase((root, o) => continueRebase(root, o));
  }
  rebaseSkip(): Promise<CommitActionResult> {
    return this.resumeRebase((root, o) => skipRebase(root, o));
  }

  private async resumeRebase(
    run: (root: string, opts: ReturnType<RepoStore["runnerOptions"]>) => Promise<RebaseOutcome>,
  ): Promise<CommitActionResult> {
    const root = this.repos.current()?.root;
    if (!root) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    return this.serialize(async () => {
      try {
        // The runner spawns git itself, so it has to be told which git and
        // where to report — otherwise these commands vanish from the Output tab
        // and fall back to a bare "git" on PATH.
        const out = await run(root, this.repos.runnerOptions());
        if (out.status === "done") return { ok: true, changed: true };
        // A stop is not a failure — the rebase is still live and the view says
        // so. `expected` keeps it out of the crash reporter. So does a
        // refusal the runner marks expected: a Continue or Skip pressed after
        // the rebase ended elsewhere (`gone`) is a stale banner, not a defect,
        // and `changed` has the views read the state again.
        return {
          ok: false,
          changed: true,
          expected: out.status === "stopped" || (out.status === "failed" && !!out.expected),
          message: out.message ?? (out.status === "stopped" ? l10n.t("Rebase paused.") : l10n.t("Rebase failed.")),
        };
      } catch (err) {
        return { ok: false, changed: false, message: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  // ── Tags (the Branches view's create / delete / push) ───────────────────────
  //
  // `TagOps` has had `delete` and `push` since it was written; neither had an
  // IPC channel, so the app could CREATE a tag it could then never remove or
  // publish. A verb you can only do in one direction is not a feature.

  tagCreate(req: { name: string; ref?: string; message?: string }): Promise<CommitActionResult> {
    if (!safeArg(req.name)) return Promise.resolve(unsafeRefResult());
    if (req.ref && !safeArg(req.ref)) return Promise.resolve(unsafeRefResult());
    return this.staged((ctx) =>
      ctx.tags.create(req.name, {
        ref: req.ref,
        message: req.message,
        annotated: req.message !== undefined && req.message.length > 0,
      }),
    );
  }

  /** `git tag -d <name>` — local only; the remote copy outlives it. */
  async tagDelete(name: string): Promise<CommitActionResult & { was?: string }> {
    if (!safeArg(name)) return unsafeRefResult();
    // What the ref points AT, read before it stops existing. Deliberately not
    // `<name>^{commit}`: an annotated tag is its own object carrying a message
    // and a tagger, and restoring the commit it names would silently turn an
    // annotated tag into a lightweight one.
    const ctx = this.ctx();
    let was: string | undefined;
    if (ctx) {
      const r = await ctx.process.run(["rev-parse", "--verify", `refs/tags/${name}`]);
      if (r.code === 0) was = r.stdout.trim() || undefined;
    }
    const out = await this.staged((c) => c.tags.delete(name));
    return out.ok ? { ...out, was } : out;
  }

  /**
   * Put a deleted tag back, exactly as it was.
   *
   * `update-ref` rather than `git tag`: it writes the ref to the object that
   * was there, whatever kind it was, so an annotated tag comes back annotated.
   */
  async tagRestore(req: { name: string; sha: string }): Promise<CommitActionResult> {
    if (!safeArg(req.name) || !safeArg(req.sha)) return unsafeRefResult();
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository is open.") };
    const exists = await ctx.process.run(["rev-parse", "--verify", `refs/tags/${req.name}`]);
    if (exists.code === 0) {
      return { ok: false, changed: false, expected: true, message: l10n.t("A tag named {0} is there again.", req.name) };
    }
    const r = await ctx.process.run(["update-ref", `refs/tags/${req.name}`, req.sha]);
    return r.code === 0
      ? { ok: true, changed: true }
      : { ok: false, changed: false, expected: true, message: r.stderr.trim() || l10n.t("Couldn't put the tag back.") };
  }

  /** `git push <remote> refs/tags/<name>` — publishing one tag, not `--tags`.
   *  Pushing every tag at once is a different, much larger action and must be
   *  asked for explicitly rather than ridden along with a single one. */
  tagPush(req: { name: string; remote?: string }): Promise<CommitActionResult> {
    if (!safeArg(req.name)) return Promise.resolve(unsafeRefResult());
    if (req.remote && !safeArg(req.remote)) return Promise.resolve(unsafeRefResult());
    return this.staged(async (ctx) => {
      // Not a hardcoded "origin". A fork clone, or a `git remote rename`, and
      // the Push button on every tag could only ever fail — with git's raw
      // "'origin' does not appear to be a git repository" in a toast — while
      // its own tooltip promised the tag would go to origin. Same rule as
      // publishing an unpublished branch: prefer origin, else the only remote,
      // and refuse to guess between several.
      let remote = req.remote;
      if (!remote) {
        const names = (await ctx.remotes.list()).map((r) => r.name);
        remote = names.find((n) => n === "origin") ?? (names.length === 1 ? names[0] : undefined);
        if (!remote) {
          // The repository's state, in our words: `expected` (see branchPush).
          return {
            ok: false,
            expected: true,
            message:
              names.length === 0
                ? l10n.t("No remote is configured, so '{0}' can't be pushed.", req.name)
                : l10n.t("Several remotes are configured — name the one to push '{0}' to.", req.name),
          };
        }
      }
      return ctx.tags.push(remote, req.name);
    });
  }

  // ── Hunk / line staging (working ⇄ index) ───────────────────────────────────

  async stageLines(req: { path: string; lines: number[]; boundaries?: number[]; reverse?: boolean }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    // Every other mutating path here proves the path stays inside the repo
    // before touching it (hunksStage, hunksList, conflictResolve). This one
    // wrote to the index from a renderer-supplied path without doing so.
    if (!containedPath(ctx.root, req.path)) {
      return unsafeRefResult();
    }
    return this.serialize(async () => {
      try {
        const rel = req.path;
        // The lines, and the line boundaries the selection reached (see
        // selectedBoundaries): a boundary takes only a deletion anchored on it.
        // Both come from the renderer: anything but an array of line numbers
        // is no selection, never a TypeError (and a crash report).
        const ranges = [
          ...linesToRanges(Array.isArray(req.lines) ? req.lines : []),
          ...boundariesToRanges(Array.isArray(req.boundaries) ? req.boundaries : undefined),
        ];
        if (!ranges.length)
          return { ok: false, changed: false, expected: true, message: l10n.t("No lines selected.") };
        // Before reading anything: this path round-trips the file through a
        // string, which destroys a binary and follows a symlink.
        const safe = await lineStageable(ctx, rel);
        if (!safe.ok) return { ok: false, changed: false, expected: true, message: safe.why };
        let original: string;
        let modified: string;
        if (req.reverse) {
          // Unstage: roll the selected index changes back to HEAD — under the
          // name HEAD actually knows. See headSideName: for a staged rename the
          // new path is not in HEAD, and reading "" made the whole file look
          // like one insertion that a single-line unstage then wiped.
          const headName = await headSideName(ctx, rel);
          original = await ctx.staging.indexContent(rel);
          modified = headName ? await ctx.staging.headContent(headName) : "";
          if (!headName) {
            // HEAD has no such file under any name: this is a newly ADDED file,
            // where "roll back to HEAD" means unstage the whole thing. Doing it
            // through the file-level op keeps the add intact in the working
            // tree instead of writing an empty blob over it.
            const un = await ctx.staging.unstageFile(rel);
            return un.ok
              ? { ok: true, changed: true }
              : { ok: false, changed: false, message: un.stderr.trim() || l10n.t("Couldn't unstage the file.") };
          }
        } else {
          // Stage: apply the selected working-tree changes onto the index.
          original = await ctx.staging.indexContent(rel);
          modified = (await readWorking(ctx, rel)).text;
        }
        const hunks = computeHunks(original, modified);
        // WHICH coordinates the selection arrives in.
        //
        // `fileDiff` builds EVERY working-tree diff as HEAD (left) vs WORKING
        // (right), whatever the file's stage state — the index is carried only
        // as `indexText`, for the tick glyphs, and is never a pane. And
        // `getSelectedLines` reads the RIGHT editor. So the numbers the renderer
        // sends are always WORKING-tree line numbers.
        //
        // The comment that stood here said the opposite ("that pane always shows
        // `original` — the index"), and the code followed the comment. For
        // staging it did not matter: `modified` IS the working tree there. For
        // UNSTAGING, `modified` is HEAD and `original` is the index, and neither
        // is numbered like the working tree — so on a file that is staged AND
        // further modified (git's `MM`), an unstaged edit above the selection
        // shifts every later working line away from its index line, and the
        // selection matched a DIFFERENT hunk: a staged change the user never
        // clicked was rolled back to HEAD and the app said "Unstaged selected
        // lines." Or it matched nothing, and said "Nothing to apply in the
        // selection." for a line plainly on screen.
        //
        // So translate first, through the index→working diff, and match on the
        // index side.
        let selection = ranges;
        if (req.reverse) {
          selection = toOriginalSelection(ranges, computeHunks(original, (await readWorking(ctx, rel)).text));
          if (!selection.length) return nothingToApply(ctx, rel, ranges, true);
        }
        const sideOf = (h: (typeof hunks)[number]): LineRange => (req.reverse ? h.original : h.modified);
        const selected = hunks.filter((h) => selection.some((r) => selectionTakes(sideOf(h), r)));
        if (!selected.length) return nothingToApply(ctx, rel, ranges, !!req.reverse);
        const content = applySelectedChanges(original, modified, selected.map((h) => h.modified));
        // …and report what actually happened. This discarded stageContent's
        // result and answered ok:true unconditionally, so a write that failed
        // was indistinguishable from one that worked.
        const wrote = await ctx.staging.stageContent(rel, content);
        if (!wrote.ok) {
          // `stderr`, not `message`. CommitResult is `{ ok, stderr }` — it has
          // never had a `message` — so the cast always read undefined and the
          // fallback always won. Every real failure said "Couldn't update the
          // index." while git's own text was thrown away, including the one
          // that tells you exactly what to do: "Another git process seems to be
          // running in this repository… remove the file manually to continue."
          return {
            ok: false,
            changed: false,
            message: wrote.stderr.trim() || l10n.t("Couldn't update the index."),
          };
        }
        return { ok: true, changed: true };
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  // ── Conflict resolution write-back ──────────────────────────────────────────

  async conflictList(): Promise<string[]> {
    const ctx = this.ctx();
    if (!ctx) return [];
    try {
      return await ctx.conflict.listConflicts();
    } catch {
      return [];
    }
  }

  /**
   * "Mark resolved" (the merge view's Apply): save the hand-merged text and
   * stage it. The guarded write lives in ConflictOps.writeResolution, shared
   * with `conflictTakeSide`'s path guard — the two used to have half of the
   * guards each (this one the symlink / outside-the-repo checks, that one the
   * "is it still conflicted?" verdict; memory: fix-both-siblings). Now both:
   * a symlink or a non-UTF-8 file is refused (writeFile would follow the link
   * or rewrite bytes as U+FFFD), a path reached through a symlinked folder is
   * refused, a both-deleted file is not resurrected, and a file resolved
   * elsewhere in the meantime is not overwritten.
   */
  async conflictResolve(req: { path: string; content: string }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    if (!safePath(req.path)) return unsafePathResult();
    if (typeof req.content !== "string") return { ok: false, changed: false, message: l10n.t("Nothing to save.") };
    return this.serialize(async () => {
      try {
        // The advice names the buttons this renderer shows today.
        return await ctx.conflictOps.writeResolution(req.path, req.content, {
          takeSideAdvice: "use Accept Yours or Accept Theirs",
        });
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  /**
   * Take one of git's STAGES wholesale — the legacy `conflict:takeSide`, kept
   * for the renderer until it moves to `conflict:takeRole`. Same code path as
   * takeRole (ConflictOps.takeStage): `ls-files -u -z` decides whether the
   * side exists (never a failed checkout), a missing side's answer is to
   * delete the file, git moves the bytes, pathspecs are literal, and the path
   * guard refuses anything outside the repository.
   */
  async conflictTakeSide(req: { path: string; side: "ours" | "theirs" }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    if (!safePath(req.path)) return unsafePathResult();
    if (req.side !== "ours" && req.side !== "theirs") return unsafePathResult();
    return this.serialize(async () => {
      try {
        return await ctx.conflictOps.takeStage(req.path, req.side === "ours" ? 2 : 3);
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  // ── Merge parity: role-based conflicts and the operation (S0 channels) ─────

  /**
   * The last `conflict:state` answer, for the repository it was read in.
   *
   * The renderer reads conflict:state on every Changes repaint while an
   * operation is stopped, and a snapshot is a dozen git processes. Its answer
   * changes only when git's state does, which two things see: the repository
   * watcher (main.ts calls `invalidateConflictState` on every event — a
   * terminal `git add`, the next rebase step) and this bridge's own mutations
   * (`serialize` drops it before and after each). The age limit is the safety
   * net for a watcher that could not start (a huge tree on Linux).
   */
  private conflictStateCache?: { root: string; at: number; value: Promise<ConflictsSnapshot> };

  /** Forget the cached conflict state: git's state may have moved. */
  invalidateConflictState(): void {
    this.conflictStateCache = undefined;
  }

  /** `conflict:state` — the conflicts dashboard's git half. */
  async conflictState(): Promise<ConflictsSnapshot> {
    const ctx = this.ctx();
    if (!ctx) return { repoName: "", op: noneOperationView(""), files: [], total: 0, resolved: 0 };
    const c = this.conflictStateCache;
    if (c && c.root === ctx.root && Date.now() - c.at < CONFLICT_STATE_MAX_AGE_MS) return c.value;
    const value = ctx.conflictOps.snapshot();
    const entry = { root: ctx.root, at: Date.now(), value };
    this.conflictStateCache = entry;
    // A failed read is never served again.
    value.catch(() => {
      if (this.conflictStateCache === entry) this.conflictStateCache = undefined;
    });
    return value;
  }

  /** `conflict:takeRole` — Accept Yours / Accept Theirs (a role with no file deletes it). */
  async conflictTakeRole(req: { path: string; role: SideRole }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    if (!safePath(req?.path)) return unsafePathResult();
    if (req.role !== "yours" && req.role !== "theirs") {
      return { ok: false, changed: false, message: l10n.t("Choose Yours or Theirs.") };
    }
    return this.serialize(async () => {
      try {
        return await ctx.conflictOps.takeRole(req.path, req.role);
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  /** `conflict:restore` — hold-to-undo / undo of an Apply: the conflict comes back. */
  async conflictRestore(req: { path: string }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    if (!safePath(req?.path)) return unsafePathResult();
    return this.serialize(async () => {
      try {
        return await ctx.conflictOps.restore(req.path);
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  /** `conflict:delete` — the one resolution of a file deleted on both sides. */
  async conflictDelete(req: { path: string }): Promise<CommitActionResult> {
    const ctx = this.ctx();
    if (!ctx) return { ok: false, changed: false, expected: true, message: l10n.t("No repository open.") };
    if (!safePath(req?.path)) return unsafePathResult();
    return this.serialize(async () => {
      try {
        return await ctx.conflictOps.deleteFile(req.path);
      } catch (err) {
        return { ok: false, changed: false, message: String(err) };
      }
    });
  }

  /**
   * `op:continue` / `op:skip` / `op:abort` — whatever is stopped, through the
   * shared provider's gates. Serialized with every other mutation, and the
   * rebase verbs run through the RebaseRunner with this app's git and Output
   * hook (the reword queue survives a Continue).
   */
  opContinue(req?: { confirmDrop?: boolean }): Promise<OperationOutcome> {
    return this.opVerb((ctx, runner) =>
      ctx.operation.continue({ confirmDrop: req?.confirmDrop === true, runner }),
    );
  }

  opSkip(): Promise<OperationOutcome> {
    return this.opVerb((ctx, runner) => ctx.operation.skip({ runner }));
  }

  opAbort(): Promise<OperationOutcome> {
    return this.opVerb((ctx, runner) => ctx.operation.abort({ runner }));
  }

  private async opVerb(
    run: (ctx: GitContext, runner: ReturnType<RepoStore["runnerOptions"]>) => Promise<OperationOutcome>,
  ): Promise<OperationOutcome> {
    const ctx = this.ctx();
    if (!ctx) {
      return {
        ok: false,
        refused: "not-allowed",
        expected: true,
        message: l10n.t("No repository open."),
        view: noneOperationView(""),
        remainingConflicts: 0,
      };
    }
    return this.serialize(() => run(ctx, this.repos.runnerOptions()));
  }
}

/**
 * Why a line stage or unstage found nothing in the selection — and whether
 * that is the user's situation or ours.
 *
 * "Nothing to apply in the selection." was kept reporting on purpose: it was
 * once the symptom of a real bug (the selection matched against the wrong
 * side of the diff, for a line plainly on screen — see stageLines). It fired
 * again (two reports, 2.7.0), and nothing could tell a recurrence from the
 * ordinary case of a selection that holds no change: lines selected in the
 * unchanged part of the file, or a change that is already staged (or, to
 * unstage, not staged at all). Those are now said as what they are, and
 * `expected`. The original sentence — and its report — is left for the one
 * case that should not happen: the selection is on a change the diff on
 * screen shows (HEAD ↔ working tree) that is still there to stage or unstage.
 */
async function nothingToApply(
  ctx: GitContext,
  rel: string,
  selection: LineRange[],
  reverse: boolean,
): Promise<{ ok: false; changed: false; expected?: true; message: string }> {
  try {
    const head = await headSideName(ctx, rel).then((name) => (name ? ctx.staging.headContent(name) : ""));
    const working = (await readWorking(ctx, rel)).text;
    const index = await ctx.staging.indexContent(rel);
    // The changes on screen (HEAD ↔ working tree, in the working-tree numbers
    // the selection arrives in), each with how much of it the index holds.
    const touched = computeChangeBlocks(head, index, working).filter((b) =>
      selection.some((r) => selectionTakes(b.working, r)),
    );
    if (!touched.length) {
      return { ok: false, changed: false, expected: true, message: l10n.t("The selected lines have no changes.") };
    }
    if (!reverse && touched.every((b) => b.state === "staged")) {
      return { ok: false, changed: false, expected: true, message: l10n.t("The selected changes are already staged.") };
    }
    if (reverse && touched.every((b) => b.state === "unstaged")) {
      return { ok: false, changed: false, expected: true, message: l10n.t("Nothing in the selection is staged.") };
    }
  } catch {
    // Fall through to the sentence that reports: better a report than a guess.
  }
  return { ok: false, changed: false, message: l10n.t("Nothing to apply in the selection.") };
}

/** 1-based line numbers whose preceding EDGE a selection reached, as the empty
 *  0-based ranges the engine reads as boundaries (selectionTakes). */
function boundariesToRanges(boundaries: number[] | undefined): LineRange[] {
  return Array.from(new Set((boundaries ?? []).filter((n) => Number.isInteger(n) && n >= 1)))
    .sort((a, b) => a - b)
    .map((n) => ({ start: n - 1, end: n - 2 }));
}

/** Group a sorted, de-duplicated list of 1-based line numbers into 0-based
 *  inclusive {start,end} ranges (consecutive lines merge into one range). */
function linesToRanges(lines: number[]): LineRange[] {
  const sorted = Array.from(new Set(lines.filter((n) => Number.isInteger(n) && n >= 1))).sort(
    (a, b) => a - b,
  );
  const ranges: LineRange[] = [];
  for (const n of sorted) {
    const zero = n - 1;
    const last = ranges[ranges.length - 1];
    if (last && zero === last.end + 1) last.end = zero;
    else ranges.push({ start: zero, end: zero });
  }
  return ranges;
}

/**
 * Can this path be staged CHANGE BY CHANGE without being destroyed?
 *
 * Line and hunk staging round-trips the file through a JavaScript string:
 * `indexContent`/`readWorking` decode it as UTF-8, the selected changes are
 * applied to that string, and `stageContent` hashes it back. Every byte that is
 * not valid UTF-8 becomes U+FFFD on the way through, so staging one line of a
 * PNG wrote a mangled blob into the index — 29 bytes in, 42 out, header
 * `efbfbd504e47` instead of `89504e47` — and answered ok:true.
 *
 * A symlink is worse: `readFile` FOLLOWS it, so the "content" is the pointed-at
 * file's text, and staging wrote that text as the link's new target under mode
 * 120000 — a permanently dangling link, committed and cloned that way.
 *
 * Deliberately NOT `isStageableText`, which the sibling tick path uses: its
 * invariant is "cheap enough to repaint ticks", so it passes NUL-free Latin-1
 * (still destroyed) and REFUSES a 25,000-line text file that stages correctly
 * today. This asks the exact question instead — do the bytes survive the round
 * trip this code is about to perform. (`textWriteSafe` is the same question
 * the conflict write-back asks — one copy, in ConflictOps.)
 */
async function lineStageable(
  ctx: GitContext,
  rel: string,
): Promise<{ ok: true } | { ok: false; why: string }> {
  const abs = containedPath(ctx.root, rel);
  if (!abs) return { ok: false, why: l10n.t("That path is outside the repository.") };
  const safe = await textWriteSafe(abs, (what) =>
    what === "symlink"
      ? `${rel} is a symbolic link — stage it whole. Staging part of one would write a file's contents into the link.`
      : `${rel} isn't UTF-8 text — stage it whole. Staging part of it would rewrite the bytes it can't represent.`,
  );
  if (!safe.ok) return safe;
  // The side already in the index can be binary even when the working file is
  // gone or readable. git answers this itself: `--numstat` prints "-" for a
  // binary blob rather than a line count.
  const ns = await ctx.process.run(["diff", "--cached", "--numstat", "--", rel]);
  if (ns.code === 0 && /^-\t-\t/m.test(ns.stdout)) {
    return {
      ok: false,
      why: `${rel} is staged as a binary file — stage or unstage it whole.`,
    };
  }
  // A CONFLICTED path is not stageable in parts either, and this is the one
  // place both partial-staging routes meet. `git add` on an unmerged path is
  // how you declare the conflict RESOLVED — so ticking a single hunk on a
  // conflicted file settled the whole thing, with every other hunk's markers
  // still in it. The whole-file `stage()` refuses that; these two did not.
  const st = await ctx.process.run(["status", "--porcelain=v1", "-z", "--", rel]);
  if (st.code === 0 && parsePorcelainStatus(st.stdout).some((f) => f.conflicted)) {
    return {
      ok: false,
      why: `${rel} is still conflicted — resolve it as a whole rather than staging part of it.`,
    };
  }
  return { ok: true };
}

/**
 * The name this path had at HEAD.
 *
 * A staged RENAME means HEAD has only the OLD name, so `git show HEAD:<new>`
 * exits non-zero and `headContent` answers "". Everything downstream then reads
 * the file as one giant insertion: the diff's left pane is empty, so a rename
 * plus a one-line edit renders as a brand-new file — and unstaging a single
 * line rolls the WHOLE file back to that empty side, putting the empty blob in
 * the index and committing a 0-byte file, reporting ok:true at every step.
 *
 * `-M` asks git which path it came from. Returns the path unchanged when it is
 * not a rename, and undefined when HEAD does not have it under any name (a
 * genuinely new file), which is a different case the caller must handle.
 */
async function headSideName(ctx: GitContext, rel: string): Promise<string | undefined> {
  // NO pathspec. Limiting the diff to the destination filters the rename's
  // SOURCE out of it, and `-M` then has nothing to pair with — git reports
  // `A helpers.ts` instead of `R077 util.ts helpers.ts`, which is exactly the
  // "brand new file" answer that made a one-line unstage wipe the whole thing.
  // Verified both ways against real git.
  const r = await ctx.process.run(["diff", "--cached", "--name-status", "-M", "-z"]);
  if (r.code === 0) {
    const tok = r.stdout.split("\0").filter((t) => t.length > 0);
    for (let i = 0; i < tok.length; ) {
      const code = tok[i];
      // R/C carry a similarity score and TWO paths: source then destination.
      const renamed = code.startsWith("R") || code.startsWith("C");
      const src = tok[i + 1];
      const dst = renamed ? tok[i + 2] : src;
      if (renamed && dst === rel && src) return src;
      i += renamed ? 3 : 2;
    }
  }
  // Not a rename. Does HEAD have it at all?
  const has = await ctx.process.run(["cat-file", "-e", `HEAD:${rel}`]);
  return has.code === 0 ? rel : undefined;
}

/**
 * A door's applied command (applyForDoor) in the shape `staged` maps: the
 * door's own answer as it is — changes in the way, said and answerable — or
 * git's run, with a Stash & Retry's note carried along.
 */
function stagedFrom(applied: DoorApplied): {
  ok?: boolean;
  code?: number;
  stdout?: string;
  stderr?: string;
  message?: string;
  changed?: boolean;
  expected?: boolean;
  inTheWay?: CommitActionResult["inTheWay"];
  stashNote?: string;
  stashKept?: true;
} {
  if ("answer" in applied) return applied.answer;
  const { code, stdout, stderr } = applied.result;
  return {
    code,
    stdout,
    stderr,
    ...(applied.stashNote ? { stashNote: applied.stashNote } : {}),
    ...(applied.stashKept ? { stashKept: true as const } : {}),
  };
}

/** stash:apply / stash:pop take the stash (its sha, or a ref), or `{ ref, stashFirst }` when sent again after Stash & Retry. */
function stashRequest(req: unknown): { ref: unknown; stashFirst?: unknown } {
  if (typeof req === "string") return { ref: req };
  if (req && typeof req === "object") {
    const r = req as { ref?: unknown; stashFirst?: unknown };
    return { ref: r.ref, stashFirst: r.stashFirst };
  }
  return { ref: undefined };
}

/**
 * A commit action git would refuse for a reason that is the commit's, said
 * before git runs — `expected`, so it is never crash-reported. Undefined when
 * the action may go ahead.
 *
 *   · Tag / branch on a commit the object store does not have. `git tag
 *     <name> <full sha>` never reads the object and fails writing the ref
 *     ("trying to write ref … with nonexistent object"); a graph row can name
 *     such a commit while the view is out of date. `^{commit}` makes git read
 *     it: a bare full sha "verifies" without that.
 *   · Cherry-pick / revert of ONE merge commit sent without `mainline`. git
 *     refuses without `-m` ("is a merge but no -m option was given"), so the
 *     answer carries the merge's parents (`mergeSides`) and the renderer asks
 *     which side, as the extension does, then sends the request again with
 *     `mainline`. git's way is in `message` too, for a door that cannot ask.
 *     A `mainline` that is not one of the merge's parents is refused here.
 */
async function commitActionRefusal(ctx: GitContext, req: CommitActionRequest): Promise<CommitActionResult | undefined> {
  const short = req.sha.slice(0, 7);
  if (req.action === "tag" || req.action === "branch") {
    const r = await ctx.process.run(["rev-parse", "--verify", "--quiet", `${req.sha}^{commit}`]);
    if (r.code === 0 && r.stdout.trim()) return undefined;
    return {
      ok: false,
      changed: true,
      expected: true,
      message: l10n.t(
        "Commit {0} isn't in this repository's local history — the view may be out of date, or the commit exists only on a remote. Refresh or fetch, then try again.",
        short,
      ),
    };
  }
  if (req.action === "cherry-pick" || req.action === "revert") {
    const merges = await mergesAmong(ctx.process, [req.sha]);
    if (!merges || merges.length === 0) return undefined; // an unreadable commit: git's own words
    const parents = await parentsOf(ctx, req.sha);
    if (req.mainline !== undefined) {
      if (Number.isInteger(req.mainline) && req.mainline >= 1 && req.mainline <= parents.length) return undefined;
      // Never guessed at: taking a merge against the wrong parent applies, or
      // undoes, the other side's work. The renderer only offers real parents.
      return {
        ok: false,
        changed: false,
        message: l10n.t("{0} has no parent {1} to take the merge against.", short, String(req.mainline)),
      };
    }
    return {
      ok: false,
      changed: false,
      expected: true,
      mergeSides: { parents },
      message:
        req.action === "cherry-pick"
          ? l10n.t("{0} is a merge commit, and cherry-picking a merge needs the side to apply. From a terminal, git cherry-pick -m 1 {0} applies the changes that were merged in.", short)
          : l10n.t("{0} is a merge commit, and reverting a merge needs the side to keep. From a terminal, git revert -m 1 {0} keeps the branch it was merged into.", short),
    };
  }
  return undefined;
}

/**
 * A merge commit's parents in git's order (parent 1 first), each with its
 * subject — what the side question shows. Unreadable parents come back
 * without a subject rather than failing the question.
 */
async function parentsOf(ctx: GitContext, sha: string): Promise<Array<{ sha: string; subject: string }>> {
  const r = await ctx.process.run(["rev-list", "--parents", "-n", "1", sha]);
  const shas = r.code === 0 ? r.stdout.trim().split(/\s+/).slice(1) : [];
  if (shas.length === 0) return [];
  const log = await ctx.process.run(["log", "--no-walk=unsorted", "--format=%H%x00%s", ...shas]);
  const subjects = new Map<string, string>();
  if (log.code === 0) {
    for (const line of log.stdout.split("\n")) {
      const [full, subject] = line.split("\0");
      if (full) subjects.set(full.trim(), (subject ?? "").trim());
    }
  }
  return shas.map((p) => ({ sha: p, subject: subjects.get(p) ?? "" }));
}

/** `-m <n>` for a merge's cherry-pick or revert, once the side is known. */
function mainlineArgs(req: CommitActionRequest): string[] {
  return req.mainline !== undefined ? ["-m", String(req.mainline)] : [];
}

/** The commit-applying actions of commit:action, as the one door runs them. */
function applyOpFor(req: CommitActionRequest, args: string[]): ApplyOp | undefined {
  const mainline = req.mainline !== undefined ? { mainline: req.mainline } : {};
  switch (req.action) {
    case "checkout":
      return checkoutOp(args);
    case "cherry-pick":
      return { kind: "cherry-pick", commit: req.sha, ...mainline, args };
    case "revert":
      return { kind: "revert", commit: req.sha, ...mainline, args };
    default:
      return undefined;
  }
}

/** The git argv for a commit action, or undefined for renderer-only actions. */
function actionArgs(req: CommitActionRequest): string[] | undefined {
  switch (req.action) {
    case "checkout":
      return ["checkout", req.sha];
    case "branch":
      return req.name ? ["branch", req.name, req.sha] : undefined;
    case "tag":
      return req.name ? ["tag", req.name, req.sha] : undefined;
    case "cherry-pick":
      return ["cherry-pick", ...mainlineArgs(req), req.sha];
    case "revert":
      return ["revert", "--no-edit", ...mainlineArgs(req), req.sha];
    case "reset-soft":
      return ["reset", "--soft", req.sha];
    case "reset-mixed":
      return ["reset", "--mixed", req.sha];
    case "reset-hard":
      return ["reset", "--hard", req.sha];
    case "copy-sha":
    case "checkout-ref":
      // copy-sha is renderer-only; checkout-ref needs an async probe and is
      // intercepted in commitAction before this is reached.
      return undefined;
  }
}

// ── content helpers ──────────────────────────────────────────────────────────

/**
 * Fold two sides' classifications into the flags a FileDiff carries.
 *
 * A side being ABSENT is not a problem to report — that is just an added or a
 * deleted file, and the empty pane beside the full one says it perfectly well.
 * Binary and truncated ARE, because there the editor renders nothing (or a wall
 * of replacement characters) and the reader blames the app.
 */
function diffKind(
  left: { binary?: boolean; truncated?: boolean },
  right: { binary?: boolean; truncated?: boolean },
): { binary?: boolean; truncated?: boolean } {
  const out: { binary?: boolean; truncated?: boolean } = {};
  if (left.binary || right.binary) out.binary = true;
  if (left.truncated || right.truncated) out.truncated = true;
  return out;
}

/**
 * One side of a diff, read out of a commit — and what KIND of thing it is.
 *
 * This used to return `r.stdout` bare, which fed the diff editor three lies:
 *
 *  - a binary file (a PNG, a font, an icon) came back as `git show`'s raw bytes
 *    decoded as UTF-8: a wall of U+FFFD, or nothing at all when it held a NUL.
 *    The panel mounted two empty editors and the reader saw "the diff doesn't
 *    show".
 *  - a 40MB file went to Monaco whole. `showAt`'s sibling one screen up caps at
 *    FILE_CAP_BYTES; this one never did.
 *  - `code !== 0` — a bad ref, a missing object, git failing — became `""`,
 *    which is exactly what a side that legitimately does not exist looks like.
 *
 * The classification rides on the FileDiff so the renderer can SAY which of
 * those happened instead of rendering an editor over nothing.
 */
async function showAt(
  ctx: GitContext,
  sha: string,
  rel: string,
): Promise<{ text: string; binary?: boolean; truncated?: boolean; absent?: boolean }> {
  const r = await ctx.process.run(["show", `${sha}:${rel}`]);
  if (r.code !== 0) {
    // Absent on THIS side (added or deleted in this commit) is the common case
    // and is not an error; either way there is no text to show.
    return { text: "", absent: true };
  }
  // Binary: a NUL byte, or a high density of U+FFFD — git's stdout is decoded
  // utf8, so a non-UTF-8, NUL-free binary surfaces as replacement characters.
  if (r.stdout.includes("\0") || replacementRatio(r.stdout) > 0.3) {
    return { text: "", binary: true };
  }
  // BY BYTES, like every other reader here — the constant is named for them.
  //
  // `r.stdout` is a JS string, so `.length` counts UTF-16 code units and
  // `.slice` cuts by them. The working side of the very same diff is a Buffer
  // cut at FILE_CAP_BYTES actual bytes. On any file that is not pure ASCII the
  // two sides were therefore cut at DIFFERENT points in the file, and the
  // difference between those two points rendered as a change — in a file where
  // nothing past the cap had been touched at all.
  // `byteLength` MEASURES without allocating; the Buffer copy is paid for only
  // by the files that actually need cutting. This runs on every file selection
  // in the Changes view, so copying every read would be a megabyte of garbage
  // per click on a large repository.
  if (Buffer.byteLength(r.stdout, "utf8") > FILE_CAP_BYTES) {
    return {
      text: Buffer.from(r.stdout, "utf8").subarray(0, FILE_CAP_BYTES).toString("utf8"),
      truncated: true,
    };
  }
  return { text: r.stdout };
}

/**
 * Fraction of U+FFFD replacement chars in a utf8-decoded string. A non-UTF-8 or
 * NUL-free binary blob surfaces as a high density of these; legit text (even
 * Latin-1 prose with occasional accents) stays well below the 0.3 cutoff.
 */
function replacementRatio(s: string): number {
  if (!s.length) {
    return 0;
  }
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 0xfffd) {
      n++;
    }
  }
  return n / s.length;
}

/**
 * Parses `git ls-tree --long -z HEAD` output. Records are NUL-separated; each is
 *   `<mode> SP <type> SP <oid> SP+ <size|-> TAB <path>`
 * e.g. "100644 blob a1b2c3…  1234\tsrc/main.ts" or "040000 tree d4e5…  -\tsrc".
 * `--long` adds the right-aligned size column ("-" for trees). The path is
 * everything after the TAB (so spaces are preserved). Submodules (type
 * "commit") are skipped.
 */
export function parseLsTree(stdout: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const rec of stdout.split("\0")) {
    if (!rec) {
      continue;
    }
    const tab = rec.indexOf("\t");
    if (tab < 0) {
      continue;
    }
    const meta = rec.slice(0, tab).trim().split(/\s+/); // [mode, type, oid, size]
    const path = rec.slice(tab + 1);
    const rawType = meta[1];
    if (rawType !== "tree" && rawType !== "blob") {
      continue; // skip submodules / anything unexpected
    }
    const sizeField = meta[3];
    const size =
      rawType === "blob" && sizeField && sizeField !== "-" ? Number(sizeField) : undefined;
    const slash = path.lastIndexOf("/");
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    out.push({ name, path, type: rawType, ...(size !== undefined ? { size } : {}) });
  }
  return out;
}

/**
 * The commit holding the untracked files of a stash made with -u — its third
 * parent — when `sha` is a stash in the list and has one. Only a listed stash:
 * an octopus merge has a third parent too, and it is no stash's new files.
 */
async function stashUntrackedParent(ctx: GitContext, sha: string): Promise<string | undefined> {
  if (!(await ctx.stashes.find(sha))) return undefined;
  const r = await ctx.process.run(["rev-parse", "--verify", "--quiet", `${sha}^3`]);
  const third = r.stdout.trim();
  return r.code === 0 && third.length > 0 ? third : undefined;
}

async function parentOf(ctx: GitContext, sha: string): Promise<string | undefined> {
  const r = await ctx.process.run(["rev-parse", `${sha}^`]);
  const parent = r.stdout.trim();
  return r.code === 0 && parent.length > 0 ? parent : undefined;
}

/**
 * Reads the on-disk working-tree text of a file. The desktop main process has
 * real fs access (this is what an Electron host adds over a webview), so we read
 * the actual file; if it's gone (a deletion) we fall back to the index, then
 * HEAD, so the diff still shows the prior content on the left.
 */
/**
 * The working copy of a file, and what KIND of thing it is.
 *
 * Two lies used to leave here:
 *
 *  - `readFile(abs, "utf8")` on a PNG, a font, or a 40MB generated bundle hands
 *    the diff editor a wall of U+FFFD or one enormous line. The commit and
 *    compare producers classify their reads; this one — the Changes view, the
 *    most-used diff surface in the app — did not.
 *  - the catch path returned the INDEX, then HEAD. That is the left-hand side
 *    of the very diff being built, so a file that could not be read came back
 *    as "identical on both sides": a diff with nothing in it, presented as the
 *    truth about your working tree. A read that failed must say it failed.
 */
async function readWorking(
  ctx: GitContext,
  rel: string,
): Promise<{ text: string; binary?: boolean; truncated?: boolean; unreadable?: boolean }> {
  const abs = containedPath(ctx.root, rel);
  if (!abs) return { text: "", unreadable: true };
  try {
    const buf = await readFile(abs);
    // CLASSIFY BEFORE CAPPING. The size check used to return `truncated` on its
    // own line, above the binary tests — so anything binary and larger than the
    // cap never reached them. A 40MB PNG, a video, a compiled bundle: the first
    // 512KB were decoded as utf8 and mounted in a text editor, under a note
    // reading "showing the first part of it". The pane filled with mojibake and
    // the app claimed that was the file. Size and kind are independent
    // questions, and the kind is the one that decides whether there is anything
    // to show at all.
    const head = buf.length > FILE_CAP_BYTES ? buf.subarray(0, FILE_CAP_BYTES) : buf;
    // A NUL byte is the same test git itself uses, and it runs on the BYTES —
    // decoding first is what turned a binary into replacement characters that
    // then looked like text.
    if (head.includes(0)) return { text: "", binary: true };
    const text = head.toString("utf8");
    if (replacementRatio(text) > 0.3) return { text: "", binary: true };
    if (buf.length > FILE_CAP_BYTES) return { text, truncated: true };
    return { text };
  } catch {
    return { text: "", unreadable: true };
  }
}

// ── parse helpers ────────────────────────────────────────────────────────────

/**
 * Parses git's `%(upstream:track)` field, e.g. "[ahead 2, behind 1]" / "[gone]".
 *
 * `[gone]` used to be discarded, and a branch whose upstream had been deleted
 * came back as `{ ahead: 0, behind: 0 }` — indistinguishable from perfectly in
 * sync. That is the most common state in this app's own workflow: GitHub
 * deletes the head branch when a pull request merges, and the local copy then
 * reads as up to date with a remote that no longer exists. It is also exactly
 * the signal that the branch is finished and safe to delete.
 */
export function parseTrack(track: string): { ahead: number; behind: number; gone: boolean } {
  const a = track.match(/ahead (\d+)/);
  const b = track.match(/behind (\d+)/);
  return {
    ahead: a ? Number(a[1]) : 0,
    behind: b ? Number(b[1]) : 0,
    gone: /\bgone\b/.test(track),
  };
}

/** Parses `git diff --name-status` (tab-separated, newline-delimited). */
/**
 * Parses `git diff/show --name-status -M -z`.
 *
 * With -z the output is a flat NUL-separated stream, NOT lines: a status record
 * followed by its path, and for R/C entries by TWO paths (source then
 * destination). Nothing is quoted or escaped, which is the whole point — the
 * previous line/tab parse handed the UI git's C-quoted form of any non-ASCII
 * name (`"caf\303\251.txt"`), and that same string was then passed back as a
 * pathspec, so the diff for it was always empty.
 */
export function parseNameStatus(stdout: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  const tok = stdout.split("\0").filter((t) => t.length > 0);
  for (let i = 0; i < tok.length; i++) {
    const code = tok[i];
    const status = code.charAt(0);
    // R/C carry a similarity score and two paths; the destination is the one
    // that exists now, so it is the one to show and to diff — but the SOURCE
    // has to be kept, because the base side of a rename lives under the old
    // name. Dropping it made every rename diff as a brand-new file: the base
    // was asked for a path it never had, answered nothing, and a twelve-line
    // edit rendered as several hundred added lines with no history.
    const renamed = status === "R" || status === "C";
    const paths = renamed ? 2 : 1;
    const oldPath = renamed ? tok[i + 1] : undefined;
    const path = tok[i + paths];
    i += paths;
    if (path) {
      files.push(oldPath ? { path, status, oldPath } : { path, status });
    }
  }
  return files;
}

/**
 * Parses `git status --porcelain=v1 -z` into changed files, flattening the
 * two-column XY status into one entry per path with the staged flag set.
 */
export function parsePorcelainStatus(stdout: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  const entries = stdout.split("\0").filter((e) => e.length > 0);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const x = entry.charAt(0);
    const y = entry.charAt(1);
    let path = entry.slice(3);
    // Renames consume the next NUL-delimited token (the original path).
    if (x === "R" || y === "R" || x === "C" || y === "C") {
      i++;
    }
    if (!path) {
      continue;
    }
    // UNMERGED paths first, because for them the two columns do NOT mean
    // index-half and worktree-half. Git's own docs list seven unmerged codes —
    // DD AU UD UA DU AA UU — and in every one the columns are the two SIDES of
    // the merge. Reading them as halves emitted TWO rows for one conflicted
    // file: a phantom "staged" copy (carrying an Unstage button that destroys
    // the merge stages) and a worktree copy whose letter contradicted git, e.g.
    // `D` on a file plainly sitting on disk. One path, one row, marked as what
    // it is.
    const unmerged =
      x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
    if (unmerged) {
      files.push({ path, status: "U", staged: false, conflicted: true, conflictKind: x + y });
      continue;
    }
    // A record can carry BOTH an index half (x) and a worktree half (y) —
    // e.g. "MM" = staged edit plus a newer unstaged edit. Emitting only the
    // index side hides the worktree half from the Changes view, and a commit
    // then silently excludes the newer edits.
    const hasStaged = x !== " " && x !== "?";
    const hasUnstaged = y !== " ";
    if (hasStaged) {
      files.push({ path, status: x.trim() || "?", staged: true });
    }
    if (hasUnstaged || !hasStaged) {
      files.push({ path, status: y.trim() || "?", staged: false });
    }
  }
  return files;
}
