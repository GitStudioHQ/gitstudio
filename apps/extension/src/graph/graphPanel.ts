import * as vscode from "vscode";
import { computeGraphLayout } from "@gitstudio/engine/graph/layout";
import type { GraphInputCommit } from "@gitstudio/engine/graph/layout";
import type { CommitRecord, CommitStat, GitRef } from "@gitstudio/git-service/index";
import { UNCOMMITTED_SHA } from "@gitstudio/git-service/index";
import type {
  GraphHostMessage,
  GraphInitMessage,
  GraphWebviewMessage,
  GraphRefEntry,
  GraphRefFilter,
  WireRow,
} from "@gitstudio/host-bridge/graphProtocol";
import type {
  CommitDetailsPayload,
  CommitFileChange,
  FileActionId,
} from "@gitstudio/host-bridge/commitDetailsProtocol";
import { listGraphRefs } from "@gitstudio/git-service/RefProvider";
import { literalPathspec } from "@gitstudio/git-service/StashProvider";
import { buildWireRows, wireRefs } from "@gitstudio/host-bridge/graphWire";
import {
  filterWalk,
  type FilterWalk,
  headInWalk,
  normalizeRefFilter,
  RefListCourier,
  refEntries,
  refLabel,
  revealCandidate,
  sameRefFilter,
  withRef,
} from "@gitstudio/host-bridge/graphRefFilter";
import type { RepoManager, RepoEntry, UndoOptions } from "../git/repoManager";
import { getGraphHtml, getNonce } from "./graphHtml";
import { getAuthorAvatarResolver } from "./authorAvatars";
import { gravatarAllowed, onGravatarSettingChange } from "./avatarPrefs";
import { getRefFilterStore } from "./refFilterStore";
import { getFilesLayoutStore } from "./filesLayoutStore";
import {
  COMPARE_WITH,
  commitMenuItems,
  commitMenuItemsFor,
  multiCommitMenuItemsFor,
  refActionId,
  refMenuItems,
  runCommitAction,
  runMultiCommitAction,
} from "./commitActions";
import { isCommitSha, menuTarget, selectedCommits } from "@gitstudio/host-bridge/graphSelection";
import { SettleLatest } from "@gitstudio/host-bridge/settleLatest";
import { ComparePanel } from "../compare/comparePanel";
import { pickCompareTarget } from "../compare/refCompare";
import type { MenuRef } from "./checkoutTarget";
import { rowStatsReply } from "./rowStatsReply";
import { readRewritableChain } from "@gitstudio/git-service/rebaseChain";
import { combinedChanges } from "@gitstudio/git-service/combinedChanges";
import { buildRebasePlan } from "@gitstudio/git-service/rebasePlan";
import { runRebasePlan, isRebaseInProgress, reportRebaseFailure } from "../rebase/rebaseRunner";
import { promptPick } from "../ui/dialogs";
// EMPTY_TREE: git's empty tree — the "parent" of a root commit's diff.
import { commitChangeSides, EMPTY_TREE, revisionSideUri } from "../history/revisionContentProvider";
import { openDiff } from "../merge/diffPlaces";
import { ActiveFileTracker } from "./activeFile";
import { followTabs } from "./activeFileTabs";
import { commitWebUrlIn } from "../util/remoteUrl";
import { relativePath, statusLetter } from "../changes/changesView";
import type { Change } from "../git/git";
import { notifyPaused } from "../git/pauseNotice";
import type { RepoChangeEvent } from "../git/repoChange";
import { planGraphRefresh } from "./refreshPlan";
import { notice, notifyCopied } from "../ui/notify";
import * as l10n from "@vscode/l10n";


/** Map the details-panel action ids to runCommitAction's ids. */
const ACTION_ID_MAP: Record<string, string> = {
  "checkout": "checkout",
  "branch": "branch",
  "tag": "tag",
  "cherry-pick": "cherryPick",
  "revert": "revert",
  "reset": "reset",
  "copy-sha": "copySha",
};

/** Commits per page. The first page lands fast; more stream in on scroll. */
const PAGE_SIZE = 500;
/** A full object name, sha-1 or sha-256: what a combined file's revisions must be (#161). */
const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// The FIRST page is deliberately small so the graph paints fast on open (a
// 500-commit log + full lane layout was the bulk of the first-paint cost);
// deeper history streams in via loadMore as you scroll.
const FIRST_PAGE_SIZE = 150;
/** Debounce repo-change rebuilds (a rebase touches many refs in a burst). */
const REFRESH_DEBOUNCE_MS = 300;

/**
 * The singleton commit-graph panel: one editor-area WebviewPanel that streams
 * `git log --all`, lays it out with the engine, decorates rows with ref chips,
 * pages on scroll, and rebuilds (debounced) when the active repo changes.
 */
/**
 * Whether files in this window are on the machine running VS Code's UI, so the
 * OS file manager (revealFileInOS) can show them. In a Remote-SSH, WSL or
 * container window the extension and the files are on the remote side, and VS
 * Code for the Web has no file manager at all.
 */
function hasLocalFileManager(): boolean {
  return !vscode.env.remoteName && vscode.env.uiKind !== vscode.UIKind?.Web;
}

/** The changed-file menu's actions (#172) this window can carry out. */
function fileActionsHere(): FileActionId[] {
  const all: FileActionId[] = ["openFile", "reveal", "revealInOS", "copyPath", "copyRelativePath", "history"];
  return hasLocalFileManager() ? all : all.filter((a) => a !== "revealInOS");
}

export class CommitGraphPanel {
  private static current: CommitGraphPanel | undefined;
  private static currentPanel: vscode.WebviewPanel | undefined;

  /** True while the graph panel exists. */
  static get isOpen(): boolean {
    return CommitGraphPanel.currentPanel !== undefined;
  }


  /**
   * Open (or focus) the Commit Graph. `column` lets callers put it *beside* the
   * code instead of over it — what a blame-annotation reveal wants, so the file
   * and the commit stay on screen together.
   */
  static show(
    repos: RepoManager,
    extensionUri: vscode.Uri,
    column: vscode.ViewColumn = vscode.ViewColumn.Active,
  ): void {
    if (CommitGraphPanel.currentPanel) {
      // Already open: focus it where it is rather than moving the user's layout.
      CommitGraphPanel.currentPanel.reveal(undefined, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "gitstudio.commitGraph",
      l10n.t("Commit Graph"),
      { viewColumn: column, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      },
    );
    CommitGraphPanel.currentPanel = panel;
    const host = new CommitGraphPanel(panel.webview, repos, extensionUri);
    CommitGraphPanel.current = host;
    panel.onDidDispose(() => {
      host.dispose();
      if (CommitGraphPanel.current === host) {
        CommitGraphPanel.current = undefined;
      }
      CommitGraphPanel.currentPanel = undefined;
    });
  }

  /**
   * Attach a graph host to an arbitrary webview — used by the Commits sidebar
   * view, which renders the SAME graph inline. The caller owns the returned
   * instance's lifecycle (call dispose() when its view goes away).
   */
  static forView(
    webview: vscode.Webview,
    repos: RepoManager,
    extensionUri: vscode.Uri,
    opts?: { sidebar?: boolean; layout?: "dock" | "side" },
  ): CommitGraphPanel {
    return new CommitGraphPanel(
      webview,
      repos,
      extensionUri,
      !!opts?.sidebar,
      opts?.layout ?? "dock",
    );
  }

  /**
   * Open (or focus) the graph, then select + reveal a commit and its details.
   *
   * @deprecated The editor-tab graph is superseded by the bottom-panel graph
   * (`gitstudio.commitPanel`), which shows the graph and the commit details
   * side by side without consuming an editor tab. Prefer the
   * `gitstudio.revealCommitInGraph` command. Retained so an existing keybinding
   * or a pinned editor tab keeps working.
   */
  static revealCommit(
    repos: RepoManager,
    extensionUri: vscode.Uri,
    sha: string,
    column: vscode.ViewColumn = vscode.ViewColumn.Active,
  ): void {
    CommitGraphPanel.show(repos, extensionUri, column);
    CommitGraphPanel.current?.reveal(sha);
  }

  private readonly disposables: vscode.Disposable[] = [];
  private loadController: AbortController | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  /** A working-tree-only change waiting to be looked at (see onRepoChange). */
  private wipTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last graphInit carried an Uncommitted changes row. */
  private wipShown = false;

  /** Rows already sent to the webview (for sha→record action lookups). */
  private records = new Map<string, CommitRecord>();
  /** All loaded input commits (for incremental relayout on append). */
  private loaded: GraphInputCommit[] = [];
  private refsBySha = new Map<string, GitRef[]>();
  /** Every ref of the last loadRefs, for the picker and for pruning. */
  private refs: GitRef[] = [];
  /** False when that listing threw or found nothing — then `refs` is not the
   *  repository's list, and must not prune a stored selection (see loadInitial). */
  private refsListed = false;
  private refList: GraphRefEntry[] = [];
  /** Sends the picker's list only when it differs from the one this webview
   *  already has — see postInit. */
  private readonly refListCourier = new RefListCourier();
  /**
   * The branch filter the loaded pages were walked with (issue #30) — pruned
   * against the refs that existed at load time, null for everything. Stored
   * per repository in the RefFilterStore; this is the applied copy, presets
   * still symbolic ("Current branch" is CURRENT_BRANCH, not a branch name).
   */
  private refFilter: GraphRefFilter = null;
  /** What that filter walks for this load — resolved against this load's
   *  ref listing, HEAD only when detached (filterWalk). Every page, the
   *  chips and a reveal's reach question read this one value. */
  private walk: FilterWalk = { refs: null, head: true };
  /** The file or folder whose history the graph shows (#172), relative to the
   *  repository root. For this graph and this repository only, never stored. */
  private pathFilter: string | undefined;
  private hasAnyRemote = false;
  private currentHeadSha = "";
  private nextSkip = 0;
  private hasMore = false;
  private ready = false;
  /** True once a graphInit with real rows has reached the webview. */
  private initialized = false;
  /**
   * The commit THIS surface is currently showing — updated when the host
   * reveals one and when the user selects one inside the graph. Callers dedupe
   * against this live value rather than remembering what they last asked for,
   * which goes stale the moment the graph moves on.
   */
  private shown: string | undefined;
  /** Mirrors the webview's details-dock visibility (see detailsOpen). */
  private detailsVisible = false;
  private repoRoot: string | undefined;
  /** A sha to reveal once the first page is loaded (from the Commits view). */
  private pendingReveal: string | undefined;
  /** Which of the details pane's diffs is open, by its tabs (#158). */
  private readonly activeFile = new ActiveFileTracker();

  private constructor(
    private readonly webview: vscode.Webview,
    private readonly repos: RepoManager,
    private readonly extensionUri: vscode.Uri,
    /** Sidebar mode: loads the compact <gitstudio-commit-rail> bundle. */
    private readonly sidebar = false,
    /** Full-surface split axis: details docked under, or beside, the graph. */
    private readonly layout: "dock" | "side" = "dock",
  ) {
    const nonce = getNonce();
    webview.html = getGraphHtml(
      webview,
      extensionUri,
      nonce,
      sidebar ? "graph-sidebar" : "graph",
      this.layout,
    );

    this.disposables.push(
      webview.onDidReceiveMessage((msg: GraphWebviewMessage) =>
        this.onMessage(msg),
      ),
      this.repos.onDidChange((e) => this.onRepoChange(e)),
      // A page that is up repaints its authors when the switch flips; one
      // still loading hears it with its "ready" (onMessage).
      onGravatarSettingChange(() => {
        if (this.ready) this.postAvatarPrefs();
      }),
    );
    // The branch filter is one selection per repository, shared by every graph
    // surface in the window. A change made in the Commits sidebar has to reach
    // the bottom panel too — and the surface that made it reloads through this
    // same event, so a change has one path to a reload.
    const store = getRefFilterStore();
    if (store) {
      const off = store.onDidChange((root) => {
        // The same REPOSITORY, however its root was reached (sameRepo).
        if (store.sameRepo(root, this.repoRoot) && this.ready) void this.loadInitial();
      });
      this.disposables.push({ dispose: off });
    }
    // The details pane lights the file whose diff is open (#158): switching
    // to another of its diffs' tabs moves the light, closing the last puts it
    // out. The Commits rail has no pane.
    if (!sidebar) this.disposables.push(followTabs(this.activeFile, () => this.postActiveFile()));
    // View as Tree / View as List (#81) is one choice for every graph with a
    // details pane: a change made in one reaches the others' open panes. The
    // Commits rail has no pane, and is told nothing.
    const layouts = getFilesLayoutStore();
    if (layouts && !sidebar) {
      const off = layouts.onDidChange((layout) => {
        if (this.ready) this.post({ type: "filesLayout", layout });
      });
      this.disposables.push({ dispose: off });
    }
  }

  // ── Webview messages ───────────────────────────────────────────────────────

  private onMessage(msg: GraphWebviewMessage): void {
    switch (msg.type) {
      case "ready":
        this.ready = true;
        // Before the first rows, so an author is never looked up on a page
        // whose user turned lookups off (`gitstudio.avatars.gravatar`).
        this.postAvatarPrefs();
        // …and with the shared View as Tree / View as List choice, once one
        // has been made, so a new graph or a reloaded page starts with it.
        this.postFilesLayout();
        // A (re)loaded page has no ref list, whatever was sent to the one
        // before it: the next graphInit carries it whole.
        this.refListCourier.forget();
        void this.loadInitial();
        break;
      case "loadMore":
        void this.loadMore();
        break;
      case "refresh":
        void this.loadInitial();
        break;
      case "reorderCommits":
        void this.reorderCommits(msg.order, msg.updateRefs);
        break;
      case "selectCommit":
      case "openCommit":
        this.shown = msg.sha;
        // One commit now: a pending "N commits selected" answer is for a selection that is gone.
        this.summary.cancel();
        this.summaryFiles.cancel();
        void this.pushCommitDetails(msg.sha);
        break;
      case "selectCommits": {
        // Several commits (or none) — issue #32. No one commit is showing.
        this.shown = undefined;
        const shas = selectedCommits(msg.shas);
        void this.pushCommitsSummary(shas);
        void this.pushCommitsFiles(shas);
        break;
      }
      case "contextMenu": {
        // One commit's menu, or — with `shas` — the menu for a selection of
        // several (issue #32). graphSelection decides which, for every door.
        const t = menuTarget(msg);
        void (t.kind === "many" ? this.openMultiMenu(t.shas, msg.x, msg.y) : this.openCommitMenu(msg.sha, msg.x, msg.y));
        break;
      }
      case "action":
        void this.openCommitMenu(msg.sha, -1, -1);
        break;
      case "commitMenuAction": {
        const t = menuTarget(msg);
        void (t.kind === "many" ? this.runMultiMenuAction(t.shas, msg.id) : this.runCommitMenuAction(msg.sha, msg.id));
        break;
      }
      case "openWorkspaceFile":
        void this.openWorkspaceFile(msg.path);
        break;
      case "fileAction":
        void this.runFileAction(msg.action, msg.path, !!msg.dir);
        break;
      case "openFile":
        void this.doOpenFile(msg.sha, msg.path, !!msg.wip, msg.oldPath, msg.status, !!msg.preserveFocus);
        break;
      case "openCombinedFile":
        void this.openCombinedFile(msg);
        break;
      case "commitAction":
        void this.doCommitAction(msg.action, msg.sha);
        break;
      case "copyText":
        void this.doCopy(msg.text);
        break;
      case "requestStats":
        void this.pushRowStats(msg.shas);
        break;
      case "requestContains":
        void this.pushContains(msg.sha);
        break;
      case "detailsVisibility":
        this.detailsVisible = msg.open;
        break;
      case "setRefFilter":
        void this.setRefFilter(msg.refs);
        break;
      case "clearPathFilter":
        void this.setPathFilter(undefined);
        break;
      case "setFilesLayout":
        // Every graph hears it back through the store, this one included.
        void getFilesLayoutStore()?.set(msg.layout);
        break;
      case "checkoutRef":
        // The chip menu's "Checkout <ref>": the same arm, with the same
        // questions, as the commit menu's item of that name — by the full
        // name the webview resolved through the ref list, never the chip's
        // short one.
        void this.runCommitMenuAction(msg.sha, refActionId(msg.fullName));
        break;
      case "mergeRef":
        // The chip menu's "Merge <ref> into <current>" (issue #141): the
        // branch menus' own command, by the full name the webview resolved —
        // so the same question first, Stash & Retry over work in the way,
        // the conflict report, Undo, and git's own merge message ("Merge
        // branch 'x' into y"). The graph follows the repository's change.
        void Promise.resolve(
          vscode.commands.executeCommand("gitstudio.branch.merge", {
            ref: {
              name: msg.name,
              type: msg.kind === "tag" ? "tag" : msg.kind === "remoteHead" ? "remote" : "head",
              fullName: msg.fullName,
              sha: msg.sha,
              isCurrent: false,
            },
          }),
        ).then(() => this.scheduleRefresh(), () => undefined);
        break;
      case "mergeRefInto":
        // The chip menu's "Merge <ref> into…" (issue #173): the merge-into
        // command, which asks for the target branch — so the same picker,
        // questions, fast-forward without a checkout, checkout and merge
        // doors and Undo as the branch menu's item. By the full name.
        void Promise.resolve(
          vscode.commands.executeCommand("gitstudio.branch.mergeInto", {
            ref: {
              name: msg.name,
              type: msg.kind === "tag" ? "tag" : msg.kind === "remoteHead" ? "remote" : "head",
              fullName: msg.fullName,
              sha: msg.sha,
              isCurrent: msg.kind === "currentHead",
            },
          }),
        ).then(() => this.scheduleRefresh(), () => undefined);
        break;
      case "openInGraph":
        // Sidebar rail → promote into the BOTTOM PANEL graph (the split view
        // beside the terminal), which supersedes the old editor-tab graph.
        void vscode.commands.executeCommand("gitstudio.revealCommitInGraph", msg.sha);
        break;
    }
  }

  private post(message: GraphHostMessage): void {
    void this.webview.postMessage(message);
  }

  /** The shared View as Tree / View as List choice, if one has been made (see filesLayoutStore.ts). */
  private postFilesLayout(): void {
    const layout = this.sidebar ? undefined : getFilesLayoutStore()?.get();
    if (layout) this.post({ type: "filesLayout", layout });
  }

  /**
   * Which file's diff is open, for the pane to light (#158) — in the
   * repository the pane is showing: a working tree's changes have the same
   * sha in every repository.
   */
  private postActiveFile(): void {
    const a = this.activeFile.active(this.repos.getActive()?.root);
    this.post(a ? { type: "activeFile", sha: a.sha, path: a.path } : { type: "activeFile" });
  }

  /** A commit's details, and which of its files' diff is open. */
  private postDetails(details: CommitDetailsPayload | null): void {
    this.post({ type: "commitDetails", details });
    if (details) this.postActiveFile();
  }

  /** Tell the page whether it may look authors' pictures up (see avatarPrefs.ts). */
  private postAvatarPrefs(): void {
    this.post({ type: "avatarPrefs", gravatar: gravatarAllowed() });
  }

  /**
   * Post a graphInit, with the picker's ref list only when it changed.
   *
   * The list is every branch and tag — about 1 MB on a repository with ten
   * thousand tags — and it rode on every graphInit: every debounced refresh,
   * every filter change, almost always identical. The webview keeps the last
   * one it was given (applyGraphInitRefs), so an unchanged list is left out.
   */
  private postInit(init: Omit<GraphInitMessage, "type" | "refList">, list: GraphRefEntry[]): void {
    // The changed-file menu's actions this window carries out (#172) ride on every init.
    init = { ...init, fileActions: fileActionsHere() };
    const refList = this.refListCourier.take(list);
    this.post({ type: "graphInit", ...init, ...(refList ? { refList } : {}) });
  }

  /** Best-effort: resolve real author photos and push them to the webview to
   * replace the Gravatar/initials placeholders. Never blocks or fails the graph
   * — no resolver, no GitHub connection, or a network error just leaves the
   * placeholders in place. */
  private async loadAuthorAvatars(
    active: RepoEntry,
    signal: AbortSignal,
  ): Promise<void> {
    const resolver = getAuthorAvatarResolver();
    if (!resolver) {
      return;
    }
    try {
      const avatars = await resolver.resolve(active);
      if (signal.aborted || active.root !== this.repoRoot) {
        return;
      }
      if (Object.keys(avatars).length > 0) {
        this.post({ type: "authorAvatars", avatars });
      }
    } catch {
      /* best-effort — placeholders remain */
    }
  }

  // ── Loading & layout ───────────────────────────────────────────────────────

  /**
   * A repository change: a reload only when history can have moved (refs,
   * an operation, another repository) or the Uncommitted changes row comes
   * or goes; otherwise at most that row's details (planGraphRefresh). A save
   * or a window focus used to re-read the log, the refs and the layout of
   * every graph surface.
   */
  private onRepoChange(e: RepoChangeEvent | undefined): void {
    if (planGraphRefresh(e, { shown: false, wanted: false, detailsOnWip: false }) === "reload") {
      this.scheduleRefresh();
      return;
    }
    if (this.wipTimer !== undefined) clearTimeout(this.wipTimer);
    this.wipTimer = setTimeout(() => {
      this.wipTimer = undefined;
      this.checkWip(e);
    }, REFRESH_DEBOUNCE_MS);
  }

  private checkWip(e: RepoChangeEvent | undefined): void {
    // A reload already on its way, or under way, answers this too.
    if (!this.ready || !this.initialized || this.refreshTimer !== undefined) return;
    const active = this.repos.getActive();
    if (!active || active.root !== this.repoRoot) {
      this.scheduleRefresh();
      return;
    }
    const plan = planGraphRefresh(e, {
      shown: this.wipShown,
      wanted: this.wipWanted(active),
      detailsOnWip: this.shown === UNCOMMITTED_SHA,
    });
    if (plan === "reload") void this.loadInitial();
    else if (plan === "wipDetails") this.pushWipDetails(active);
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.ready) {
        void this.loadInitial();
      }
    }, REFRESH_DEBOUNCE_MS);
  }

  /** Fresh first page: resets all state and reposts a full graphInit. */
  private async loadInitial(): Promise<void> {
    this.loadController?.abort();
    const controller = new AbortController();
    this.loadController = controller;

    const active = this.repos.getActive();
    if (!active) {
      this.wipShown = false;
      this.records.clear();
      this.loaded = [];
      this.refsBySha.clear();
      this.refs = [];
      this.refList = [];
      this.refFilter = null;
      this.walk = { refs: null, head: true };
      this.nextSkip = 0;
      this.hasMore = false;
      // Not "No commits yet": there is no repository to have any. And while
      // discovery is still running, not "No repository open" either — the
      // Changes view above the rail says "Looking for a repository…" at that
      // moment, and settling fires onDidChange, which lands back here.
      const discovering = this.repos.isDiscovering();
      this.postInit(
        {
          rows: [],
          head: "",
          totalColumns: 1,
          hasMore: false,
          ...(discovering ? { discovering: true } : { noRepo: true }),
          refFilter: null,
        },
        [],
      );
      return;
    }

    // Another repository's folder is no filter of this one's.
    if (this.repoRoot !== active.root) this.pathFilter = undefined;
    this.repoRoot = active.root;
    this.records.clear();
    this.loaded = [];
    this.nextSkip = 0;
    // Rows in the webview are about to be replaced — until the new graphInit
    // lands, a reveal has nothing to select and must queue (see reveal()).
    this.initialized = false;

    try {
      const store = getRefFilterStore();
      const wanted = store ? store.get(active.root) : this.refFilter;
      let page: GraphInputCommit[];
      if (wanted) {
        // A filter names refs, and a remembered ref can be gone by now. The
        // ref list is what prunes it, so under a filter the refs come FIRST
        // and the log walks the pruned set — a page walked against the stored
        // list and a trigger describing the pruned one would disagree the one
        // time it matters (every remembered ref deleted: the walk would show
        // HEAD alone under a label saying "All branches").
        await this.loadRefs(active);
        if (controller.signal.aborted) {
          return;
        }
        if (this.refsListed) {
          this.refFilter = normalizeRefFilter(wanted, this.refs);
          if (store && !sameRefFilter(this.refFilter, wanted)) {
            // Dropped silently, and forgotten silently: no change event, this
            // load is already the reload.
            void store.set(active.root, this.refFilter, { silent: true });
          }
        } else {
          // The listing threw or found nothing, so there is no list to prune
          // against — an empty one prunes EVERY remembered ref, and writing
          // that back turned one failed for-each-ref into a forgotten
          // selection. Applied as stored (the walk's --ignore-missing takes a
          // gone ref); the store keeps its value for a load that can prune.
          this.refFilter = wanted;
        }
        // Resolved against the listing just read: a preset means the branch
        // HEAD is on NOW, and an attached HEAD is walked only when ticked.
        this.walk = filterWalk(this.refFilter, this.refList, this.refs);
        page = await this.readPage(active, 0, controller.signal, FIRST_PAGE_SIZE);
      } else {
        this.refFilter = null;
        this.walk = { refs: null, head: true };
        // Refs (for-each-ref + stash) and the first log page run CONCURRENTLY —
        // refs no longer block the log spawn. buildRows needs both, but they
        // land together.
        [, page] = await Promise.all([
          this.loadRefs(active),
          this.readPage(active, 0, controller.signal, FIRST_PAGE_SIZE),
        ]);
      }
      if (controller.signal.aborted) {
        return;
      }
      this.loaded = page;
      this.nextSkip = page.length;
      this.hasMore = page.length === FIRST_PAGE_SIZE;

      // GitKraken-style WIP node: when the working tree is dirty, prepend a
      // synthetic "Uncommitted changes" commit parented on HEAD so it sits at
      // the top of the graph with a lane down to HEAD.
      this.injectWipNode(active);

      const { rows, totalColumns } = this.buildRows(this.loaded);
      this.postInit(
        {
          rows,
          head: this.currentHeadSha,
          totalColumns,
          hasMore: this.hasMore,
          // What the rows were walked from, full names only — the picker
          // ticks these — and the preset they stand for, when they do.
          refFilter: this.walk.refs,
          ...(this.walk.preset ? { refPreset: this.walk.preset } : {}),
          ...(this.pathFilter ? { pathFilter: this.pathFilter } : {}),
        },
        this.refList,
      );
      // Rows now exist in the webview — reveals can land. Must be set BEFORE
      // the flush below, or the replayed reveal would just re-queue itself.
      this.initialized = true;
      // Flush a queued reveal (e.g. from a blame click or a Commits-view
      // click). Later reveals overwrite the pending one, so the commit the user
      // clicked LAST is the one that wins.
      if (this.pendingReveal) {
        const sha = this.pendingReveal;
        this.pendingReveal = undefined;
        this.reveal(sha);
      }
      // Which commits may be reordered by dragging (issue #18). Sent after
      // graphInit so the rows exist to mark, and NOT awaited into the load path
      // — it is one local rev-list, but the graph must never wait on it.
      // Never under a path filter: a drag sends back the whole chain as drawn,
      // and commits that did not touch the path are not drawn.
      if (!this.pathFilter) void this.sendRebaseChain(active, controller.signal);
      // Real author photos (GitHub) land asynchronously and replace the
      // Gravatar/initials placeholders in place — never blocking the graph.
      void this.loadAuthorAvatars(active, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        // Distinguish a fresh/empty repo (no commits yet — a normal empty state)
        // from a real git failure, which deserves an error placeholder + Retry
        // rather than a silent "No commits yet" that looks like an empty repo.
        const msg = err instanceof Error ? err.message : String(err);
        const isEmptyRepo =
          /does not have any commits|bad default revision|unknown revision|ambiguous argument .HEAD./i.test(
            msg,
          );
        if (isEmptyRepo) {
          this.postInit({ rows: [], head: "", totalColumns: 1, hasMore: false, refFilter: null }, []);
        } else {
          this.post({ type: "graphError", message: msg });
        }
      }
    } finally {
      if (this.loadController === controller) {
        this.loadController = undefined;
      }
    }
  }

  /** Append the next page; relayout the full set so cross-page lanes connect. */
  private async loadMore(): Promise<void> {
    if (!this.hasMore || this.loadController) {
      return;
    }
    const active = this.repos.getActive();
    if (!active || active.root !== this.repoRoot) {
      return;
    }
    const controller = new AbortController();
    this.loadController = controller;
    const skip = this.nextSkip;
    try {
      const page = await this.readPage(active, skip, controller.signal);
      if (controller.signal.aborted) {
        return;
      }
      if (page.length === 0) {
        // History length was an exact multiple of the page size. The webview
        // disarmed its loadMore when it fired this request and only re-arms on
        // a rows/hasMore change — a silent return leaves it stuck showing
        // "loading older commits…" forever, so tell it the history ended.
        this.hasMore = false;
        this.post({
          type: "graphAppend",
          rows: [],
          totalColumns: 0,
          hasMore: false,
        });
        return;
      }
      this.nextSkip += page.length;
      this.hasMore = page.length === PAGE_SIZE;

      // Relayout the entire loaded DAG so a lane that spans the page boundary
      // keeps a continuous column/color, then emit only the new tail rows.
      const before = this.loaded.length;
      this.loaded = this.loaded.concat(page);
      const { rows, totalColumns } = this.buildRows(this.loaded);
      const appended = rows.slice(before);
      this.post({
        type: "graphAppend",
        rows: appended,
        totalColumns,
        hasMore: this.hasMore,
      });
    } catch {
      // Drop quietly; the next scroll re-arms loadMore.
    } finally {
      if (this.loadController === controller) {
        this.loadController = undefined;
      }
    }
  }

  /**
   * Tell the webview which commits it may reorder.
   *
   * Failure is silent by design: no chain means nothing is draggable, which is
   * exactly the state of a surface that never asked. A repo with no commits, no
   * upstream, or a git that predates the `update-ref` todo command all land
   * here, and none of them is worth an error banner over a feature the user may
   * not be reaching for.
   */
  /**
   * Local branches that may be CARRIED along a rewrite of `sha`.
   *
   * The branch being rebased is excluded, and that is not a nicety: git moves
   * it itself at the end, and naming it in an update-ref line makes the whole
   * rebase fail —
   *
   *   error: update_ref failed for ref 'refs/heads/main': cannot lock ref
   *   Failed to update the following refs with --update-refs: refs/heads/main
   *
   * HEAD's branch is always the top of the chain, so without this the option
   * would fail every single time it was used.
   */
  private carryableBranches(sha: string): string[] {
    return (this.refsBySha.get(sha) ?? [])
      .filter((r) => r.type === "head" && !r.isCurrent)
      .map((r) => r.name);
  }

  private async sendRebaseChain(
    active: RepoEntry,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const chain = await readRewritableChain(active.ctx.process, {
        signal,
        // A branch with thousands of unpushed commits does not need all of them
        // draggable; the cap only ever shortens the chain.
        maxCount: 500,
      });
      if (signal.aborted) {
        return;
      }
      // Local branch tips sitting on a rewritable commit, so the webview can
      // offer to carry them along. Remote-tracking refs and tags are excluded:
      // update-ref moves local branches, and moving a tag silently would be a
      // surprise nobody asked for.
      const branches: Record<string, string[]> = {};
      for (const sha of chain.shas) {
        const names = this.carryableBranches(sha);
        if (names.length > 0) {
          branches[sha] = names;
        }
      }
      this.post({
        type: "rebaseChain",
        shas: chain.shas,
        stop: chain.stop,
        base: chain.base,
        branches,
      });
    } catch {
      // See above — absent is a valid answer.
    }
  }

  /**
   * Apply a drag-reorder from the Commits list as a real rebase.
   *
   * Every guard here exists because this rewrites history from a POINTER
   * GESTURE. The order arrives from a webview that may have been looking at a
   * stale graph, so nothing it says is trusted: the chain is re-read from git
   * at this moment and the requested order must be exactly a permutation of it.
   * If a commit landed, a branch moved, or a fetch changed what is published
   * between the drag starting and the drop, the sets differ and this refuses
   * rather than rebasing something the user never saw.
   */
  private async reorderCommits(order: string[], mayUpdateRefs: boolean): Promise<void> {
    const active = this.repos.getActive();
    if (!active) {
      return;
    }

    if (await isRebaseInProgress(active.root)) {
      void vscode.window.showWarningMessage(
        l10n.t("GitStudio: a rebase is already in progress — finish or abort it first."),
      );
      return;
    }

    // Re-read rather than trust. See the note above.
    const chain = await readRewritableChain(active.ctx.process, { maxCount: 500 });
    const same =
      chain.shas.length === order.length &&
      new Set(chain.shas).size === order.length &&
      order.every((sha) => chain.shas.includes(sha));
    if (!same) {
      void vscode.window.showWarningMessage(
        l10n.t("GitStudio: the history changed while you were dragging — nothing was reordered."),
      );
      void this.loadInitial();
      return;
    }
    if (order.every((sha, i) => sha === chain.shas[i])) {
      return; // dropped back where it started
    }

    // A dirty tree makes git refuse mid-flight, which is a worse place to find
    // out. Say it before anything is rewritten.
    const status = await active.ctx.status.read();
    if (status.staged.length > 0 || status.unstaged.length > 0) {
      void vscode.window.showWarningMessage(
        l10n.t("GitStudio: commit or stash your changes before reordering — a rebase needs a clean working tree."),
      );
      return;
    }

    const branches = order.flatMap((sha) => this.carryableBranches(sha));
    // The HOST decides whether the carry question is worth asking. The webview
    // sends its own view of this, but its refs can be a graph-load behind — and
    // if they are, silently not offering to carry a branch that exists is worse
    // than asking a question that turns out to be easy.
    void mayUpdateRefs;
    const carry =
      branches.length > 0
        ? await this.askCarryBranches(order.length, branches)
        : await this.askReorder(order.length);
    if (carry === undefined) {
      return; // cancelled
    }

    const rows = order.map((sha) => ({
      sha,
      action: "pick",
      subject: this.records.get(sha)?.subject ?? "",
      branches: carry ? this.carryableBranches(sha) : undefined,
    }));
    const built = buildRebasePlan(rows, { updateRefs: carry });
    if (!built.ok) {
      // A reorder is all picks, so no refusal here is a plan the user composed:
      // it is a request this door built wrong, and filed as one.
      reportRebaseFailure(l10n.t("Reorder plan refused"), {
        status: "failed",
        message: built.message,
        ...(built.expected ? { expected: true as const } : {}),
      });
      void vscode.window.showErrorMessage(l10n.t("GitStudio: {0}", built.message));
      return;
    }

    const ledger = this.repos.getUndoLedger();
    const run = () =>
      runRebasePlan(active.root, {
        base: chain.base ?? "--root",
        todo: built.todo,
        rewords: built.rewords,
      });
    // The branches it carries go back with it on Undo: the envelope's scope
    // records every local branch before the op and what it moved after
    // (issue #32's sibling: Drop and Squash carry the same way).
    const outcome = ledger ? await ledger.runWithUndo(active, l10n.t("Reorder {0} commits", order.length), run) : await run();

    if (outcome.status === "done") {
      vscode.window.setStatusBarMessage(l10n.t("$(check) Reordered"), 3000);
    } else if (outcome.status === "stopped") {
      // Reordering can genuinely conflict — two commits touching the same lines
      // in the other order. git leaves the rebase open for the user to finish.
      notifyPaused(
        outcome.reason === "conflict"
          ? l10n.t("GitStudio: reordering hit a conflict — resolve it, then continue or abort the rebase.")
          : l10n.t("GitStudio: the rebase stopped and needs you — continue or abort it."),
      );
    } else {
      void vscode.window.showErrorMessage(
        l10n.t("GitStudio: reorder failed{0}", outcome.message ? ` — ${outcome.message}` : ""),
      );
    }
    this.scheduleRefresh();
  }

  /** Confirm a reorder that touches only this branch. */
  private async askReorder(count: number): Promise<boolean | undefined> {
    const picked = await promptPick({
      title: count === 1 ? l10n.t("Reorder 1 commit?") : l10n.t("Reorder {0} commits?", count),
      hint: l10n.t("They are rewritten, so they get new identities. Undo is available afterwards."),
      choices: [
        { id: "go", label: l10n.t("Reorder"), icon: "git-commit" },
        { id: "no", label: l10n.t("Cancel"), icon: "close" },
      ],
    });
    return picked === "go" ? false : undefined;
  }

  /**
   * Confirm, and ask whether other branches should come along.
   *
   * Worth asking rather than assuming either way: leaving them behind is not
   * "no change" — they end up pointing at commits that are no longer in this
   * branch's history — but moving refs the user did not name is not something
   * to do silently either.
   */
  private async askCarryBranches(
    count: number,
    branches: string[],
  ): Promise<boolean | undefined> {
    const names = branches.slice(0, 3).join(", ") +
      (branches.length > 3 ? ` and ${branches.length - 3} more` : "");
    const picked = await promptPick({
      title: count === 1 ? l10n.t("Reorder 1 commit?") : l10n.t("Reorder {0} commits?", count),
      hint: `${names} point into this range.`,
      choices: [
        {
          id: "carry",
          label: l10n.t("Reorder and move those branches"),
          icon: "git-branch",
          description: l10n.t("They follow onto the rewritten commits."),
        },
        {
          id: "only",
          label: l10n.t("Reorder this branch only"),
          icon: "git-commit",
          description: l10n.t("They keep pointing at the commits as they are now."),
        },
        { id: "no", label: l10n.t("Cancel"), icon: "close" },
      ],
    });
    if (picked === "carry") return true;
    if (picked === "only") return false;
    return undefined;
  }

  private async readPage(
    active: RepoEntry,
    skip: number,
    signal: AbortSignal,
    limit: number = PAGE_SIZE,
  ): Promise<GraphInputCommit[]> {
    const page: GraphInputCommit[] = [];
    for await (const commit of active.ctx.log.streamCommits({
      revRange: "--all",
      // The branch filter: every page of one load walks the same ticked set,
      // so skip-based paging stays consistent across the load.
      refs: this.walk.refs ?? undefined,
      head: this.walk.head,
      // git rewrites parents to the nearest commit that touched the path, so
      // the lanes join up without the commits in between (#172).
      ...(this.pathFilter ? { paths: [literalPathspec(this.pathFilter)] } : {}),
      maxCount: limit,
      skip,
      signal,
    })) {
      if (signal.aborted) {
        break;
      }
      this.records.set(commit.sha, commit);
      page.push({ sha: commit.sha, parents: commit.parents });
    }
    return page;
  }

  /**
   * The Branches picker changed the filter. Remember it for this repository;
   * the store's change event is what reloads every surface showing it, this
   * one included (see the constructor). Without a store — a host constructed
   * before activation installed one — the selection lives here for the
   * session and the reload is direct.
   */
  private async setRefFilter(refs: GraphRefFilter): Promise<void> {
    const active = this.repos.getActive();
    if (!active) {
      return;
    }
    const store = getRefFilterStore();
    if (store) {
      await store.set(active.root, refs);
      return;
    }
    this.refFilter = refs && refs.length > 0 ? refs : null;
    await this.loadInitial();
  }

  /** Show only the commits that changed `path` (#172), or every one again. */
  private async setPathFilter(path: string | undefined): Promise<void> {
    if (path === this.pathFilter) return;
    this.pathFilter = path;
    await this.loadInitial();
  }

  private async loadRefs(active: RepoEntry): Promise<void> {
    this.refsBySha.clear();
    this.currentHeadSha = "";
    this.hasAnyRemote = false;
    let refs: GitRef[] = [];
    try {
      refs = await listGraphRefs(active.ctx);
    } catch {
      refs = [];
    }
    this.refs = refs;
    this.refsListed = refs.length > 0;
    this.refList = refEntries(refs);
    for (const ref of refs) {
      if (ref.type === "stash") {
        continue;
      }
      if (ref.type === "remote") {
        this.hasAnyRemote = true;
      }
      const list = this.refsBySha.get(ref.sha);
      if (list) {
        list.push(ref);
      } else {
        this.refsBySha.set(ref.sha, [ref]);
      }
      if (ref.type === "head" && ref.isCurrent) {
        this.currentHeadSha = ref.sha;
      }
    }
    if (!this.currentHeadSha) {
      // No branch is current: HEAD is detached (or unborn). It still sits on
      // a commit, and that is what `head` means to the webview — without it
      // the header read "no commits yet" over a hundred and fifty of them,
      // and the rail lost its Jump to HEAD. rev-parse prints "HEAD" itself on
      // an unborn branch, so only a real object name is taken.
      try {
        this.currentHeadSha = await active.ctx.refs.headCommit();
      } catch {
        /* no HEAD to point at — the header says so */
      }
    }
  }

  /**
   * Lays the DAG out and decorates each row into a WireRow. The metadata/ref
   * denormalization is the shared, host-agnostic `buildWireRows` — the same
   * transformation the desktop main process reuses.
   */
  private buildRows(commits: GraphInputCommit[]): {
    rows: WireRow[];
    totalColumns: number;
  } {
    const layout = computeGraphLayout(commits, { colorCount: 8 });
    const rows = buildWireRows({
      rows: layout.rows,
      records: this.records,
      // Every ref on a drawn commit, whatever the filter: it picks which
      // HISTORY is drawn, and where a branch (#187) or a tag (#159) points is
      // a fact about the commit, as under All.
      refsBySha: this.refsBySha,
    });
    return { rows, totalColumns: layout.totalColumns };
  }

  // ── Commit interactions ────────────────────────────────────────────────────

  /** Open the commit actions as an IN-GRAPH popover at (x, y) — no native
   *  quick-pick. x < 0 means "position near the selected row" (keyboard menu). */
  private async openCommitMenu(sha: string, x: number, y: number): Promise<void> {
    // Asking git whether the commit can be dropped (issue #32) takes a
    // moment; a second right-click in that moment wins, rather than the first
    // menu landing late on top of it.
    const seq = ++this.menuSeq;
    // The Uncommitted changes row is not a commit. Its menu offered the commit
    // menu anyway, and every item ran git on the all-zeros sha: Checkout and
    // Detach said "unable to read tree (0000000)", Create Branch "not a valid
    // branch point" — crash reports #21 and #23. Its menu is the details
    // pane's own for that row, and goes where that pane's buttons go.
    if (sha === UNCOMMITTED_SHA) {
      this.post({
        type: "commitMenu",
        sha,
        x,
        y,
        title: l10n.t("Uncommitted changes"),
        items: [
          { id: "commit", label: l10n.t("Commit…"), icon: "git-commit" },
          { id: "stash", label: l10n.t("Stash"), icon: "archive" },
        ],
      });
      return;
    }
    const active = this.repos.getActive();
    const items = active ? await commitMenuItemsFor(active.ctx, sha) : commitMenuItems();
    if (seq !== this.menuSeq) {
      return;
    }
    const record = this.records.get(sha);
    this.post({
      type: "commitMenu",
      sha,
      x,
      y,
      title: `${sha.slice(0, 7)} · ${record?.subject ?? ""}`.trim(),
      // Refs on this row first ("Checkout main"), then the commit-scoped actions.
      items: [...refMenuItems(this.refsToWire(sha)), ...items],
    });
  }

  /** Bumped per menu request; see openCommitMenu. */
  private menuSeq = 0;

  /**
   * The menu for a selection of several commits (issue #32), at (x, y). What
   * applies is asked of git; a later right-click wins, as for one commit.
   */
  private async openMultiMenu(shas: string[], x: number, y: number): Promise<void> {
    const seq = ++this.menuSeq;
    const active = this.repos.getActive();
    if (!active) return;
    const items = await multiCommitMenuItemsFor(active.ctx, shas);
    if (seq !== this.menuSeq) return;
    this.post({
      type: "commitMenu",
      sha: shas[0],
      shas,
      x,
      y,
      title: `${shas.length} commits selected`,
      items,
    });
  }

  /** Only the newest selection is answered, once it settles (host-bridge/settleLatest). */
  private readonly summary = new SettleLatest();

  /**
   * The details pane's "N commits selected" summary (issue #32) asks what can
   * be done to them: the same items as their right-click menu. Shift+Down held
   * over twenty rows is twenty selections, and each would walk the branch
   * three ways, so only the one it stops on is asked — the desktop's pane
   * asks through the same SettleLatest.
   */
  private async pushCommitsSummary(shas: string[]): Promise<void> {
    const active = this.repos.getActive();
    if (!active || shas.length < 2) {
      this.summary.cancel();
      return;
    }
    const items = await this.summary.run(() => multiCommitMenuItemsFor(active.ctx, shas));
    if (items) this.post({ type: "commitsSummary", shas, items });
  }

  /** Only the newest selection's files are read, once it settles, as its actions are. */
  private readonly summaryFiles = new SettleLatest();

  /**
   * The files a multi-selection changed, as one change (#161), for the
   * summary's Files list. Asked through its own SettleLatest, so a slow read
   * never holds up the actions, and Shift+Down over twenty rows reads once.
   */
  private async pushCommitsFiles(shas: string[]): Promise<void> {
    const active = this.repos.getActive();
    if (!active || shas.length < 2) {
      this.summaryFiles.cancel();
      return;
    }
    const files = await this.summaryFiles.run(() =>
      // A git failure is said in the pane, as one commit's unreadable files are.
      combinedChanges(active.ctx.process, shas).then(
        (files) => ({ files }),
        () => ({ failed: true as const }),
      ),
    );
    if (files) this.post({ type: "commitsFiles", shas, ...files });
  }

  /**
   * Open a file of the selection's combined change (#161): the file before
   * the first selected commit that changed it, against after the last. The
   * revisions come back from the page, so only full shas (or the empty tree)
   * are taken: anything else is not a revision this pane handed out.
   */
  private async openCombinedFile(msg: {
    key: string;
    path: string;
    oldPath?: string;
    status?: string;
    from: string;
    to: string;
    preserveFocus?: boolean;
  }): Promise<void> {
    const active = this.repos.getActive();
    if (!active || typeof msg.path !== "string" || msg.path === "" || typeof msg.key !== "string") return;
    const full = (rev: unknown): boolean => isCommitSha(rev) && FULL_SHA.test(rev);
    if (!full(msg.to) || !(msg.from === EMPTY_TREE || full(msg.from))) return;
    const oldPath = typeof msg.oldPath === "string" && msg.oldPath !== "" ? msg.oldPath : undefined;
    const fileName = msg.path.split("/").pop() || msg.path;
    const sides = commitChangeSides({ sha: msg.to, parent: msg.from, path: msg.path, oldPath, status: msg.status });
    const title =
      msg.from === EMPTY_TREE
        ? `${fileName} (${msg.to.slice(0, 7)})`
        : `${fileName} (${msg.from.slice(0, 7)} ↔ ${msg.to.slice(0, 7)})`;
    const original = revisionSideUri(active.root, msg.path, sides.left);
    const modified = revisionSideUri(active.root, msg.path, sides.right);
    // Lit in the summary's list while its tab is the open one (#158).
    this.activeFile.open({
      root: active.root,
      sha: msg.key,
      path: msg.path,
      original: original.toString(),
      modified: modified.toString(),
      title,
    });
    this.postActiveFile();
    await openDiff(original, modified, title, { preview: true, ...(msg.preserveFocus ? { preserveFocus: true } : {}) }, "graph");
  }

  /** Run an item of the several-commit menu or summary. */
  private async runMultiMenuAction(shas: string[], id: string): Promise<void> {
    const active = this.repos.getActive();
    if (!active || !id) return;
    const ledger = this.repos.getUndoLedger();
    const undo = ledger
      ? <T>(label: string, fn: () => Promise<T>, opts?: UndoOptions) => ledger.runWithUndo(active, label, fn, opts)
      : undefined;
    const changed = await runMultiCommitAction(
      id,
      active.ctx,
      shas,
      { compare: (base, head) => ComparePanel.show(this.repos, this.extensionUri, base, head) },
      undo,
    );
    if (changed) {
      this.scheduleRefresh();
    }
  }

  /** Run the action the user picked in the in-graph commit popover. */
  private async runCommitMenuAction(sha: string, id: string): Promise<void> {
    const active = this.repos.getActive();
    if (!active || !id) {
      return;
    }
    // Whatever a page sends for the Uncommitted changes row, no commit action
    // runs on it (see openCommitMenu): its own menu's items, like the details
    // pane's, go to the stash command or to Changes.
    if (sha === UNCOMMITTED_SHA) {
      await this.doCommitAction(id, sha);
      return;
    }
    // "Start interactive rebase here" is its own flow (spawns a terminal + opens
    // the rebase webview), not a runCommitAction case.
    if (id === "interactiveRebase") {
      await vscode.commands.executeCommand("gitstudio.startInteractiveRebase", sha);
      return;
    }
    if (id === COMPARE_WITH) {
      await this.compareWith(active, sha);
      return;
    }
    const record = this.records.get(sha);
    // Route destructive ops through the Undo envelope when it's available.
    const ledger = this.repos.getUndoLedger();
    const undo = ledger
      ? <T>(label: string, fn: () => Promise<T>, opts?: UndoOptions) =>
          ledger.runWithUndo(active, label, fn, opts)
      : undefined;
    const changed = await runCommitAction(
      id,
      active.ctx,
      // refs let "Checkout Commit" land on the branch rather than detaching.
      { sha, subject: record?.subject ?? "", refs: this.refsToWire(sha) },
      undo,
    );
    if (changed) {
      this.scheduleRefresh();
    }
  }

  /**
   * "Compare With…" (issue #123): ask for a branch, a tag or a commit, then
   * open the Compare panel from this commit to it. "All differences" — the
   * plain diff between the two — because the other side need not contain this
   * commit: "what it adds" of an older tag is nothing at all. The panel's own
   * toggle offers the other mode, and its swap button the other direction.
   */
  private async compareWith(active: RepoEntry, sha: string): Promise<void> {
    const target = await pickCompareTarget(active, l10n.t("Compare {0} with…", sha.slice(0, 7)));
    if (!target) {
      return;
    }
    await ComparePanel.show(this.repos, this.extensionUri, sha, target, { threeDot: false });
  }

  // ── Commit details panel (docked under the graph) ──────────────────────────

  /** What this surface is currently showing (undefined until something is). */
  get selectedSha(): string | undefined {
    return this.shown;
  }

  /** Whether the details dock is currently open in the webview. Mirrored from
   *  the webview because the user can dismiss it there, and only a fresh
   *  reveal re-opens it. */
  get detailsOpen(): boolean {
    return this.detailsVisible;
  }

  /** Public: select + reveal a commit and show its details (from another view). */
  reveal(sha: string): void {
    // One commit now (issue #32): a pending "N commits selected" answer is for
    // a selection the reveal replaces — the webview selects this one alone.
    this.summary.cancel();
    this.summaryFiles.cancel();
    // `ready` only means the webview booted — its first page of rows arrives
    // later, and revealing into an empty graph silently no-ops. Queue until
    // graphInit has actually landed (`initialized`), or a reveal issued during
    // that window is lost.
    if (!this.ready || !this.initialized) {
      this.pendingReveal = sha;
      return;
    }
    if (!this.records.has(sha)) {
      void this.revealUnloaded(sha);
      return;
    }
    this.shown = sha;
    this.detailsVisible = true; // revealCommit re-opens the dock webview-side
    this.post({ type: "revealCommit", sha });
    void this.pushCommitDetails(sha);
  }

  /**
   * Reveal a commit that is not among the loaded rows.
   *
   * Promoted from the sidebar rail (its own instance may have paged much
   * deeper than this fresh panel): page toward the commit first, else the
   * webview's reveal silently no-ops on a row it doesn't have.
   *
   * Under a branch filter (issue #30) the first question is whether the
   * commit is in the filtered history AT ALL — a Branches-view click, a PR
   * link or a parent chip lands on a commit the ticked refs need not reach as
   * a matter of course now. Paging toward it used to walk up to 25 pages of
   * the filtered history and then post a reveal the webview no-ops: details
   * shown, no row selected, not a word. So git is asked first (one rev-list),
   * and a commit the filter hides is said so, with the way out.
   */
  private async revealUnloaded(sha: string): Promise<void> {
    if (this.pathFilter) {
      // A folder's history leaves most commits out. Somebody asked for this
      // one: the whole history comes back, and the reveal is replayed on it.
      this.pendingReveal = sha;
      await this.setPathFilter(undefined);
      return;
    }
    const active = this.repos.getActive();
    const walk = this.walk;
    if (active && walk.refs && !(await active.ctx.log.walkReaches(sha, walk.refs, { head: walk.head }))) {
      // The details still show — the pane describes the commit, whatever the
      // graph is built around — so the reveal is posted for the dock it
      // re-opens, not for a row it will not find.
      this.shown = sha;
      this.detailsVisible = true;
      this.post({ type: "revealCommit", sha });
      void this.pushCommitDetails(sha);
      this.offerAllBranches(sha, active.root);
      return;
    }
    if (this.hasMore) {
      await this.pageUntilLoaded(sha);
    }
    this.shown = sha;
    this.detailsVisible = true;
    this.post({ type: "revealCommit", sha });
    void this.pushCommitDetails(sha);
  }

  /**
   * The branch filter hides the commit that was asked for: say so, and offer
   * the way in. FIRST, to add a branch that contains it — the rest of the
   * selection stays; "Show all branches" (second) throws the whole selection
   * away to see one commit.
   *
   * The branch comes from containingBranches by FULL name, mapped through the
   * picker's list (revealCandidate), and is added to the filter as STORED
   * (withRef) — a preset stays its symbol, so "Current branch" + the added
   * branch still follows a checkout; resolveRefFilter reads the mix. Either
   * pick goes through the store — every surface showing the repository
   * reloads — and the reveal is replayed once the new first page lands (see
   * loadInitial's pendingReveal).
   */
  private offerAllBranches(sha: string, root: string): void {
    void (async () => {
      const active = this.repos.getActive();
      let add: GraphRefEntry | undefined;
      try {
        const contains = active ? await active.ctx.refs.containingBranches(sha) : undefined;
        add = revealCandidate(contains?.refs ?? [], this.refList);
      } catch {
        add = undefined; // the offer below still has its way out
      }
      if (root !== this.repoRoot) return;
      const ADD = add ? l10n.t("Add {0} to the filter", refLabel(add.fullName)) : undefined;
      const ALL = l10n.t("Show all branches");
      const pick = await vscode.window.showInformationMessage(
        l10n.t("GitStudio: {0} is hidden by the branch filter.", sha.slice(0, 7)),
        ...(ADD ? [ADD] : []),
        ALL,
      );
      if (!pick || root !== this.repoRoot) {
        return;
      }
      this.pendingReveal = sha;
      void this.setRefFilter(pick === ADD && add ? withRef(this.refFilter, add.fullName) : null);
    })();
  }

  /** Page in more history until `sha` is loaded (bounded so a sha that isn't
   *  in the log at all can't trigger an unbounded full-history walk). */
  private async pageUntilLoaded(sha: string): Promise<void> {
    const MAX_STEPS = 25; // ~20 pages × 500 = 10k commits of reach
    for (let i = 0; i < MAX_STEPS; i++) {
      if (this.records.has(sha) || !this.hasMore) {
        return;
      }
      if (this.loadController) {
        // A page is already in flight (loadMore would no-op); let it land.
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      await this.loadMore();
    }
  }

  /** Prepend a synthetic "Uncommitted changes" node when the tree is dirty. */
  /** Whether the graph, as loaded, gets an Uncommitted changes row now. */
  private wipWanted(active: RepoEntry): boolean {
    if (!this.currentHeadSha || !active.repo) {
      // No WIP node until vscode.git attaches (it drives the dirty check); the
      // commit history still renders from our git-service in the meantime.
      return false;
    }
    // A folder's history need not have HEAD in it to hang the node from.
    if (this.pathFilter) return false;
    if (!headInWalk(this.walk, this.refList, this.records, this.currentHeadSha)) {
      // A filter that leaves the current branch out (issue #30) walks no
      // HEAD, and a WIP node parented on a commit the graph does not have
      // hangs off a lane to nowhere.
      return false;
    }
    const st = active.repo.state;
    // untrackedChanges is populated (instead of workingTreeChanges) when the
    // user sets git.untrackedChanges = "separate" — without it a worktree of
    // only-new files shows no WIP node at all.
    return (
      (st.indexChanges?.length ?? 0) +
        (st.workingTreeChanges?.length ?? 0) +
        (st.untrackedChanges?.length ?? 0) +
        (st.mergeChanges?.length ?? 0) >
      0
    );
  }

  private injectWipNode(active: RepoEntry): void {
    this.wipShown = this.wipWanted(active);
    if (!this.wipShown) {
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    this.records.set(UNCOMMITTED_SHA, {
      sha: UNCOMMITTED_SHA,
      parents: [this.currentHeadSha],
      author: l10n.t("Uncommitted changes"),
      authorEmail: "",
      authorDate: now,
      committer: l10n.t("Uncommitted changes"),
      committerEmail: "",
      committerDate: now,
      subject: l10n.t("Uncommitted changes"),
      body: "",
    });
    this.loaded.unshift({
      sha: UNCOMMITTED_SHA,
      parents: [this.currentHeadSha],
    });
  }

  /** Build the selected commit's full details payload and post it. */
  private async pushCommitDetails(sha: string): Promise<void> {
    const active = this.repos.getActive();
    if (!active) {
      return;
    }
    if (sha === UNCOMMITTED_SHA) {
      this.pushWipDetails(active);
      return;
    }
    const record = await this.getRecord(active, sha);
    if (!record) {
      this.postDetails(null);
      return;
    }
    let files: CommitFileChange[];
    try {
      files = await active.ctx.commitDetails.getCommitFiles(
        sha,
        record.parents[0],
      );
    } catch {
      files = [];
    }
    const payload: CommitDetailsPayload = {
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
      refs: this.refsToWire(sha),
      files,
      hasRemote: this.hasAnyRemote,
    };
    this.postDetails(payload);
  }

  /** Build the working-tree (WIP) details payload from the repo state. */
  private pushWipDetails(active: RepoEntry): void {
    if (!active.repo) {
      return;
    }
    const st = active.repo.state;
    const now = Math.floor(Date.now() / 1000);
    const toFiles = (changes: Change[] | undefined) =>
      (changes ?? []).map((c) => {
        const path = relativePath(active.root, c.uri.fsPath);
        // A staged rename's HEAD side is under its old name (openFile reads it there).
        const oldPath = c.originalUri ? relativePath(active.root, c.originalUri.fsPath) : path;
        return {
          path,
          ...(oldPath !== path ? { oldPath } : {}),
          status: statusLetter(c.status),
          additions: 0,
          deletions: 0,
        };
      });
    const staged = toFiles(st.indexChanges);
    const unstaged = [
      ...toFiles(st.mergeChanges),
      ...toFiles(st.workingTreeChanges),
      // Populated instead of workingTreeChanges under git.untrackedChanges =
      // "separate" — omit it and new files vanish from the WIP details.
      ...toFiles(st.untrackedChanges),
    ];
    this.post({
      type: "commitDetails",
      details: {
        kind: "wip",
        sha: UNCOMMITTED_SHA,
        shortSha: "WIP",
        parents: [this.currentHeadSha],
        author: l10n.t("Uncommitted changes"),
        authorEmail: "",
        authorDate: now,
        committer: "",
        committerEmail: "",
        committerDate: now,
        subject: "",
        body: "",
        refs: [],
        files: [...staged, ...unstaged],
        stagedCount: staged.length,
        hasRemote: this.hasAnyRemote,
      },
    });
    // A refresh of the working tree keeps its open file lit (#158).
    this.postActiveFile();
  }

  /** Open a changed file as a diff (commit vs first parent, or WIP vs HEAD). */
  /**
   * A changed file's working-tree copy, opened as itself (not as a diff).
   * Through `vscode.open`, so an image or a binary gets the editor VS Code
   * would give it from the Explorer; a text-only open refused those. A file
   * the commit touched may be gone from the working tree since (deleted or
   * renamed later), which is said in words rather than as a raw fs error.
   */
  private async openWorkspaceFile(path: string): Promise<void> {
    const uri = this.workingTreeUri(path);
    if (!uri || !(await this.inWorkingTree(uri, path))) return;
    try {
      await vscode.commands.executeCommand("vscode.open", uri, { preview: false });
    } catch (error) {
      void vscode.window.showWarningMessage(
        notice(l10n.t("Could not open working tree file: {0}", error instanceof Error ? error.message : String(error))),
      );
    }
  }

  /**
   * `path` — relative to the active repository's root, as the details pane
   * names a changed file or folder — as a URI in its working tree. Undefined
   * with no repository, or for a path that is not one inside it: the path
   * comes from the webview, and an absolute one or a `..` must never walk out
   * of the repository. Open working tree file and every file-menu item come through here.
   */
  private workingTreeUri(path: string): vscode.Uri | undefined {
    const active = this.repos.getActive();
    if (!active || !path) return undefined;
    // Absolute ("/x", "\\x", "C:\\x", "C:/x", a bare "C:") or climbing ("..").
    // Not any colon: "a:notes.md" is a fine file name off Windows.
    if (/^[\\/]|^[A-Za-z]:([\\/]|$)/.test(path) || path.split(/[\\/]/).includes("..")) return undefined;
    const root = vscode.Uri.file(active.root);
    const uri = vscode.Uri.joinPath(root, path);
    if (uri.path !== root.path && !uri.path.startsWith(root.path.replace(/\/+$/, "") + "/")) return undefined;
    return uri;
  }

  /** Whether `uri` is in the working tree now; when it is gone (deleted or renamed since), says so, naming `path`. */
  private async inWorkingTree(uri: vscode.Uri, path: string): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      void vscode.window.showInformationMessage(notice(l10n.t("No longer in the working tree: {0}", path)));
      return false;
    }
  }

  /**
   * An item of a changed file's or folder's context menu in the details pane
   * (#172). Copy puts the path on the clipboard whole — absolute, or relative
   * to the repository as git shows it — not doCopy's short form for a sha.
   * Reveal is the Explorer view's, for a file in the workspace's folders; one
   * outside them (a repository opened from elsewhere) is not in that view, and
   * is revealed in the OS's file manager instead. Show File History is the
   * command's own, on this file; Show Folder History narrows this graph to the
   * commits that changed the folder.
   */
  private async runFileAction(action: FileActionId, path: string, dir: boolean): Promise<void> {
    const uri = this.workingTreeUri(path);
    if (!uri) return;
    try {
      switch (action) {
        case "copyPath":
        case "copyRelativePath":
          await vscode.env.clipboard.writeText(action === "copyPath" ? uri.fsPath : path);
          // A copy is confirmed in the status bar, for a moment (ui/notify.ts).
          vscode.window.setStatusBarMessage(`$(check) ${l10n.t("Copied the path.")}`, 2500);
          return;
        case "openFile":
          if (!dir) await this.openWorkspaceFile(path);
          return;
        case "reveal":
        case "revealInOS": {
          if (!(await this.inWorkingTree(uri, path))) return;
          const explorer = action === "reveal" && vscode.workspace.getWorkspaceFolder(uri) !== undefined;
          if (!explorer && !hasLocalFileManager()) {
            // Remote / web: the OS reveal acts only on this machine's files,
            // and silently does nothing for a remote one — say why instead.
            void vscode.window.showInformationMessage(
              notice(l10n.t("{0} is outside this window's workspace folders, so the Explorer can't show it.", path)),
            );
            return;
          }
          await vscode.commands.executeCommand(explorer ? "revealInExplorer" : "revealFileInOS", uri);
          return;
        }
        case "history":
          if (dir) await this.setPathFilter(path.replace(/\/+$/, ""));
          else await vscode.commands.executeCommand("gitstudio.openFileAtRevision", uri);
          return;
      }
    } catch (error) {
      void vscode.window.showWarningMessage(notice(error instanceof Error ? error.message : String(error)));
    }
  }

  private async doOpenFile(
    sha: string,
    path: string,
    wip: boolean,
    oldPath?: string,
    status?: string,
    preserveFocus = false,
  ): Promise<void> {
    const active = this.repos.getActive();
    if (!active) {
      return;
    }
    const fileName = path.split("/").pop() || path;
    const parent = this.records.get(sha)?.parents[0] ?? EMPTY_TREE;
    // Working-tree file: HEAD ↔ the live file on disk — HEAD under the old
    // name for a rename, and nothing on the right for a deletion (the file
    // URI of a path that is not on disk is not an empty file). A commit's: the
    // parent side under the name the file had THERE — a rename commit's
    // parent has no file at the new name, so it used to show as all-added.
    const sides = wip
      ? {
          left: status === "A" || status === "U" ? { rev: EMPTY_TREE } : { rev: "HEAD", path: oldPath || path },
          right: status === "D" ? { rev: EMPTY_TREE } : { rev: undefined },
        }
      : commitChangeSides({ sha, parent, path, oldPath, status });
    const title = wip ? l10n.t("{0} (HEAD ↔ Working Tree)", fileName) : `${fileName} (${sha.slice(0, 7)})`;
    const original = revisionSideUri(active.root, path, sides.left);
    const modified = revisionSideUri(active.root, path, sides.right);
    // Its file is the open one now (#158); the tab that shows it keeps it so.
    this.activeFile.open({
      root: active.root,
      sha,
      path,
      original: original.toString(),
      modified: modified.toString(),
      title,
    });
    this.postActiveFile();
    // Space in the list keeps the keyboard there (preserveFocus).
    await openDiff(original, modified, title, { preview: true, ...(preserveFocus ? { preserveFocus: true } : {}) }, "graph");
  }

  /** Run a details-panel toolbar action against the target commit. */
  private async doCommitAction(action: string, sha: string): Promise<void> {
    const active = this.repos.getActive();
    if (!active) {
      return;
    }
    // WIP actions route to the existing Changes view (where staging/commit live).
    if (sha === UNCOMMITTED_SHA) {
      if (action === "stash") {
        await vscode.commands.executeCommand("gitstudio.stash.save");
      } else {
        // Reveal the Changes view (auto-generated focus command) where staging,
        // commit, and discard live.
        await vscode.commands.executeCommand("gitstudio.commit.focus");
      }
      return;
    }
    if (action === "open-remote") {
      const found = await commitWebUrlIn(active.ctx, sha);
      if ("reason" in found) {
        void vscode.window.showInformationMessage(l10n.t("GitStudio: {0}", found.reason));
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(found.url));
      return;
    }
    // The visual Interactive Rebase workspace opens via its command (needs the
    // RepoManager + Undo ledger), not runCommitAction — same route as the menu.
    if (action === "interactive-rebase") {
      await vscode.commands.executeCommand("gitstudio.startInteractiveRebase", sha);
      return;
    }
    const mapped = ACTION_ID_MAP[action];
    if (!mapped) {
      return;
    }
    const record = this.records.get(sha);
    const ledger = this.repos.getUndoLedger();
    const undo = ledger
      ? <T>(label: string, fn: () => Promise<T>, opts?: UndoOptions) =>
          ledger.runWithUndo(active, label, fn, opts)
      : undefined;
    const changed = await runCommitAction(
      mapped,
      active.ctx,
      // refs let "Checkout Commit" land on the branch rather than detaching.
      { sha, subject: record?.subject ?? "", refs: this.refsToWire(sha) },
      undo,
    );
    if (changed) {
      this.scheduleRefresh();
    }
  }

  private async doCopy(text: string): Promise<void> {
    await vscode.env.clipboard.writeText(text);
    notifyCopied(text.length > 12 ? text.slice(0, 7) : text);
  }

  /** Compute + post CHANGES-column stats for the requested (visible) shas. */
  /**
   * Answer the details pane's "in N branches" request. Lazy and best-effort:
   * `git branch --all --contains` walks history, so a slow or failing call must
   * never break the pane — we reply with an empty list instead. The sha is
   * echoed back so the webview can discard a late reply for a commit the user
   * has already navigated away from.
   */
  private async pushContains(sha: string): Promise<void> {
    const active = this.repos.getActive();
    if (!active || sha === UNCOMMITTED_SHA) {
      this.post({ type: "commitContains", sha, branches: [], truncated: false });
      return;
    }
    // One walk at a time. `git branch --all --contains` is O(history) and a
    // burst of selections would otherwise queue an unbounded number of git
    // processes; a repeat request for the same sha is simply dropped.
    if (this.containsInFlight === sha) {
      return;
    }
    this.containsInFlight = sha;
    try {
      const { branches, truncated } = await active.ctx.refs.containingBranches(sha);
      // The user may have moved on; the webview also guards, but not posting a
      // reply for a stale commit keeps the two ends honest.
      this.post({ type: "commitContains", sha, branches, truncated });
    } catch {
      this.post({ type: "commitContains", sha, branches: [], truncated: false });
    } finally {
      if (this.containsInFlight === sha) {
        this.containsInFlight = undefined;
      }
    }
  }

  /** Sha whose containment walk is currently running, if any. */
  private containsInFlight: string | undefined;

  private async pushRowStats(shas: string[]): Promise<void> {
    const active = this.repos.getActive();
    if (!active) {
      return;
    }
    // The synthetic WIP node has no real commit to stat.
    const wanted = shas.filter((s) => s !== UNCOMMITTED_SHA);
    if (!wanted.length) {
      return;
    }
    // One `git log --numstat` answers the whole visible window (the shas go
    // over stdin, so no window is too tall). The per-sha version spawned two
    // git processes a row, all sixty at once, and capped there — so on a tall
    // window the rows past sixty were never answered, stayed pending in the
    // webview, and kept a blank CHANGES cell for the rest of the session.
    //
    // A batch that fails as a whole is handed back UNANSWERED (see
    // rowStatsReply): the per-sha version answered zeros for a failed diff,
    // and doing that for the window meant one transient failure — a gc race,
    // a broken pack — blanked every visible CHANGES cell for the session.
    let answered: CommitStat[] | undefined;
    try {
      answered = await active.ctx.commitDetails.getCommitStats(wanted);
    } catch {
      // Left undefined: the reply says so, and the next repaint asks again.
    }
    this.post(rowStatsReply(wanted, answered));
  }

  /** A CommitRecord from the cache, or streamed on demand if not yet loaded. */
  private async getRecord(
    active: RepoEntry,
    sha: string,
  ): Promise<CommitRecord | undefined> {
    const cached = this.records.get(sha);
    if (cached) {
      return cached;
    }
    try {
      for await (const commit of active.ctx.log.streamCommits({
        revRange: sha,
        maxCount: 1,
      })) {
        this.records.set(commit.sha, commit);
        return commit;
      }
    } catch {
      // fall through
    }
    return undefined;
  }

  /** The GitRefs at a sha as the webview's WireRef chips — the graph row's
   *  own (wireRefs), with the full name beside each, which is what the menus
   *  check a ref out by and the details pane's chip menu resolves by. A copy
   *  of that mapping kept refs/remotes/origin/HEAD, which the graph draws no
   *  chip for: the row menu offered "Checkout origin/HEAD" ("fatal: 'HEAD' is
   *  not a valid branch name") and the pane an origin/HEAD chip whose menu
   *  could never act. */
  private refsToWire(sha: string): MenuRef[] {
    return wireRefs(this.refsBySha.get(sha));
  }

  dispose(): void {
    this.loadController?.abort();
    this.loadController = undefined;
    if (this.wipTimer !== undefined) {
      clearTimeout(this.wipTimer);
      this.wipTimer = undefined;
    }
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
    this.records.clear();
    this.refsBySha.clear();
    this.refs = [];
    this.refList = [];
    this.loaded = [];
  }
}
