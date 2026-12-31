// <gitstudio-commit-details> — the shared "inspect a commit" panel.
//
// The GitLens/GitKraken commit-details surface: who/when, the full message, the
// ref chips on this commit, and the changed-files list with per-file +/-
// stat bars — every file openable as a diff, as a list or a folder tree
// (filesTree.ts, #81) — plus a one-click action toolbar
// (checkout, branch, cherry-pick, revert, reset, copy). When `kind === "wip"`
// it renders the working tree instead (staged/unstaged groups + stage/commit
// actions), powering the graph's "uncommitted changes" node.
//
// Host-agnostic: the VS Code extension and the desktop app both mount this and
// listen for the `gs-file-open` / `gs-action` / `gs-copy` CustomEvents.

import { LitElement, html, css, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { styleMap } from "lit/directives/style-map.js";
import { codiconStyles } from "./styles/codicons";
import { hostTokens } from "./styles/hostTokens";
import { gravatarUrl, avatarHue, authorInitials, onGravatarChange } from "./graph/avatar";
import { absTime } from "./graph/format";
import { refLabel } from "@gitstudio/host-bridge/graphRefFilter";
import { atPoint, closeOnFocusLeave, fitMenu, type MenuAnchor } from "./menuFit";
import {
  foldersUnder,
  listRows,
  onFilesLayoutChange,
  readFilesLayout,
  saveFilesLayout,
  treeRows,
  type FileRow,
  type FilesLayout,
  type FolderRow,
} from "./filesTree";
import type {
  CommitDetailsPayload,
  CommitDetailsActionId,
  CommitFileChange,
  FileActionId,
  FileActionRequest,
  WireRef,
} from "@gitstudio/host-bridge/commitDetailsProtocol";
import type { CombinedChanges, CombinedFileChange } from "@gitstudio/host-bridge/git";
import * as l10n from "@vscode/l10n";

interface ActionDef {
  id: CommitDetailsActionId;
  label: string;
  icon: string;
  /** Destructive actions get a danger tint. */
  danger?: boolean;
  /** The one emphasized action in a toolbar (filled accent); at most one. */
  primary?: boolean;
}

/** How long the "copied" acknowledgement stays up. Long enough to notice,
 *  short enough that the sha is back before you need it again. */
const COPIED_MS = 1300;

/** Show containing-branch names outright up to this many; beyond it, collapse
 *  behind the count so the pane does not turn into a list of chips. */
const CONTAINS_AUTO_EXPAND = 8;

/** Settle time before asking the host "which branches contain this commit?".
 *  Long enough that arrowing through the graph asks only once, at the end. */
const CONTAINS_DEBOUNCE_MS = 350;

const COMMIT_ACTIONS: ActionDef[] = [
  { id: "checkout", label: l10n.t("Checkout"), icon: "check", primary: true },
  { id: "branch", label: l10n.t("Branch"), icon: "git-branch" },
  { id: "tag", label: l10n.t("Tag"), icon: "tag" },
  { id: "cherry-pick", label: l10n.t("Cherry-pick"), icon: "git-commit" },
  { id: "revert", label: l10n.t("Revert"), icon: "discard" },
  { id: "interactive-rebase", label: l10n.t("Rebase"), icon: "git-merge" },
  { id: "reset", label: l10n.t("Reset"), icon: "history", danger: true },
];

const WIP_ACTIONS: ActionDef[] = [
  { id: "commit", label: l10n.t("Commit…"), icon: "git-commit", primary: true },
  { id: "stage-all", label: l10n.t("Stage all"), icon: "add" },
  { id: "unstage-all", label: l10n.t("Unstage all"), icon: "dash" },
  { id: "stash", label: l10n.t("Stash"), icon: "archive" },
  { id: "discard-all", label: l10n.t("Discard all"), icon: "discard", danger: true },
];

/**
 * `gs-ref-menu`'s detail: a ref chip asked for its menu (issue #30). The
 * host hands it to the graph beside the pane (CommitGraph.openRefMenu), which
 * owns the filter and resolves the chip through its ref list — by `fullName`,
 * the ref's full name as the host sent it (WireRef.fullName). `name` is git's
 * short form, carried for the host's checkout request only. `opener` gets
 * focus back when the menu is dismissed; `keyboard` says it was opened with a
 * key, so the menu takes focus.
 */
export interface RefMenuRequest {
  name: string;
  fullName: string;
  kind: WireRef["kind"];
  sha: string;
  x: number;
  y: number;
  keyboard: boolean;
  opener: HTMLElement;
}

/** A commit as the "N commits selected" summary lists it (issue #32). */
export interface SelectionCommit {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  /** Authored, epoch seconds. */
  authorDate: number;
}

/** An action the summary offers — the host's own items for the selection,
 *  the same ones its right-click menu has. A separator is skipped. */
export interface SelectionAction {
  id: string;
  label: string;
  icon?: string;
  danger?: boolean;
  sep?: boolean;
}

/**
 * Several commits selected in the graph (issue #32). The pane says so and
 * offers what can be done to all of them — never the first commit's details
 * standing in for the rest. `actions` is undefined until the host has said
 * which apply; the row keeps its height meanwhile.
 */
export interface SelectionSummary {
  /** Newest first, as the graph lists them. */
  commits: SelectionCommit[];
  actions?: SelectionAction[];
  /**
   * The files they changed, as one change (#161): "loading" while the host
   * works it out, "failed" when git could not say. Absent from a host that
   * does not offer it, and the summary has no Files section.
   */
  files?: CombinedChanges | "loading" | "failed";
}

/** `gs-selection-file-open`'s detail: a file of the selection's combined change, to open as a diff. */
export interface SelectionFileRequest {
  /** The selection (selectionKey): the host names it back while this diff is open. */
  key: string;
  path: string;
  oldPath?: string;
  status: string;
  from: string;
  to: string;
  preserveFocus?: boolean;
}

/**
 * The name a selection's open file is known by (#158, #161): what the host
 * hands back to `setActiveFile` as its sha while that diff is open. Only the
 * selection on screen has to match it, so its size and two ends are enough.
 */
export function selectionKey(shas: readonly string[]): string {
  // Every sha counts: two selections with the same ends and size (rows 1, 2, 4
  // and rows 1, 3, 4) are two selections. FNV-1a, twice over, is plenty.
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (const sha of shas) {
    for (let i = 0; i < sha.length; i++) {
      const c = sha.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193) >>> 0;
      b = Math.imul(b ^ c, 0x811c9dc5 | 1) >>> 0;
    }
    a = Math.imul(a ^ 0x2c, 0x01000193) >>> 0;
  }
  return `selection:${shas.length}:${a.toString(16)}${b.toString(16)}`;
}

/** The Files list of the selection summary (#161): one group of its own. */
const SELECTION_FILES = "selection";

/**
 * How "show it in the OS's file manager" reads on this platform, by the
 * editor's own words for it — the host can say otherwise (revealInOSLabel).
 */
export function osRevealLabel(platform: string = typeof navigator === "undefined" ? "" : navigator.platform): string {
  const p = platform.toLowerCase();
  return p.includes("mac")
    ? l10n.t("Reveal in Finder")
    : p.startsWith("win")
      ? l10n.t("Reveal in File Explorer")
      : l10n.t("Reveal in File Manager");
}

/** The row a file menu is open for (#172), and where it opened. */
interface FileMenuState {
  group: string;
  /** The row's key in its list (FilesRow.key): focus goes back to it. */
  key: string;
  path: string;
  /** The row's file; a folder row has none. */
  file?: CommitFileChange;
  wip: boolean;
  anchor: MenuAnchor;
  /** Fitted where it belongs, and its first item focused, once it rendered. */
  placed: boolean;
}

/** One item of a file menu; "sep" draws a line between groups. */
type FileMenuItem = { id: FileActionId | "openChanges" | "expandAll" | "collapseAll"; label: string; icon: string } | "sep";

/** `gs-selection-action`'s detail: an action picked for these commits. */
export interface SelectionActionRequest {
  id: string;
  /** Newest first. */
  shas: string[];
}

export class CommitDetails extends LitElement {
  static properties = {
    details: { attribute: false },
    selection: { attribute: false },
    refMenu: { attribute: false },
    openWorkspaceFile: { attribute: false },
    fileActions: { attribute: false },
    revealInOSLabel: { attribute: false },
  };

  declare details: CommitDetailsPayload | null;
  /** Several commits selected: the summary replaces the details (issue #32). */
  declare selection: SelectionSummary | null;
  /**
   * Whether a graph beside the pane answers `gs-ref-menu` — only then are the
   * ref chips a shortcut (and look and behave like controls). A host with no
   * graph to filter leaves it off, and the chips stay labels.
   */
  declare refMenu: boolean;
  /**
   * Whether the host can open a changed file's working-tree copy — then each
   * file row offers it beside the diff its click opens (`gs-workspace-file-open`).
   * A host that cannot leaves it off, and the rows carry no such button.
   */
  declare openWorkspaceFile: boolean;
  /**
   * What a file's or folder's context menu can ask this host for (#172),
   * emitted as `gs-file-action` (FileActionRequest). An item the host does
   * not list is not in the menu. Open Changes and a folder's Expand / Collapse
   * All Folders are the pane's own and always there.
   */
  declare fileActions: readonly FileActionId[];
  /** The `revealInOS` item's name, as this host's platform words it. */
  declare revealInOSLabel: string;

  /** Containment ("in N branches") is per-commit and lazily fetched. */
  private containsState: "idle" | "loading" | "done" = "idle";
  private containsList: string[] = [];
  private containsTruncated = false;
  private containsOpen = false;
  /** Sha the cached containment belongs to — guards a late reply landing on a
   * different commit after the user moved on. */
  private containsSha: string | undefined;
  /** Short-lived "copied" acknowledgement, keyed by what was copied. */
  private copiedKey: string | undefined;
  private copiedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Pending containment request, so fast navigation coalesces into one. */
  private containsTimer: ReturnType<typeof setTimeout> | undefined;
  /** Unsubscribes from the author-picture switch (see graph/avatar.ts). */
  private disposeGravatar: (() => void) | undefined;
  /**
   * "Files changed" as a list or as a folder tree (#81) — one choice for
   * every commit and every pane, remembered (filesTree.ts).
   */
  private filesLayout: FilesLayout = "list";
  private disposeFilesLayout: (() => void) | undefined;
  /** Folders closed in the tree, by whole path, per list ("files", or the
   *  working tree's "staged" / "unstaged"). Every folder opens on a new commit. */
  private closedDirs = new Map<string, Set<string>>();
  /** The row holding each list's one Tab stop (its roving tabindex), by key. */
  private filesFocus = new Map<string, string>();
  /** The commit the two maps above belong to. */
  private filesSha: string | undefined;
  /** The selection whose files the summary's list shows (selectionKey). */
  private selectionFilesKey: string | undefined;
  /**
   * The file whose diff is open (#158): its row is lit, as the graph's
   * selected commit is, so a long list never loses which diff you are
   * reading. A click, Enter or Space sets it; the host moves or clears it
   * (setActiveFile) when that diff's tab is switched to or closed. It belongs
   * to one commit and shows only on that commit's files. `group` is the list
   * the click came from: a file both staged and unstaged has a row in each,
   * and the one clicked is the one lit.
   */
  private activeFile: { sha: string; path: string; group?: string } | undefined;
  /** Set by Space for the click it makes on a file row (onFilesKey). */
  private keepFocusOnOpen = false;
  /** The lists the open file's row is lit in, worked out once per paint (litGroupsFor). */
  private litGroups: ReadonlySet<string> = new Set();
  /** Each list's files, as last drawn — what a folder's Expand / Collapse All walks. */
  private groupFiles = new Map<string, readonly CommitFileChange[]>();
  /** The open file or folder menu (#172), if any. */
  private fileMenu: FileMenuState | null = null;
  /** Stops closing the file menu when focus leaves the page. */
  private stopFileMenuLeave: (() => void) | undefined;

  constructor() {
    super();
    this.details = null;
    this.selection = null;
    this.refMenu = false;
    this.openWorkspaceFile = false;
    this.fileActions = [];
    this.revealInOSLabel = osRevealLabel();
  }

  /** Selecting a different commit invalidates the containment answer. */
  willUpdate(changed: Map<string, unknown>): void {
    // Another commit or selection: a menu open on the last one's row goes.
    // (The working tree's refreshes keep it: same sha. A row they take away
    // takes its menu with it — placeFileMenu.)
    if (this.fileMenu && (changed.has("details") || changed.has("selection"))) {
      const onSelection = this.fileMenu.group === SELECTION_FILES;
      const was = onSelection ? this.selectionFilesKey : this.filesSha;
      const now = this.showsSelection()
        ? onSelection ? selectionKey(this.selection!.commits.map((c) => c.sha)) : undefined
        : onSelection ? undefined : this.details?.sha;
      if (was !== now) this.closeFileMenu();
    }
    // Another commit's files: its folders all open, and its first row is the
    // Tab stop. The working tree keeps both through its refreshes (same sha).
    if (changed.has("details") && this.details?.sha !== this.filesSha) {
      this.filesSha = this.details?.sha;
      this.closedDirs.clear();
      this.filesFocus.clear();
    }
    // Another selection's files (#161): the same, for the summary's list.
    const sel = this.showsSelection() ? selectionKey(this.selection!.commits.map((c) => c.sha)) : undefined;
    if (changed.has("selection") && sel !== this.selectionFilesKey) {
      this.selectionFilesKey = sel;
      this.closedDirs.delete(SELECTION_FILES);
      this.filesFocus.delete(SELECTION_FILES);
    }
    if (changed.has("details") && this.details?.sha !== this.containsSha) {
      this.containsState = "idle";
      this.containsList = [];
      this.containsTruncated = false;
      this.containsOpen = false;
      this.containsSha = undefined;
      // A "copied" acknowledgement belongs to the commit it was clicked on.
      if (this.copiedTimer !== undefined) {
        clearTimeout(this.copiedTimer);
        this.copiedTimer = undefined;
      }
      this.copiedKey = undefined;
    }
  }

  /**
   * The host's word on which file's diff is open (#158): `path` in commit
   * `sha`, or none. The extension says so when that diff's tab is switched
   * to or closed; the desktop when its dock opens another diff or closes. The keyboard's Tab
   * stop goes with it, unless the keyboard is in the list already.
   */
  setActiveFile(sha?: string, path?: string): void {
    const was = this.activeFile;
    if (sha === undefined || path === undefined) {
      if (!was) return;
      this.activeFile = undefined;
    } else {
      // The same file again: keep the list it was clicked in (litGroupsFor).
      if (was?.sha === sha && was.path === path) return;
      this.activeFile = { sha, path };
      if (!this.matches(":focus-within")) {
        if (sha === this.details?.sha) this.filesFocus.clear();
        else if (sha === this.selectionFilesKey) this.filesFocus.delete(SELECTION_FILES);
      }
    }
    this.requestUpdate();
  }

  /** Host reply to `requestContains`. Ignored when it is for another commit. */
  setContains(sha: string, branches: string[], truncated: boolean): void {
    if (!this.details || this.details.sha !== sha) {
      return;
    }
    this.containsSha = sha;
    this.containsList = branches;
    this.containsTruncated = truncated;
    this.containsState = "done";
    // Show the names outright when there are few enough to scan; past that the
    // count is the useful part and a wall of chips is just noise.
    this.containsOpen = branches.length <= CONTAINS_AUTO_EXPAND;
    this.requestUpdate();
  }

  /**
   * Containment loads on its own. It used to require clicking "which
   * branches?" first — a click that asked a question the pane should simply
   * answer. It is still a real history walk, so it stays async and off the
   * render path: the row appears when the answer does, and nothing waits on it.
   */
  updated(): void {
    this.syncFilesTabStops();
    this.placeFileMenu();
    // The summary of several commits asks nothing of the host.
    if (this.showsSelection()) return;
    const d = this.details;
    if (
      d &&
      d.kind !== "wip" &&
      this.containsState === "idle" &&
      this.containsSha !== d.sha
    ) {
      // DEBOUNCED. This is a history walk (git branch --all --contains), and
      // arrowing through the graph re-renders this pane per row — firing it
      // immediately spawned one git process per commit passed over, which on a
      // repo with many refs saturates the process pool and stalls the UI.
      // Only the commit you actually settle on gets queried.
      if (this.containsTimer !== undefined) {
        clearTimeout(this.containsTimer);
      }
      const sha = d.sha;
      this.containsTimer = setTimeout(() => {
        this.containsTimer = undefined;
        // Still on the same commit, and still nothing fetched for it?
        if (this.details?.sha === sha && this.containsState === "idle") {
          this.requestContains();
        }
      }, CONTAINS_DEBOUNCE_MS);
    }
  }

  private requestContains = (): void => {
    const sha = this.details?.sha;
    if (!sha) return;
    this.containsState = "loading";
    this.requestUpdate();
    this.emit("gs-contains", { sha });
  };

  private toggleContains = (): void => {
    this.containsOpen = !this.containsOpen;
    this.requestUpdate();
  };

  /**
   * Copy, and SAY SO. A copy with no acknowledgement leaves you re-clicking to
   * find out whether it worked. Flashes for ~1.3s, keyed so two copyable
   * identifiers on the same line acknowledge independently.
   */
  private copyWithFeedback(text: string, key: string): void {
    this.emit("gs-copy", { text });
    this.copiedKey = key;
    if (this.copiedTimer !== undefined) clearTimeout(this.copiedTimer);
    this.copiedTimer = setTimeout(() => {
      this.copiedKey = undefined;
      this.copiedTimer = undefined;
      this.requestUpdate();
    }, COPIED_MS);
    this.requestUpdate();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this.copiedTimer !== undefined) {
      clearTimeout(this.copiedTimer);
      this.copiedTimer = undefined;
    }
    if (this.containsTimer !== undefined) {
      clearTimeout(this.containsTimer);
      this.containsTimer = undefined;
    }
    this.disposeGravatar?.();
    this.disposeGravatar = undefined;
    this.disposeFilesLayout?.();
    this.disposeFilesLayout = undefined;
    this.closeFileMenu();
  }

  connectedCallback(): void {
    super.connectedCallback();
    try {
      const raw = Number(localStorage.getItem(CommitDetails.LS_LEFT));
      if (Number.isFinite(raw) && raw > 0) this.setLeftW(raw);
    } catch {
      /* storage unavailable — keep the default width */
    }
    // The header's picture follows the author-picture switch — including a
    // flip made while this pane was parked (the desktop keeps views alive
    // detached, and a detached pane hears nothing), so re-render on attach.
    this.disposeGravatar = onGravatarChange(() => this.requestUpdate());
    // List or tree: the remembered choice, and any change to it made in
    // another pane (or, on the desktop, another window) while this one is up.
    this.filesLayout = readFilesLayout();
    this.disposeFilesLayout?.();
    this.disposeFilesLayout = onFilesLayoutChange((layout) => {
      if (layout === this.filesLayout) return;
      this.filesLayout = layout;
      this.requestUpdate();
    });
    this.requestUpdate();
  }

  static styles = [
    hostTokens,
    codiconStyles,
    css`
      :host {
        /* The --gs-* scale is inherited from the document (graph.css @imports
           tokens.css). Only this panel's short status aliases are declared here,
           sourced from the shared scale — one source of truth, no drift. */
        /* Everything in this pane sizes off the HOST's font size, so it grows
           when the editor's font size / zoom does. Hardcoded px meant the block
           stayed the same size no matter how the app was scaled — small and
           tidy, but not readable if you need it bigger. */
        --gs-fs: var(--vscode-font-size, 13px);
        --gs-added: var(--gs-status-added);
        --gs-modified: var(--gs-status-modified);
        --gs-deleted: var(--gs-status-deleted);
        --gs-renamed: var(--gs-status-renamed);
        display: block;
        height: 100%;
        overflow: hidden;
        color: var(--gs-fg);
        font-family: var(--vscode-font-family);
        font-size: 13px;
        background: var(--gs-bg);
      }
      /* border-box so height:100% + padding fits the host (shadow DOM doesn't
         inherit the document's global box-sizing) — otherwise the padding pushes
         the scroller past :host{overflow:hidden} and the bottom can't be reached. */
      .scroll {
        box-sizing: border-box;
        height: 100%;
        overflow-y: auto;
        padding: 12px 14px 18px;
        container-type: inline-size;
      }

      /* ── Git Graph-style split when the panel is WIDE (the desktop bottom
         dock): commit identity + message on the left, the changed files beside
         them on the right, each scrolling independently. Narrow hosts (the
         extension sidebar) keep the stacked flow. ─────────────────────────── */
      /* The identity|files divider only exists in the wide layout. */
      .col-split { display: none; }

      @container (min-width: 720px) {
        .scroll { overflow: hidden; padding-bottom: 0; }
        .layout {
          display: grid;
          grid-template-columns:
            clamp(280px, var(--gs-details-left, 380px), 560px)
            10px
            minmax(0, 1fr);
          height: 100%;
          min-height: 0;
        }
        .col-main,
        .col-files {
          box-sizing: border-box;
          min-height: 0;
          height: 100%;
          overflow-y: auto;
          padding-bottom: 14px;
        }
        /* Message reads in natural order — directly under identity/refs, since
           it's what you opened the panel for. The action row instead docks to
           the bottom as a sticky footer, so it stays reachable even when a long
           message scrolls behind it (the old fix put actions ABOVE the message,
           which buried the thing you came to read). */
        .col-main { display: flex; flex-direction: column; align-items: flex-start; padding-right: 6px; }
        .col-main > * { width: 100%; }
        .col-main .actions {
          position: sticky;
          bottom: 0;
          margin: auto 0 0;
          padding: 10px 0 2px;
          background: var(--gs-bg);
          box-shadow: 0 -1px 0 var(--gs-border-soft), 0 -10px 12px -10px var(--gs-bg);
        }
        /* Drag divider between the columns: a centered hairline that brightens
           on hover/drag, keyboard-operable (role=separator). */
        .col-split {
          display: block;
          cursor: col-resize;
          background: linear-gradient(to right,
            transparent 4px,
            var(--gs-border-soft) 4px,
            var(--gs-border-soft) 5px,
            transparent 5px);
          transition: background 120ms ease;
          touch-action: none;
        }
        .col-split:hover,
        .col-split.dragging {
          background: linear-gradient(to right,
            transparent 4px,
            var(--gs-accent) 4px,
            var(--gs-accent) 5px,
            transparent 5px);
        }
        .col-split:focus-visible {
          outline: 1px solid var(--gs-accent);
          outline-offset: -1px;
          border-radius: 2px;
        }
        .col-files { padding-left: 12px; }
        .col-files .files-head { margin-top: 0; padding-top: 2px; border-top: none; }
      }

      .empty {
        height: 100%;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 8px;
        color: var(--gs-fg-subtle);
        text-align: center;
        padding: 24px;
      }
      .empty .codicon { font-size: 26px; opacity: 0.6; }
      .empty .et { font-size: 12.5px; }

      /* ── Compact mode (bottom panel) ─────────────────────────────
         A short pane: shrink the decorative chrome (avatar, button height,
         section gaps) so the message, refs and file list — the things you
         actually came to read — stay above the fold. */
      :host([compact]) .avatar { width: 26px; height: 26px; }
      :host([compact]) .actions { gap: 4px; margin: 8px 0 2px; }
      :host([compact]) .act { height: 22px; padding: 0 7px; font-size: 11px; gap: 4px; }
      :host([compact]) .act .codicon { font-size: 12px; }
      :host([compact]) .act .codicon { font-size: 12px; }
      :host([compact]) .refs { margin-top: 7px; }
      :host([compact]) .head { gap: 8px; }

      /* ── Header ─────────────────────────────────────────────────── */
      .head { display: flex; align-items: center; gap: 10px; }
      .avatar {
        width: 36px; height: 36px; border-radius: 50%;
        position: relative; overflow: hidden; flex: 0 0 auto;
        box-shadow: 0 0 0 1px color-mix(in srgb, var(--gs-fg) 14%, transparent);
      }
      /* Positioned so the loaded photo paints ABOVE the absolute fallback
         (positioned siblings always paint over static ones). The photo starts
         hidden and is revealed only once it confirms a load (.is-loaded), so a
         404 / blocked host / offline fetch can never obscure the initials disc. */
      .avatar img { position: relative; width: 100%; height: 100%; object-fit: cover; display: block; opacity: 0; }
      .avatar img.is-loaded { opacity: 1; }
      .avatar .fallback {
        position: absolute; inset: 0; display: flex; align-items: center;
        justify-content: center; font-size: 14px; font-weight: 600;
        color: var(--vscode-foreground);
        /* Soft, near-neutral disc — matches the graph's calmed avatar (a whisper
           of the author's hue, not a saturated color). */
        background: color-mix(in srgb, hsl(var(--av-hue, 210) 45% 50%) 30%, var(--gs-bg, var(--vscode-editor-background, #24262c)));
      }
      .id { min-width: 0; flex: 1 1 auto; }
      /* Identity is supporting text; the subject below is the headline. */
      .author { font-weight: 600; font-size: 12.5px; }
      .when { color: var(--gs-fg-muted); font-weight: 400; font-size: 11.5px; }
      .sub-when { color: var(--gs-fg-subtle); font-size: 11px; margin-top: 1px; }
      /* One compact metadata line: the sha chip + parent chip(s) together. */
      .meta-row {
        display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
        margin-top: 8px; font-size: 11px;
      }
      /* Metadata, not chrome: no border/pill until you hover it. */
      /* This is a <button> for keyboard/AT reasons, so the UA chrome has to go
         explicitly — without the reset it paints as a default OS button. */
      .sha-row {
        appearance: none; background: transparent;
        font-family: var(--vscode-editor-font-family, monospace);
        display: inline-flex; align-items: center; gap: 5px;
        font-family: var(--vscode-editor-font-family, monospace);
        font-size: calc(var(--gs-fs) * 0.9); color: var(--gs-fg-muted);
        padding: 1px 5px; border-radius: 5px;
        border: 1px solid transparent; cursor: pointer;
        transition: background 120ms, color 120ms;
      }
      /* "+N" is a footnote on the ref list, not a peer of it — no box, so the
         eye lands on the ref names rather than counting containers. */
      .chip-more {
        color: var(--gs-fg-subtle);
        background: transparent;
        padding: 0 3px;
        cursor: default;
        font-variant-numeric: tabular-nums;
      }
      .sha-row:hover { background: var(--gs-hover); color: var(--gs-fg); }
      .sha-row .codicon { font-size: 12px; }
      /* Parents — labeled clickable short-sha chips. */
      .parents {
        display: inline-flex; align-items: center; flex-wrap: wrap; gap: 5px;
      }
      .mlabel {
        font-size: calc(var(--gs-fs) * 0.85); letter-spacing: 0.02em;
        color: var(--gs-fg-muted); white-space: nowrap;
      }
      /* The copy acknowledgement. Swapping the sha for "copied" (rather than
         flashing a colour) is legible at a glance and survives colour-blindness
         and reduced-motion settings alike. */
      .sha-row.is-copied { color: var(--gs-added, var(--gs-accent-text)); }
      .copied-text { font-family: var(--vscode-font-family); font-size: calc(var(--gs-fs) * 0.88); }
      .parent .pnum {
        font-family: var(--vscode-font-family);
        font-size: 9px; opacity: 0.7; margin-right: 1px;
      }
      .parent .codicon-arrow-right { font-size: 10px; opacity: 0.55; }
      .parent:hover .codicon-arrow-right { opacity: 1; }
      /* The parent sha is metadata, like the commit's own sha directly to its
         left — so it gets the same treatment: no border at rest, a quiet wash
         only on hover to show it is clickable. A permanent box around it made
         it look like a fourth ref chip. */
      .parent {
        box-sizing: border-box;
        display: inline-flex; align-items: center; gap: 4px;
        font-family: var(--vscode-editor-font-family, monospace);
        font-size: calc(var(--gs-fs) * 0.9); color: var(--gs-fg-muted);
        padding: 0 5px; height: calc(var(--gs-fs) * 1.5); border-radius: 4px;
        border: 0; background: transparent;
        cursor: pointer; transition: background 120ms, color 120ms;
      }
      .parent:hover { background: var(--gs-hover); color: var(--gs-accent-text); }
      .parent .codicon { font-size: 11px; opacity: 0.7; }
      .head-tools { display: flex; gap: 2px; flex: 0 0 auto; }
      .icon-btn {
        width: 26px; height: 26px; display: inline-flex; align-items: center;
        justify-content: center; border: none; border-radius: 6px;
        background: transparent; color: var(--gs-fg-muted); cursor: pointer;
        transition: background 120ms, color 120ms;
      }
      .icon-btn:hover { background: var(--gs-hover); color: var(--gs-fg); }
      .icon-btn .codicon { font-size: 15px; }

      /* ── Ref chips ──────────────────────────────────────────────── */
      /* Grouped, labelled ref rows. A narrow label column carries the meaning
         so the chips do not have to be decoded; values wrap freely, and NOTHING
         is capped or hidden behind a "+N". */
      .refs { display: flex; flex-direction: column; gap: 3px; margin: 10px 0 0; }
      .rrow { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
      .rlabel {
        flex: 0 0 auto; width: calc(var(--gs-fs) * 4.8); text-align: right;
        font-size: calc(var(--gs-fs) * 0.85); letter-spacing: 0.02em;
        color: var(--gs-fg-muted); white-space: nowrap;
      }
      .rvals {
        flex: 1 1 auto; min-width: 0;
        display: flex; flex-wrap: wrap; align-items: center; gap: 4px;
      }
      /* Absence made visible: no remote ref is a STATE, not a missing chip. */
      .chip-unpushed {
        color: var(--gs-amber);
        background: color-mix(in srgb, var(--gs-amber) 13%, var(--gs-bg));
      }
      .quiet { font-size: calc(var(--gs-fs) * 0.88); color: var(--gs-fg-muted); }
      .linkish {
        border: 0; background: transparent; padding: 0;
        font: inherit; font-size: calc(var(--gs-fs) * 0.88);
        color: var(--gs-accent-text); cursor: pointer;
      }
      .linkish:hover { text-decoration: underline; }
      /* Containment chips are deliberately NOT coloured like the ref chips
         above. "this branch contains the commit" is a different claim from
         "this branch's tip IS the commit", and reusing the accent/grey palette
         made the two rows read as the same kind of thing. */
      .chip-contains {
        color: var(--gs-fg-muted);
        background: transparent;
        box-shadow: inset 0 0 0 1px var(--gs-border-soft);
      }
      .contains-list {
        display: flex; flex-wrap: wrap; gap: 4px;
        flex: 1 1 100%; margin-top: 2px;
      }
      /* Flat and borderless, matching <commit-graph> and <commit-rail>. Was a
         999px capsule with a visible border on top of a tinted fill — three
         encodings of one fact, and the capsule shape made every ref read as a
         separate button. box-sizing is NOT inherited into shadow DOM, so
         without it the 18px height rendered as 20px and the 190px cap as 206px,
         which is how one long branch name came to span half the pane. */
      .chip {
        box-sizing: border-box;
        display: inline-flex; align-items: center; gap: 4px;
        /* Names WRAP rather than truncate. This is the inspect surface — there
           is vertical room here, and a branch called
           "feature/foo-v2" vs "feature/foo-v3" is unidentifiable when the tail
           is the thing replaced by an ellipsis. The dense graph rows still
           truncate (fixed row height); this pane does not have to. */
        min-height: calc(var(--gs-fs) * 1.5);
        padding: calc(var(--gs-fs) * 0.08) calc(var(--gs-fs) * 0.46);
        border-radius: 4px;
        font-size: calc(var(--gs-fs) * 0.88); font-weight: 550;
        border: 0; white-space: normal;
        /* Branch names can be absurdly long; cap so one ref can never span the
           pane (or push it sideways). Full name lives on the chip's title. */
        max-width: 100%; min-width: 0;
      }
      /* Long refs break anywhere rather than overflow — a branch name has no
         spaces to wrap at, so without this it would simply spill. */
      .chip-name { min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
      .chip .codicon {
        font-size: calc(var(--gs-fs) * 0.82); flex: 0 0 auto;
        align-self: flex-start; margin-top: calc(var(--gs-fs) * 0.22);
      }
      /* Single-line chips (the overwhelming majority) keep the glyph centred. */
      .chip { align-items: center; }
      .chip:has(.chip-name) .codicon { align-self: center; margin-top: 0; }
      .chip-current {
        color: var(--gs-brand-fg);
        background: var(--gs-brand);
        font-weight: 650;
      }
      .chip-head {
        color: var(--gs-accent-text);
        background: color-mix(in srgb, var(--gs-accent) 13%, var(--gs-bg));
      }
      /* A remote ref is context, not something you act on — no hue of its own,
         so it stops competing with the branch you are actually on. */
      .chip-remote {
        color: var(--gs-fg-muted);
        background: color-mix(in srgb, var(--gs-fg) 8%, var(--gs-bg));
      }
      .chip-tag {
        color: var(--gs-amber);
        background: color-mix(in srgb, var(--gs-amber) 13%, var(--gs-bg));
      }
      /* A chip with a menu (a graph beside the pane owns the filter): it is a
         control now, so it answers the pointer and shows focus. Drawn in the
         chip's own ink — no new colour. */
      .chip[data-ref-menu] { cursor: pointer; }
      .chip[data-ref-menu]:hover {
        box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 45%, transparent);
      }
      .chip[data-ref-menu]:focus-visible {
        outline: 1px solid var(--gs-accent);
        outline-offset: 1px;
      }

      /* ── Message ────────────────────────────────────────────────── */
      /* Plain prose, no boxed card — less chrome, reads like a message. */
      .message { margin: 12px 0 0; }
      /* The one thing that should catch the eye. */
      .subject { font-weight: 650; font-size: 15px; line-height: 1.35; letter-spacing: -0.005em; }
      .body {
        margin-top: 7px; white-space: pre-wrap; word-break: break-word;
        color: var(--gs-fg-muted); font-size: 12.5px; line-height: 1.5;
      }

      /* ── Action toolbar ─────────────────────────────────────────── */
      .actions {
        display: flex; flex-wrap: wrap; gap: 4px;
        margin: 12px 0 2px; padding-top: 10px;
        border-top: 1px solid var(--gs-border-soft);
      }
      .act {
        display: inline-flex; align-items: center; gap: 5px; height: 24px;
        padding: 0 8px; border-radius: 6px; border: 1px solid var(--gs-border);
        /* Secondary actions are ghost (transparent) so the one primary action
           carries the emphasis — a flat wall of equally-filled buttons reads
           busy and hides which one you usually want. */
        background: transparent; color: var(--gs-fg); cursor: pointer;
        font-size: 12px; font-family: inherit;
        transition: filter var(--gs-motion), background var(--gs-motion),
          border-color var(--gs-motion), box-shadow var(--gs-motion),
          transform var(--gs-motion-fast);
      }
      /* Secondaries collapse to quiet glyphs in the TWO-column layout, where the
         identity column is capped (~380-560px) and seven labelled buttons wrap
         into a wall. In the single-column layout there is width to spare, so the
         labels come back — see the container query below. */
      .act:hover { background: var(--gs-hover); border-color: var(--gs-fg-subtle); }
      /* Clear press feedback — the old 1px nudge was invisible in practice. */
      .act:active {
        transform: translateY(1px);
        background: var(--gs-active, var(--gs-hover));
        border-color: var(--gs-accent, var(--gs-fg-subtle));
        filter: brightness(0.94);
      }
      .act:focus-visible {
        outline: 1px solid var(--gs-accent);
        outline-offset: 1px;
      }
      /* While an action is running the button reads as busy, not dead. */
      .act[disabled] { opacity: 0.55; cursor: default; }
      .act .codicon { font-size: 13px; color: var(--gs-fg-muted); }
      /* Primary = the expected default (Checkout / Commit) — filled accent.
         Matches the shared .gs-btn--primary: brighten-on-hover via filter (a
         gradient fill can't be interpolated) + a shadow lift. */
      .act.primary {
        color: var(--gs-brand-fg);
        background: linear-gradient(180deg,
          color-mix(in srgb, var(--gs-brand) 86%, white 14%),
          var(--gs-brand));
        border-color: var(--gs-brand);
        font-weight: 600;
        box-shadow: var(--gs-shadow-1),
          inset 0 1px 0 color-mix(in srgb, white 18%, transparent);
      }
      .act.primary:hover {
        filter: brightness(1.1);
        border-color: var(--gs-brand-hover);
        box-shadow: var(--gs-shadow-2),
          inset 0 1px 0 color-mix(in srgb, white 24%, transparent);
      }
      .act.primary:active { filter: brightness(0.95); }
      .act.primary .codicon { color: var(--gs-brand-fg); }
      .act.danger:hover {
        color: var(--gs-deleted);
        border-color: color-mix(in srgb, var(--gs-deleted) 40%, transparent);
        background: color-mix(in srgb, var(--gs-deleted) 10%, transparent);
      }
      .act.danger:hover .codicon { color: var(--gs-deleted); }

      /* ── Files ──────────────────────────────────────────────────── */
      .files-head {
        display: flex; align-items: center; gap: 8px;
        margin: 16px 0 6px; padding-top: 10px;
        border-top: 1px solid var(--gs-border-soft);
      }
      .files-title {
        font-size: 11.5px; font-weight: 600; letter-spacing: 0;
        text-transform: none; color: var(--gs-fg-muted);
      }
      .files-count {
        min-width: 18px; height: 16px; padding: 0 6px; border-radius: 999px;
        display: inline-flex; align-items: center; justify-content: center;
        font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums;
        background: color-mix(in srgb, var(--gs-fg) 11%, transparent);
        color: var(--gs-fg-muted);
      }
      .files-stat {
        margin-left: auto; display: inline-flex; align-items: center; gap: 7px;
        font-variant-numeric: tabular-nums; font-size: 11.5px;
        font-family: var(--vscode-editor-font-family, monospace);
      }
      .files-stat .add { color: var(--gs-added); }
      .files-stat .del { color: var(--gs-deleted); }
      .group-label {
        font-size: 10.5px; font-weight: 600; letter-spacing: 0.04em;
        text-transform: uppercase; color: var(--gs-fg-subtle);
        margin: 10px 0 3px;
      }

      .file {
        display: flex; align-items: center; gap: 8px; height: 26px;
        /* Indented by its level in the tree (#81); the list is all level 1. */
        padding: 0 6px 0 calc(6px + var(--depth, 0) * 12px);
        border-radius: 5px; cursor: pointer; user-select: none;
      }
      .file:hover { background: var(--gs-hover); }
      .file:focus-visible { outline: 1px solid var(--gs-accent); outline-offset: -1px; }
      /* The file whose diff is open (#158), lit the way the graph lights its
         selected commit: VS Code's list selection fill and ink, under the
         pointer too, and never a bar. The keyboard's row keeps its own ring,
         so the two read apart, and as both on one row. */
      .file.active,
      .file.active:hover {
        background: var(--vscode-list-activeSelectionBackground);
        color: var(--vscode-list-activeSelectionForeground, inherit);
      }
      /* Words on the fill take its ink, as the graph's selected row's do: a
         theme's grey folder and its green and red counts sat under AA on
         Light+'s blue. The meter keeps its colours; it is not text. */
      .file.active .fdir,
      .file.active .fdir.from,
      .file.active .fnums .add,
      .file.active .fnums .del,
      .file.active .fnums .bin,
      .file.active .fopen { color: inherit; }
      .file.active .fdir { opacity: 0.85; }
      /* A deleted file's struck name keeps full ink there: dimmed, it read
         4.49:1 on Light+'s selection. The strike still says it. */
      .file.active.deleted .fname { opacity: 1; }
      /* The status letter sits on a layer of the editor's own ground, as the
         graph's ref chips do on its selected row, so its colour reads as it
         does on a plain row. */
      .file.active .fstatus {
        background: color-mix(in srgb, var(--st, var(--gs-fg-muted)) 15%,
          var(--vscode-editor-background, #1e1e1e));
      }
      /* High contrast paints no selection fill: VS Code rings a selection
         whole, dashed, and the keyboard's row solid (the graph does the same). */
      :host-context(body.vscode-high-contrast) .file.active {
        outline: 1px dashed var(--vscode-contrastActiveBorder, var(--vscode-focusBorder));
        outline-offset: -1px;
      }
      :host-context(body.vscode-high-contrast) .file.active:focus-visible {
        outline-style: solid;
      }
      .fstatus {
        width: 16px; height: 16px; flex: 0 0 auto; border-radius: 4px;
        display: inline-flex; align-items: center; justify-content: center;
        font-family: var(--vscode-editor-font-family, monospace);
        font-size: 10px; font-weight: 700;
        color: var(--st, var(--gs-fg-muted));
        background: color-mix(in srgb, var(--st, var(--gs-fg-muted)) 15%, transparent);
      }
      .fname { flex: 0 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .file.deleted .fname { text-decoration: line-through; opacity: 0.8; }
      /* Right-to-left so a long path loses its START to the ellipsis, not
         the folder it ends in. The path itself sits in a left-to-right
         isolate (bdi dir=ltr): bare in the rtl run, a leading dot moved to
         the far end and .github read as "github.". */
      .fdir {
        flex: 1 1 auto; min-width: 0; font-size: 11.5px; color: var(--gs-fg-subtle);
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        direction: rtl; text-align: left;
      }
      /* Open the working-tree file: a quiet inline action, shown on the
         row's hover or focus so it does not repeat down every row at rest. */
      .file .fopen {
        width: 20px; height: 20px; flex: 0 0 auto; border-radius: 4px;
        opacity: 0; transition: opacity 120ms, background 120ms, color 120ms;
      }
      .file .fopen .codicon { font-size: 14px; }
      .file:hover .fopen, .file:focus-visible .fopen, .file .fopen:focus-visible { opacity: 1; }
      .fnums {
        flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px;
        font-family: var(--vscode-editor-font-family, monospace);
        font-size: 10.5px; font-variant-numeric: tabular-nums;
      }
      .fnums .add { color: var(--gs-added); }
      .fnums .del { color: var(--gs-deleted); }
      .fnums .bin { color: var(--gs-fg-subtle); }
      /* Slim proportional add/del meter — same language as the graph's
         CHANGES column, length scaled to the size of the file's change. */
      .bar {
        display: inline-flex; height: 4px; border-radius: 2px; overflow: hidden;
        background: color-mix(in srgb, var(--gs-fg) 16%, transparent);
      }
      .bar i { height: 100%; }
      .bar i.a { background: var(--gs-added); }
      .bar i.d { background: var(--gs-deleted); }

      /* ── Files as a folder tree (#81) ───────────────────────────── */
      /* View as Tree / View as List: VS Code's own toggle, at the header's
         end. A 24px target (WCAG 2.2's floor); its negative margins keep the
         header the height it was. None on the right: the files column scrolls,
         and a box past its edge would scroll it sideways. */
      .files-layout {
        width: 24px; height: 24px; margin: -4px 0 -4px auto;
        border-radius: 5px; flex: 0 0 auto;
      }
      .files-stat + .files-layout { margin-left: 0; }
      .files-layout .codicon { font-size: 14px; }
      .files-layout:focus-visible { outline: 1px solid var(--gs-accent); outline-offset: -1px; }
      .ftree { display: flex; flex-direction: column; }
      /* The disclosure chevron; on a file row the same width stays empty, so
         a file's status sits where its sibling folders' icons do. */
      .twisty {
        flex: 0 0 16px; width: 16px; margin-right: -4px;
        font-size: 14px; color: var(--gs-fg-muted);
      }
      .file.dir:hover .twisty { color: var(--gs-fg); }
      .dicon { flex: 0 0 auto; width: 16px; font-size: 14px; color: var(--gs-fg-muted); }
      /* Where a renamed file came from takes only the room its name leaves:
         in a narrow pane the name stays whole and the old path gives way,
         from its start, while the arrow saying what it is stays. */
      .fdir.from {
        flex-basis: 0; display: flex; gap: 4px; direction: ltr;
        color: var(--gs-fg-muted);
      }
      .from-arrow { flex: 0 0 auto; }
      .from-path {
        min-width: 0; overflow: hidden; text-overflow: ellipsis;
        direction: rtl; text-align: left;
      }

      /* ── Several commits selected (issue #32) ─────────────────────── */
      /* Its own scroller: the wide layout above clips .scroll, and this pane
         is one column whatever the width — a list and what to do with it. */
      .sum {
        box-sizing: border-box;
        height: 100%;
        overflow-y: auto;
        padding: 12px 14px 18px;
      }
      .sum-inner { max-width: 760px; }
      /* The badge takes the avatar's place and size, so the header does not
         shift when a second commit is added to the selection. */
      .sum-badge {
        width: 36px; height: 36px; border-radius: 50%; flex: 0 0 auto;
        display: inline-flex; align-items: center; justify-content: center;
        color: var(--gs-accent-text);
        background: color-mix(in srgb, var(--gs-accent) 14%, var(--gs-bg));
        box-shadow: 0 0 0 1px color-mix(in srgb, var(--gs-fg) 14%, transparent);
      }
      .sum-badge .codicon { font-size: 18px; }
      :host([compact]) .sum-badge { width: 26px; height: 26px; }
      :host([compact]) .sum-badge .codicon { font-size: 14px; }
      .sum-title { font-weight: 650; font-size: 15px; line-height: 1.35; letter-spacing: -0.005em; }
      .sum-sub { color: var(--gs-fg-muted); font-size: 11.5px; margin-top: 1px; }
      .sum-list {
        list-style: none; margin: 12px 0 0; padding: 0;
        display: flex; flex-direction: column; gap: 1px;
      }
      /* A row is a button: it keeps just that commit selected. The UA chrome
         has to go explicitly, as on every other button in this pane. */
      .sum-row {
        appearance: none; box-sizing: border-box; width: 100%;
        display: grid; grid-template-columns: auto minmax(0, 1fr) auto;
        align-items: center; column-gap: 10px;
        height: 26px; padding: 0 6px; border: 0; border-radius: 5px;
        background: transparent; color: var(--gs-fg);
        font: inherit; font-size: 12.5px; text-align: left; cursor: pointer;
        transition: background 120ms;
      }
      .sum-row:hover { background: var(--gs-hover); }
      .sum-row:focus-visible { outline: 1px solid var(--gs-accent); outline-offset: -1px; }
      .sum-sha {
        font-family: var(--vscode-editor-font-family, monospace);
        font-size: calc(var(--gs-fs) * 0.9); color: var(--gs-fg-muted);
        font-variant-numeric: tabular-nums;
      }
      .sum-subject { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .sum-when { font-size: 11px; color: var(--gs-fg-subtle); white-space: nowrap; font-variant-numeric: tabular-nums; }
      /* The action row holds one button row's height before the host has
         said which actions apply, so nothing below it moves when they land. */
      .sum .actions { min-height: 35px; box-sizing: border-box; align-content: flex-start; }
      :host([compact]) .sum .actions { min-height: 31px; }
      /* ── A file's or folder's context menu (#172) ───────────────────
         The graph's commit menu's shell (gh-pop gh-ctx): fixed, fitted into
         the view by measure (menuFit.ts), never taller than the view. */
      .fmenu {
        position: fixed; left: 0; top: 0; z-index: 30;
        box-sizing: border-box;
        min-width: 200px;
        max-width: min(320px, calc(100vw - 12px));
        max-height: calc(100vh - 12px);
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 5px;
        border-radius: 8px;
        background: var(--vscode-menu-background,
          color-mix(in srgb, var(--vscode-foreground) 6%, var(--vscode-editor-background)));
        border: 1px solid var(--vscode-menu-border,
          color-mix(in srgb, var(--vscode-foreground) 18%, transparent));
        box-shadow: 0 6px 22px color-mix(in srgb, #000 38%, transparent);
        color: var(--vscode-menu-foreground, var(--vscode-foreground));
        animation: fmenu-in 120ms ease;
      }
      @keyframes fmenu-in {
        from { opacity: 0; transform: translateY(-3px); }
        to { opacity: 1; transform: translateY(0); }
      }
      @media (prefers-reduced-motion: reduce) {
        .fmenu { animation: none; }
      }
      .fmenu-item {
        appearance: none;
        display: flex; align-items: center; gap: 8px;
        width: 100%; height: 28px; padding: 0 8px;
        border: none; border-radius: 5px;
        background: transparent; color: inherit;
        font-family: var(--vscode-font-family); font-size: 12px;
        text-align: left; cursor: pointer;
      }
      .fmenu-item:hover,
      .fmenu-item:focus-visible {
        background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground));
        color: var(--vscode-menu-selectionForeground, var(--vscode-foreground));
        outline: none;
      }
      .fmenu-item .codicon { flex: 0 0 auto; font-size: 14px; }
      .fmenu-item .lbl { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .fmenu-sep {
        height: 1px; margin: 4px;
        background: color-mix(in srgb, var(--vscode-foreground) 12%, transparent);
      }
      /* The row a menu is open for says so, as VS Code's lists do. */
      .file.has-menu { outline: 1px solid var(--gs-accent); outline-offset: -1px; }
      /* What the summary's Files list is (#161), when that needs saying. */
      .sel-note { color: var(--gs-fg-muted); font-size: 11.5px; line-height: 1.45; margin: 2px 0 6px; }
    `,
  ];

  /** Several commits selected, and the summary is what this pane shows. */
  private showsSelection(): boolean {
    return !!this.selection && this.selection.commits.length > 1;
  }

  private emit(name: string, detail: unknown): void {
    this.dispatchEvent(
      new CustomEvent(name, { detail, bubbles: true, composed: true }),
    );
  }

  /** Close (X) affordance for the docked details panel — the host collapses the
   * dock so the graph reclaims the space. */
  private closeButton() {
    return html`<button class="icon-btn close-details" title="${l10n.t("Close details (Esc)")}"
      aria-label="${l10n.t("Close details")}"
      @click=${() => this.emit("gs-close", {})}>
      <span class="codicon codicon-close"></span></button>`;
  }

  render() {
    // The file menu (#172) is drawn over the pane, outside the scroller that
    // clips (and, in the wide layout, contains) the rows it opens from.
    return html`${this.paneHtml()}${this.fileMenuHtml()}`;
  }

  private paneHtml() {
    if (this.showsSelection()) {
      return this.selectionHtml(this.selection!);
    }
    const d = this.details;
    if (!d) {
      return html`<div class="empty">
        <span class="codicon codicon-git-commit"></span>
        <span class="et">${l10n.t("Select a commit to see its details")}</span>
      </div>`;
    }
    const isWip = d.kind === "wip";
    return html`<div class="scroll">
      <div class="layout">
        <div class="col-main">
          ${isWip ? this.wipHeader() : this.commitHeader(d)}
          ${!isWip ? this.messageHtml(d) : nothing}
          ${!isWip && d.refs.length ? this.refsHtml(d.refs) : nothing}
          ${!isWip ? this.metaHtml(d) : nothing}
          ${this.actionsHtml(isWip ? WIP_ACTIONS : COMMIT_ACTIONS, d)}
        </div>
        <div
          class="col-split"
          aria-label="${l10n.t("Resize the details column")}"
          aria-valuemin="280"
          aria-valuemax="560"
          aria-valuenow=${this.leftW ?? 380}
          role="separator"
          aria-orientation="vertical"
          tabindex="0"
          title="${l10n.t("Drag to resize · double-click to reset")}"
          @pointerdown=${this.onColSplitPointerDown}
          @keydown=${this.onColSplitKey}
          @dblclick=${this.resetColSplit}
        ></div>
        <div class="col-files">${this.filesHtml(d)}</div>
      </div>
    </div>`;
  }

  // ── Identity|files column divider (wide layout) ─────────────────────────────

  /** Persisted left-column width (px), or undefined for the 380px default. */
  private leftW: number | undefined;
  private static readonly LS_LEFT = "gitstudio.details.leftw";

  /** email -> avatar URL, pushed by the host (same source as the graph rows). */
  private _authorAvatars: Record<string, string> = {};
  set authorAvatars(map: Record<string, string> | undefined) {
    this._authorAvatars = map ?? {};
    this.requestUpdate();
  }
  get authorAvatars(): Record<string, string> {
    return this._authorAvatars;
  }

  private applyLeftW(): void {
    if (this.leftW !== undefined) {
      this.style.setProperty("--gs-details-left", `${this.leftW}px`);
    } else {
      this.style.removeProperty("--gs-details-left");
    }
  }

  private setLeftW(px: number): void {
    this.leftW = Math.round(Math.min(560, Math.max(280, px)));
    this.applyLeftW();
  }

  private persistLeftW(): void {
    try {
      if (this.leftW === undefined) localStorage.removeItem(CommitDetails.LS_LEFT);
      else localStorage.setItem(CommitDetails.LS_LEFT, String(this.leftW));
    } catch {
      /* storage unavailable — non-fatal */
    }
  }

  private onColSplitPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = this.leftW ?? 380;
    handle.classList.add("dragging");
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    const move = (ev: PointerEvent): void => this.setLeftW(startW + (ev.clientX - startX));
    const up = (): void => {
      handle.classList.remove("dragging");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      handle.setAttribute("aria-valuenow", String(this.leftW ?? 380));
      this.persistLeftW();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  private onColSplitKey = (e: KeyboardEvent): void => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const step = (e.shiftKey ? 24 : 8) * (e.key === "ArrowRight" ? 1 : -1);
      this.setLeftW((this.leftW ?? 380) + step);
      (e.currentTarget as HTMLElement).setAttribute(
        "aria-valuenow",
        String(this.leftW ?? 380),
      );
      this.persistLeftW();
    } else if (e.key === "Home") {
      e.preventDefault();
      this.resetColSplit();
    }
  };

  private resetColSplit = (): void => {
    this.leftW = undefined;
    this.applyLeftW();
    this.persistLeftW();
  };

  private commitHeader(d: CommitDetailsPayload) {
    const hue = avatarHue(d.authorEmail);
    const initials = authorInitials(d.author, d.authorEmail);
    // Prefer the host-resolved photo (GitHub et al) — the same map the graph
    // rows use — and fall back to Gravatar only when there isn't one. With
    // author pictures turned off there is no URL, and no <img>: the initials.
    const url =
      this._authorAvatars[(d.authorEmail || "").toLowerCase()] ??
      gravatarUrl(d.authorEmail, 72);
    const sameCommitter =
      d.committer === d.author && d.committerEmail === d.authorEmail;
    return html`<div class="head">
      <span class="avatar" style="--av-hue:${hue}">
        <span class="fallback">${initials}</span>
        ${url
          ? html`<img class="av-img" src=${url} alt="" loading="lazy" decoding="async"
              @load=${(e: Event) => (e.target as HTMLElement).classList.add("is-loaded")}
              @error=${(e: Event) => ((e.target as HTMLElement).style.display = "none")} />`
          : nothing}
      </span>
      <div class="id">
        <div class="author" title=${d.authorEmail}>${d.author}
          <span class="when" title=${absTime(d.committerDate)}>· ${relTime(d.committerDate)}</span>
        </div>
        ${sameCommitter
          ? nothing
          : html`<div class="sub-when">${l10n.t("committed by {0}", d.committer)}</div>`}
      </div>
      <div class="head-tools">
        ${d.hasRemote
          ? html`<button class="icon-btn" title=${l10n.t("Open on remote")}
              @click=${() => this.emit("gs-action", { id: "open-remote", sha: d.sha })}>
              <span class="codicon codicon-link-external"></span></button>`
          : nothing}
        ${this.closeButton()}
      </div>
    </div>`;
  }

  private wipHeader() {
    return html`<div class="head">
      <span class="avatar" style="--av-hue:35">
        <span class="fallback"><span class="codicon codicon-edit"></span></span>
      </span>
      <div class="id">
        <div class="author">${l10n.t("Uncommitted changes")}
          <span class="when">${l10n.t("in your working tree")}</span>
        </div>
        <div class="sub-when">${l10n.t("Stage, commit, stash, or discard below")}</div>
      </div>
      <div class="head-tools">${this.closeButton()}</div>
    </div>`;
  }

  /**
   * Refs, grouped by the QUESTION each one answers, with every ref visible.
   *
   * The old design was a single undifferentiated row of pills capped at three
   * with a "+N" — so `main`, `origin/main` and a random local branch looked
   * like peers, and whatever got cut was unknowable without hovering. But they
   * are not peers: one says where you are, one says whether the work is
   * published, one says what it is tagged as. Labelling the groups does the
   * explaining, so nothing has to be decoded from colour alone.
   *
   * "pushed to" matters most: it answers by PRESENCE what the old row could
   * only answer by absence. A commit with no remote ref now says "not pushed"
   * in amber, instead of silently showing one chip fewer.
   */
  private refsHtml(allRefs: WireRef[]) {
    const locals = allRefs.filter(
      (r) => r.kind === "currentHead" || r.kind === "head",
    );
    // A bare remote HEAD pointer ("origin") names no branch — it is noise here,
    // and it was the thing most often hiding inside the old "+1".
    const remotes = allRefs.filter(
      (r) => r.kind === "remoteHead" && r.name.includes("/"),
    );
    const tags = allRefs.filter((r) => r.kind === "tag");

    const chip = (r: WireRef) => {
      const cls =
        r.kind === "currentHead" ? "chip-current"
        : r.kind === "tag" ? "chip-tag"
        : r.kind === "remoteHead" ? "chip-remote"
        : "chip-head";
      const icon =
        r.kind === "tag" ? "tag" : r.kind === "remoteHead" ? "cloud" : "git-branch";
      // Labelled by the full name shorn ("release"), never git's
      // disambiguated short form ("heads/release" beside a tag "release").
      const label = r.fullName ? refLabel(r.fullName) : r.name;
      const body = html`<span class="codicon codicon-${icon}"></span
        ><span class="chip-name">${label}</span>`;
      if (!this.refMenu) {
        return html`<span class="chip ${cls}" title=${label}>${body}</span>`;
      }
      // With a graph beside the pane, a chip is the same shortcut it is in
      // the graph's rows (issue #30): its menu shows only this branch, adds it
      // to or removes it from the filter, or checks it out. The graph owns
      // the filter and the ref list, so the menu is the graph's — the pane
      // only says which chip, where (see gs-ref-menu).
      return html`<span
        class="chip ${cls}"
        data-ref-menu
        data-ref=${r.name}
        data-full=${r.fullName ?? ""}
        data-kind=${r.kind}
        role="button"
        tabindex="0"
        aria-haspopup="menu"
        title=${l10n.t("{0} — filter the graph by it, or check it out", label)}
        @click=${(e: MouseEvent) => this.onRefChipClick(r, e)}
        @contextmenu=${(e: MouseEvent) => {
          e.preventDefault();
          this.askRefMenu(r, e.currentTarget as HTMLElement, e.clientX, e.clientY, false);
        }}
        @keydown=${(e: KeyboardEvent) => this.onRefChipKey(r, e)}
      >${body}</span>`;
    };

    const row = (label: string, body: unknown) =>
      html`<div class="rrow"><span class="rlabel">${label}</span
        ><span class="rvals">${body}</span></div>`;

    return html`<div class="refs">
      ${locals.length ? row(l10n.t("tip of"), locals.map(chip)) : nothing}
      ${remotes.length
        ? row(l10n.t("pushed to"), remotes.map(chip))
        : row("", html`<span class="chip chip-unpushed"
            title=${l10n.t("This commit exists only in your local repository.")}
            ><span class="codicon codicon-cloud-upload"></span
            ><span class="chip-name">${l10n.t("not pushed")}</span></span>`)}
      ${tags.length ? row(l10n.t("tagged"), tags.map(chip)) : nothing}
      ${this.containsHtml()}
    </div>`;
  }

  /** A click opens the chip's menu — unless it ended a text selection, which
   *  is someone copying the name, not asking for a menu. */
  private onRefChipClick(r: WireRef, e: MouseEvent): void {
    // Chromium's ShadowRoot.getSelection (not in the DOM typings) sees a
    // selection inside the shadow tree; the document's is the fallback.
    const root = this.renderRoot as ShadowRoot & { getSelection?: () => Selection | null };
    const sel = root.getSelection?.() ?? window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    this.askRefMenu(r, e.currentTarget as HTMLElement, e.clientX, e.clientY, false);
  }

  /** Enter, Space, the Menu key and Shift+F10 open it from the keyboard. */
  private onRefChipKey(r: WireRef, e: KeyboardEvent): void {
    const opens =
      e.key === "Enter" || e.key === " " || e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey);
    if (!opens) return;
    e.preventDefault();
    e.stopPropagation();
    const chip = e.currentTarget as HTMLElement;
    const box = chip.getBoundingClientRect();
    this.askRefMenu(r, chip, box.left, box.bottom + 2, true);
  }

  /**
   * Ask the host for this chip's menu — `gs-ref-menu`, answered by the graph
   * (CommitGraph.openRefMenu), which resolves the chip through its ref list by
   * the FULL name the host sent with it (WireRef.fullName). The short name is
   * git's "heads/release" beside a tag of that name, which names nothing the
   * list can be searched for.
   */
  private askRefMenu(r: WireRef, chip: HTMLElement, x: number, y: number, keyboard: boolean): void {
    const sha = this.details?.sha;
    if (!sha) return;
    const detail: RefMenuRequest = { name: r.name, fullName: r.fullName ?? "", kind: r.kind, sha, x, y, keyboard, opener: chip };
    this.emit("gs-ref-menu", detail);
  }

  /**
   * The "in N branches" row — which branches CONTAIN this commit, as opposed to
   * which refs point AT it. Different question, and the one that answers "where
   * has this already landed?". It costs a history walk, so it is requested only
   * when the user expands it, and the answer is cached per sha.
   */
  private containsHtml() {
    const sha = this.details?.sha;
    if (!sha) {
      return nothing;
    }
    const state = this.containsState;
    if (state === "idle") {
      // Nothing to show yet — the request fires automatically in updated().
      // Rendering a placeholder row here would just flash on every selection.
      return nothing;
    }
    if (state === "loading") {
      return html`<div class="rrow"><span class="rlabel">${l10n.t("in")}</span
        ><span class="rvals"><span class="quiet">${l10n.t("checking…")}</span></span></div>`;
    }
    const list = this.containsList;
    if (list.length === 0) {
      return html`<div class="rrow"><span class="rlabel">${l10n.t("in")}</span
        ><span class="rvals"><span class="quiet">${l10n.t("no branches")}</span></span></div>`;
    }
    const n = `${list.length}${this.containsTruncated ? "+" : ""}`;
    return html`<div class="rrow"><span class="rlabel">${l10n.t("in")}</span
      ><span class="rvals">
        <button class="linkish" @click=${this.toggleContains}
          >${list.length === 1 ? l10n.t("{0} branch", n) : l10n.t("{0} branches", n)}</button>
        ${this.containsOpen
          ? html`<span class="contains-list">${list.map(
              (b) => html`<span class="chip chip-contains" title=${b}
                ><span class="codicon codicon-${b.includes("/") ? "cloud" : "git-branch"}"
                ></span><span class="chip-name">${b}</span></span>`,
            )}</span>`
          : nothing}
      </span></div>`;
  }

  /** sha ← parent, as one quiet monospace line. Identifiers are reference
   *  material: available, never competing with the message. */
  private metaHtml(d: CommitDetailsPayload) {
    const copied = this.copiedKey === "sha";
    // Two monospace identifiers used to sit side by side looking identical
    // while doing different things — one copies, one navigates. They are now
    // labelled and shaped differently: the sha is a copy target, each parent is
    // a link with a "go there" arrow.
    return html`<div class="meta-row">
      <span class="mlabel">${l10n.t("commit")}</span>
      <button
        class="sha-row ${copied ? "is-copied" : ""}"
        title="${l10n.t("Copy the full 40-character SHA")}"
        aria-live="polite"
        @click=${() => this.copyWithFeedback(d.sha, "sha")}>
        ${copied
          ? html`<span class="codicon codicon-check"></span><span class="copied-text">copied</span>`
          : html`${d.shortSha}<span class="codicon codicon-copy"></span>`}
      </button>
      ${d.parents.length
        ? html`<span class="parents">
            <span class="mlabel">${d.parents.length === 1 ? l10n.t("parent") : l10n.t("parents")}</span>
            ${d.parents.map(
              (p, i) => html`<button class="parent"
                title=${l10n.t("Reveal {0} in the graph", p)}
                @click=${() => this.emit("gs-reveal", { sha: p })}
                >${d.parents.length > 1
                  ? html`<span class="pnum">${i + 1}</span>`
                  : nothing}${p.slice(0, 7)}<span
                  class="codicon codicon-arrow-right"></span></button>`,
            )}
          </span>`
        : nothing}
    </div>`;
  }

  private messageHtml(d: CommitDetailsPayload) {
    const body = d.body.trim();
    return html`<div class="message">
      <div class="subject">${d.subject}</div>
      ${body ? html`<div class="body">${body}</div>` : nothing}
    </div>`;
  }

  private actionsHtml(actions: ActionDef[], d: CommitDetailsPayload) {
    return html`<div class="actions">
      ${actions.map(
        (a) => html`<button
          class="act ${a.primary ? "primary" : ""} ${a.danger ? "danger" : ""}"
          title=${a.label}
          aria-label=${a.label}
          @click=${() => this.emit("gs-action", { id: a.id, sha: d.sha })}>
          <span class="codicon codicon-${a.icon}"></span
          ><span class="act-label">${a.label}</span></button>`,
      )}
    </div>`;
  }

  /**
   * "3 commits selected" (issue #32): which commits, by whom, over what span,
   * and what can be done to all of them — the host's items, the same as the
   * right-click menu's. A row keeps just that commit selected (`gs-reveal`,
   * the parent chips' event, which every host already answers that way).
   */
  private selectionHtml(s: SelectionSummary) {
    const n = s.commits.length;
    const shas = s.commits.map((c) => c.sha);
    const authors = [...new Set(s.commits.map((c) => c.author).filter(Boolean))];
    const by =
      authors.length === 0
        ? ""
        : authors.length <= 2
          ? `by ${authors.join(" and ")}`
          : `by ${authors.length} authors`;
    const dates = s.commits.map((c) => c.authorDate).filter((d) => d > 0);
    const span =
      dates.length === 0
        ? ""
        : `${relTime(Math.min(...dates))} to ${relTime(Math.max(...dates))}`;
    const sub = [by, span].filter(Boolean).join(" · ");
    const actions = (s.actions ?? []).filter((a) => !a.sep && a.id);
    return html`<div class="sum">
      <div class="sum-inner">
        <div class="head">
          <span class="sum-badge" aria-hidden="true"><span class="codicon codicon-git-commit"></span></span>
          <div class="id">
            <div class="sum-title" role="status">${n} commits selected</div>
            ${sub ? html`<div class="sum-sub">${sub}</div>` : nothing}
          </div>
          <div class="head-tools">${this.closeButton()}</div>
        </div>
        <ul class="sum-list" aria-label="${l10n.t("Selected commits")}">
          ${s.commits.map(
            (c) => html`<li><button
              class="sum-row"
              title=${l10n.t("Select only this commit")}
              aria-label=${l10n.t("Select only {0}: {1}", c.shortSha, c.subject)}
              @click=${() => this.emit("gs-reveal", { sha: c.sha })}
            ><span class="sum-sha">${c.shortSha}</span
            ><span class="sum-subject">${c.subject}</span
            ><span class="sum-when" title=${absTime(c.authorDate)}>${c.author} · ${relTime(c.authorDate)}</span
            ></button></li>`,
          )}
        </ul>
        <div class="actions" aria-label=${l10n.t("Actions for {0} commits", n)} aria-busy=${s.actions ? "false" : "true"}>
          ${actions.map(
            (a) => html`<button
              class="act ${a.danger ? "danger" : ""}"
              data-action=${a.id}
              title=${a.label}
              aria-label=${a.label}
              @click=${() => this.emit("gs-selection-action", { id: a.id, shas } satisfies SelectionActionRequest)}>
              ${a.icon ? html`<span class="codicon codicon-${a.icon}"></span>` : nothing}<span
                class="act-label">${a.label}</span></button>`,
          )}
        </div>
        ${this.selectionFilesHtml(s)}
      </div>
    </div>`;
  }

  /**
   * The selection's Files changed (#161), as one commit's are: a list or a
   * tree, a click opening the file's diff. A run of commits is one change
   * with git's line counts; any other selection is combined file by file,
   * which can take in commits between them, and the list says so.
   */
  private selectionFilesHtml(s: SelectionSummary) {
    const f = s.files;
    if (f === undefined) return nothing;
    const title = l10n.t("Files changed");
    const key = selectionKey(s.commits.map((c) => c.sha));
    if (f === "loading" || f === "failed") {
      this.litGroups = new Set();
      return html`<div class="files-head" aria-busy=${f === "loading" ? "true" : "false"}>
          <span class="files-title">${title}</span>
        </div>
        ${f === "failed"
          ? html`<div class="sel-note" role="status">${l10n.t("Couldn't read the files these commits changed.")}</div>`
          : nothing}`;
    }
    const files = f.files;
    let add = 0, del = 0;
    for (const x of files) {
      if (x.additions > 0) add += x.additions;
      if (x.deletions > 0) del += x.deletions;
    }
    const o = this.activeFile;
    this.litGroups = new Set(o && o.sha === key && files.some((x) => x.path === o.path) ? [SELECTION_FILES] : []);
    return html`<div class="files-head">
        <span class="files-title">${title}</span>
        <span class="files-count">${files.length}</span>
        ${f.kind === "stack" && (add || del)
          ? html`<span class="files-stat"><span class="add">+${add}</span><span class="del">−${del}</span></span>`
          : nothing}
        ${files.length ? this.filesLayoutButton() : nothing}
      </div>
      ${f.kind === "pieces" && files.length
        ? html`<div class="sel-note">${f.divergent
            ? l10n.t(
                "These commits are on more than one line of history, so a file's diff can include commits that aren't selected and leave out a change made on another line.",
              )
            : l10n.t(
                "Not one unbroken run of commits, so a file's diff can also include commits in between that aren't selected.",
              )}</div>`
        : nothing}
      ${files.length
        ? this.filesList(SELECTION_FILES, title, files, false)
        : html`<div class="sel-note">${l10n.t("Together, these commits change no files.")}</div>`}`;
  }

  private filesHtml(d: CommitDetailsPayload) {
    const files = d.files;
    let add = 0, del = 0;
    for (const f of files) {
      if (f.additions > 0) add += f.additions;
      if (f.deletions > 0) del += f.deletions;
    }
    const title = d.kind === "wip" ? l10n.t("Changes") : l10n.t("Files changed");
    const header = html`<div class="files-head">
      <span class="files-title">${title}</span>
      <span class="files-count">${files.length}</span>
      ${add || del
        ? html`<span class="files-stat"><span class="add">+${add}</span><span class="del">−${del}</span></span>`
        : nothing}
      ${files.length ? this.filesLayoutButton() : nothing}
    </div>`;

    if (files.length === 0) {
      this.litGroups = new Set();
      return html`${header}<div class="group-label" style="text-transform:none;letter-spacing:0">${l10n.t("No file changes.")}</div>`;
    }

    // WIP splits into staged / unstaged groups.
    if (d.kind === "wip" && d.stagedCount !== undefined) {
      const staged = files.slice(0, d.stagedCount);
      const unstaged = files.slice(d.stagedCount);
      this.litGroups = this.litGroupsFor(d, [["staged", staged], ["unstaged", unstaged]]);
      return html`${header}
        ${staged.length ? html`<div class="group-label">${l10n.t("Staged")}</div>${this.filesList("staged", l10n.t("Staged"), staged, true)}` : nothing}
        ${unstaged.length ? html`<div class="group-label">${l10n.t("Unstaged")}</div>${this.filesList("unstaged", l10n.t("Unstaged"), unstaged, true)}` : nothing}`;
    }
    this.litGroups = this.litGroupsFor(d, [["files", files]]);
    return html`${header}${this.filesList("files", title, files, d.kind === "wip")}`;
  }

  /**
   * Which lists light the open file's row (#158): the list it was clicked
   * in, while that list still has it; otherwise every list that has it.
   * Staging or unstaging the file moves it to the other list with its diff
   * still open, and the light goes with it.
   */
  private litGroupsFor(d: CommitDetailsPayload, lists: [string, CommitFileChange[]][]): Set<string> {
    const o = this.activeFile;
    if (!o || o.sha !== d.sha) return new Set();
    const having = lists.filter(([, fs]) => fs.some((f) => f.path === o.path)).map(([g]) => g);
    return new Set(o.group !== undefined && having.includes(o.group) ? [o.group] : having);
  }

  /**
   * View as Tree / View as List — the toggle VS Code's Source Control view
   * has: its icon and its name are where it takes you (#81).
   */
  private filesLayoutButton() {
    const tree = this.filesLayout === "tree";
    const label = tree ? l10n.t("View as List") : l10n.t("View as Tree");
    return html`<button class="icon-btn files-layout" title=${label} aria-label=${label}
      @click=${this.toggleFilesLayout}>
      <span class="codicon codicon-${tree ? "list-flat" : "list-tree"}" aria-hidden="true"></span></button>`;
  }

  private toggleFilesLayout = (): void => {
    this.filesLayout = this.filesLayout === "tree" ? "list" : "tree";
    // Every pane hears it (and repaints); this one already has.
    saveFilesLayout(this.filesLayout);
    this.requestUpdate();
    // A host with other graphs of its own (the extension's editor tab and
    // bottom panel) passes it on to them; the desktop needs nothing more.
    this.emit("gs-files-layout", { layout: this.filesLayout });
  };

  /**
   * One list of files, as a list or as a tree. Either way it is the tree
   * widget VS Code's own lists are — one run of treeitems, all at level 1 in
   * the list — so the keys are the same in both, and a row is the same row.
   */
  private filesList(group: string, label: string, files: CommitFileChange[], wip: boolean) {
    const tree = this.filesLayout === "tree";
    const rows = tree ? treeRows(files, this.closedDirs.get(group)) : listRows(files);
    this.groupFiles.set(group, files);
    return html`<div class="ftree" role="tree" aria-label=${label} data-group=${group}
      @keydown=${this.onFilesKey} @focusin=${this.onFilesFocus} @contextmenu=${this.onFilesContextMenu}>
      ${repeat(
        rows,
        (r) => r.key,
        (r) => (r.kind === "dir" ? this.dirRow(group, r) : this.fileRow(r.file, wip, r, tree, group)),
      )}
    </div>`;
  }

  /** A folder: its name, and what everything under it adds up to. A click
   *  (or Enter, Space, → and ←) opens or closes it. */
  private dirRow(group: string, r: FolderRow) {
    const t = r.tally;
    return html`<div
      class="file dir ${this.hasFileMenu(group, r.key) ? "has-menu" : ""}"
      role="treeitem"
      tabindex="-1"
      data-key=${r.key}
      data-dir=${r.path}
      aria-level=${r.level}
      aria-setsize=${r.setsize}
      aria-posinset=${r.posinset}
      aria-expanded=${r.expanded ? "true" : "false"}
      style=${styleMap({ "--depth": String(r.level - 1) })}
      title=${r.path}
      @click=${() => this.toggleDir(group, r.path)}>
      <span class="twisty codicon codicon-${r.expanded ? "chevron-down" : "chevron-right"}" aria-hidden="true"></span>
      <span class="dicon codicon codicon-${r.expanded ? "folder-opened" : "folder"}" aria-hidden="true"></span>
      <span class="fname">${r.name}</span>
      <span class="fdir"></span>
      <span class="fnums">
        ${t.additions ? html`<span class="add">+${t.additions}</span>` : nothing}
        ${t.deletions ? html`<span class="del">−${t.deletions}</span>` : nothing}
      </span>
    </div>`;
  }

  /** Open or close a folder; `open` given, only that way. */
  private toggleDir(group: string, path: string, open?: boolean): void {
    let closed = this.closedDirs.get(group);
    if (!closed) {
      closed = new Set();
      this.closedDirs.set(group, closed);
    }
    const isOpen = !closed.has(path);
    const next = open ?? !isOpen;
    if (next === isOpen) return;
    if (next) closed.delete(path);
    else closed.add(path);
    this.requestUpdate();
  }

  /** The keyboard is on a row: that row is its list's Tab stop from now on. */
  private onFilesFocus = (e: FocusEvent): void => {
    const list = e.currentTarget as HTMLElement;
    const row = (e.target as Element | null)?.closest?.<HTMLElement>('[role="treeitem"]');
    if (!row?.dataset.key) return;
    this.filesFocus.set(list.dataset.group ?? "files", row.dataset.key);
    this.syncFilesTabStops(list);
  };

  /**
   * One Tab stop per list (a roving tabindex): the row the keyboard was last
   * on, else the first. The rows are drawn with tabindex -1 and only this
   * changes it, so a repaint never fights it.
   */
  private syncFilesTabStops(only?: HTMLElement): void {
    const lists = only ? [only] : [...this.renderRoot.querySelectorAll<HTMLElement>(".ftree")];
    for (const list of lists) {
      const rows = [...list.querySelectorAll<HTMLElement>('[role="treeitem"]')];
      const want = this.filesFocus.get(list.dataset.group ?? "files");
      // Where the keyboard was last, else the file whose diff is open (#158).
      const stop = rows.find((r) => r.dataset.key === want) ?? rows.find((r) => r.classList.contains("active")) ?? rows[0];
      for (const r of rows) {
        const t = r === stop ? 0 : -1;
        if (r.tabIndex !== t) r.tabIndex = t;
      }
    }
  }

  /**
   * The keys of the Changes view's own tree: ↑ ↓, Home End and Page Up/Down
   * move; → opens a folder or steps into it, ← closes one or steps out to the
   * folder it is in; Enter or Space does what a click does — opens a file's
   * diff, or opens and closes a folder.
   */
  private onFilesKey = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const list = e.currentTarget as HTMLElement;
    const row = (e.target as Element | null)?.closest?.<HTMLElement>('[role="treeitem"]');
    if (!row || !list.contains(row)) return;
    const rows = [...list.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    const i = rows.indexOf(row);
    const level = (r: HTMLElement): number => Number(r.getAttribute("aria-level")) || 1;
    const go = (j: number): void => {
      const to = rows[Math.max(0, Math.min(rows.length - 1, j))];
      if (!to || to === row) return;
      to.focus({ preventScroll: true });
      to.scrollIntoView({ block: "nearest" });
    };
    const k = e.key;
    // The row's context menu from the keyboard (#172): the menu key, or
    // Shift+F10 — here, above where a Shift-modified key is passed over.
    if (k === "ContextMenu" || (k === "F10" && e.shiftKey)) {
      e.preventDefault();
      const name = row.querySelector(".fname")?.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      const left = name ? name.left : box.left;
      this.openFileMenu(list, row, { left, top: box.top, right: left, bottom: box.bottom });
      return;
    }
    if (k === "ArrowDown" || k === "ArrowUp" || k === "Home" || k === "End" || k === "PageDown" || k === "PageUp") {
      e.preventDefault();
      // A page is what the pane shows of the list: measured on the box that
      // scrolls it. That is the files column only in the wide split; stacked,
      // the column is as tall as every row and the pane's own box scrolls.
      const page = Math.max(1, Math.floor(this.filesViewport(list) / (row.offsetHeight || 26)) - 1);
      go(k === "ArrowDown" ? i + 1 : k === "ArrowUp" ? i - 1
        : k === "Home" ? 0 : k === "End" ? rows.length - 1
        : k === "PageDown" ? i + page : i - page);
      return;
    }
    if (e.shiftKey) return;
    const group = list.dataset.group ?? "files";
    const expanded = row.getAttribute("aria-expanded");
    const dir = row.dataset.dir;
    if (k === "ArrowRight") {
      e.preventDefault();
      if (expanded === "false" && dir !== undefined) this.toggleDir(group, dir, true);
      else if (expanded === "true" && rows[i + 1] && level(rows[i + 1]) > level(row)) go(i + 1);
      return;
    }
    if (k === "ArrowLeft") {
      e.preventDefault();
      if (expanded === "true" && dir !== undefined) {
        this.toggleDir(group, dir, false);
        return;
      }
      for (let j = i - 1; j >= 0; j--) {
        if (level(rows[j]) < level(row)) {
          go(j);
          return;
        }
      }
      return;
    }
    if (k === "Enter" || k === " ") {
      e.preventDefault();
      // Space on a file opens its diff and leaves the keyboard here, as the
      // Explorer's Space does: ↓ Space ↓ Space walks the diffs, the lit row
      // following. Enter (and a click) opens it to read.
      this.keepFocusOnOpen = k === " " && dir === undefined;
      try {
        row.click();
      } finally {
        this.keepFocusOnOpen = false;
      }
    }
  };

  // ── A file's or folder's context menu (#172) ───────────────────────────────

  /** A right-click on a row opens its menu; anywhere else in the list, the browser's own. */
  private onFilesContextMenu = (e: MouseEvent): void => {
    const list = e.currentTarget as HTMLElement;
    const row = (e.target as Element | null)?.closest?.<HTMLElement>('[role="treeitem"]');
    if (!row || !list.contains(row)) return;
    e.preventDefault();
    // The menu key fires this too, after its keydown opened the menu: one menu.
    if (this.hasFileMenu(list.dataset.group ?? "files", row.dataset.key ?? "")) return;
    this.openFileMenu(list, row, atPoint(e.clientX, e.clientY));
  };

  private hasFileMenu(group: string, key: string): boolean {
    return this.fileMenu?.group === group && this.fileMenu.key === key;
  }

  /** Open `row`'s menu beside `anchor`. Its first item takes the keyboard once it is drawn (placeFileMenu). */
  private openFileMenu(list: HTMLElement, row: HTMLElement, anchor: MenuAnchor): void {
    const group = list.dataset.group ?? "files";
    const key = row.dataset.key;
    if (!key) return;
    const dir = row.dataset.dir;
    const path = dir ?? key.slice(2);
    const file = dir === undefined ? this.groupFiles.get(group)?.find((f) => f.path === path) : undefined;
    if (dir === undefined && !file) return;
    this.closeFileMenu();
    // The row is where the keyboard comes back to, and its list's Tab stop.
    if (this.shadowRoot?.activeElement !== row) row.focus({ preventScroll: true });
    const wip = group !== SELECTION_FILES && this.details?.kind === "wip";
    this.fileMenu = { group, key, path, file, wip, anchor, placed: false };
    // A pointer going down anywhere but the menu closes it, as every menu here
    // does; a click in another editor or app never reaches the page, and focus
    // leaving it is the sign of that (closeOnFocusLeave, #103).
    document.addEventListener("pointerdown", this.onDocPointerDown, true);
    this.stopFileMenuLeave = closeOnFocusLeave(() => this.closeFileMenu());
    this.requestUpdate();
  }

  private onDocPointerDown = (e: PointerEvent): void => {
    const menu = this.renderRoot.querySelector(".fmenu");
    if (menu && e.composedPath().includes(menu)) return;
    this.closeFileMenu();
  };

  /**
   * Close the file menu; `refocus` hands the keyboard back to its row. A menu
   * that closes on its own (another commit arrived, its row left the list)
   * while it had the keyboard hands it back too — to its row if still drawn,
   * else to its list's Tab stop — rather than dropping it on the page.
   */
  private closeFileMenu(refocus = false): void {
    document.removeEventListener("pointerdown", this.onDocPointerDown, true);
    this.stopFileMenuLeave?.();
    this.stopFileMenuLeave = undefined;
    const m = this.fileMenu;
    if (!m) return;
    const active = this.shadowRoot?.activeElement ?? null;
    const hadKeyboard = !!active && !!this.renderRoot.querySelector(".fmenu")?.contains(active);
    this.fileMenu = null;
    this.requestUpdate();
    if (refocus) {
      this.rowFor(m.group, m.key)?.focus({ preventScroll: true });
    } else if (hadKeyboard) {
      void this.updateComplete.then(() => {
        const list = [...this.renderRoot.querySelectorAll<HTMLElement>(".ftree")].find(
          (l) => (l.dataset.group ?? "files") === m.group,
        );
        const target =
          this.rowFor(m.group, m.key) ??
          list?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ??
          this.renderRoot.querySelector<HTMLElement>('.ftree [role="treeitem"][tabindex="0"]');
        target?.focus({ preventScroll: true });
      });
    }
  }

  /** A list's row by its key, while it is drawn. */
  private rowFor(group: string, key: string): HTMLElement | undefined {
    const list = [...this.renderRoot.querySelectorAll<HTMLElement>(".ftree")].find((l) => (l.dataset.group ?? "files") === group);
    return [...(list?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])].find((r) => r.dataset.key === key);
  }

  /**
   * Once the menu is drawn: put it where it fits (menuFit.ts, #103) and give
   * its first item the keyboard — after a right-click too, so Escape and the
   * arrows work at once; only a key shows the focus ring (:focus-visible).
   * A row gone from the list (the working tree refreshed) takes its menu with it.
   */
  private placeFileMenu(): void {
    const m = this.fileMenu;
    if (!m) return;
    if (!this.rowFor(m.group, m.key)) {
      this.closeFileMenu();
      return;
    }
    // The working tree refreshed under the menu: its file is read again, so
    // the items and Open Changes follow what the row says now. A file whose
    // status changed (modified → deleted) is a different question: close.
    if (m.file) {
      const fresh = this.groupFiles.get(m.group)?.find((f) => f.path === m.path);
      if (!fresh || fresh.status !== m.file.status || fresh.oldPath !== m.file.oldPath) {
        this.closeFileMenu();
        return;
      }
      m.file = fresh;
    }
    if (m.placed) return;
    const menu = this.renderRoot.querySelector<HTMLElement>(".fmenu");
    if (!menu) return;
    // A host with a panel right under this pane that a menu must not cover —
    // the desktop's bottom dock — opts in with `--gs-menu-floor: graph` (as the
    // graph's menus read it, commit-graph.ts fitCtxMenu): the menu then ends at
    // the pane's bottom edge. Elsewhere it may use the whole page.
    const floorAtPane = getComputedStyle(this).getPropertyValue("--gs-menu-floor").trim() === "graph";
    const bottomReserve = floorAtPane ? Math.max(0, window.innerHeight - this.getBoundingClientRect().bottom) : 0;
    fitMenu(menu, m.anchor, { bottomReserve });
    m.placed = true;
    menu.querySelector<HTMLElement>(".fmenu-item")?.focus();
  }

  /**
   * What the menu offers for its row: only what this host can do (fileActions),
   * and only what makes sense for the row. A deleted file has no working-tree
   * copy to open or reveal; a folder has no changes of its own to open, and
   * opens and closes its whole subtree instead.
   */
  private fileMenuItems(m: FileMenuState): FileMenuItem[] {
    const can = (a: FileActionId): boolean => this.fileActions.includes(a);
    const dir = !m.file;
    const there = !dir ? m.file!.status !== "D" : true;
    const groups: (FileMenuItem | false)[][] = [
      dir
        ? [
            { id: "expandAll", label: l10n.t("Expand All Folders"), icon: "chevron-down" },
            { id: "collapseAll", label: l10n.t("Collapse All Folders"), icon: "chevron-right" },
          ]
        : [
            { id: "openChanges", label: l10n.t("Open Changes"), icon: "git-compare" },
            can("openFile") && there && { id: "openFile", label: l10n.t("Open File"), icon: "go-to-file" },
          ],
      [
        can("reveal") && there && { id: "reveal", label: l10n.t("Reveal in Explorer View"), icon: "file" },
        can("revealInOS") && there && { id: "revealInOS", label: this.revealInOSLabel, icon: "folder-opened" },
      ],
      [
        can("copyPath") && { id: "copyPath", label: l10n.t("Copy Path"), icon: "copy" },
        can("copyRelativePath") && { id: "copyRelativePath", label: l10n.t("Copy Relative Path"), icon: "copy" },
      ],
      [can("history") && { id: "history", label: dir ? l10n.t("Show Folder History") : l10n.t("Show File History"), icon: "history" }],
    ];
    const out: FileMenuItem[] = [];
    for (const g of groups) {
      const items = g.filter((i): i is FileMenuItem => !!i);
      if (!items.length) continue;
      if (out.length) out.push("sep");
      out.push(...items);
    }
    return out;
  }

  private fileMenuHtml() {
    const m = this.fileMenu;
    if (!m) return nothing;
    const name = m.path.slice(m.path.lastIndexOf("/") + 1);
    return html`<div class="fmenu" role="menu" aria-label=${l10n.t("Actions for {0}", name)}
      @keydown=${this.onFileMenuKey} @contextmenu=${(e: Event) => e.preventDefault()}>
      ${this.fileMenuItems(m).map((it) =>
        it === "sep"
          ? html`<div class="fmenu-sep" role="separator"></div>`
          : html`<button class="fmenu-item" type="button" role="menuitem" tabindex="-1" data-action=${it.id}
              @click=${() => this.pickFileMenu(it.id)}>
              <span class="codicon codicon-${it.icon}" aria-hidden="true"></span><span class="lbl">${it.label}</span>
            </button>`,
      )}
    </div>`;
  }

  /** ↑ ↓ Home End walk the items; Escape and Tab close the menu, the keyboard back on its row. */
  private onFileMenuKey = (e: KeyboardEvent): void => {
    // Nothing here is for the page: Escape would close the details dock too.
    e.stopPropagation();
    const items = [...this.renderRoot.querySelectorAll<HTMLElement>(".fmenu-item")];
    const i = items.indexOf(this.shadowRoot?.activeElement as HTMLElement);
    const n = items.length;
    switch (e.key) {
      case "Escape":
      case "Tab":
        e.preventDefault();
        this.closeFileMenu(true);
        return;
      case "ArrowDown":
      case "ArrowUp":
        e.preventDefault();
        items[i < 0 ? (e.key === "ArrowDown" ? 0 : n - 1) : (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n]?.focus();
        return;
      case "Home":
      case "End":
        e.preventDefault();
        items[e.key === "Home" ? 0 : n - 1]?.focus();
        return;
      case "ContextMenu":
      case "F10":
        e.preventDefault();
        return;
    }
  };

  private pickFileMenu(id: Exclude<FileMenuItem, "sep">["id"]): void {
    const m = this.fileMenu;
    if (!m) return;
    this.closeFileMenu(true);
    if (id === "openChanges") {
      if (m.file) this.openFileRow(m.file, m.wip, m.group);
      return;
    }
    if (id === "expandAll" || id === "collapseAll") {
      this.setFoldersOpen(m.group, m.path, id === "expandAll");
      return;
    }
    this.emit("gs-file-action", { action: id, path: m.path, dir: !m.file, group: m.group } satisfies FileActionRequest);
  }

  /** Open, or close, `folder` and every folder under it. */
  private setFoldersOpen(group: string, folder: string, open: boolean): void {
    let closed = this.closedDirs.get(group);
    if (!closed) {
      closed = new Set();
      this.closedDirs.set(group, closed);
    }
    for (const p of foldersUnder(this.groupFiles.get(group) ?? [], folder)) {
      if (open) closed.delete(p);
      else closed.add(p);
    }
    this.requestUpdate();
  }

  /** A file row was clicked (or Enter / Space): it is the open file now, and the host opens its diff. */
  private openFileRow(f: CommitFileChange, wip: boolean, group: string): void {
    if (group === SELECTION_FILES) {
      this.openSelectionFile(f as CombinedFileChange);
      return;
    }
    const sha = this.details?.sha;
    if (sha !== undefined) {
      this.activeFile = { sha, path: f.path, group };
      this.requestUpdate();
    }
    this.emit("gs-file-open", {
      path: f.path,
      oldPath: f.oldPath,
      status: f.status,
      wip,
      ...(this.keepFocusOnOpen ? { preserveFocus: true } : {}),
    });
  }

  /** A file of the selection's combined change: it is the open file now, and the host opens its diff (#161). */
  private openSelectionFile(f: CombinedFileChange): void {
    const s = this.selection;
    if (!s) return;
    const key = selectionKey(s.commits.map((c) => c.sha));
    this.activeFile = { sha: key, path: f.path, group: SELECTION_FILES };
    this.requestUpdate();
    this.emit("gs-selection-file-open", {
      key,
      path: f.path,
      ...(f.oldPath ? { oldPath: f.oldPath } : {}),
      status: f.status,
      from: f.from,
      to: f.to,
      ...(this.keepFocusOnOpen ? { preserveFocus: true } : {}),
    } satisfies SelectionFileRequest);
  }

  /** Whether this row is the open file's (#158), in a list that lights it this paint. */
  private isActiveFile(f: CommitFileChange, group: string): boolean {
    return this.activeFile?.path === f.path && this.litGroups.has(group);
  }

  /** The height of the box that scrolls this list: its nearest ancestor in
   *  the pane that scrolls on the vertical axis, else the pane. */
  private filesViewport(list: HTMLElement): number {
    for (let el = list.parentElement; el; el = el.parentElement) {
      const y = getComputedStyle(el).overflowY;
      if (y === "auto" || y === "scroll") return el.clientHeight;
    }
    return this.clientHeight;
  }

  /**
   * One file's row — the same in the list and in the tree. The list shows the
   * folder it is in beside its name; the tree already says that, so there the
   * gray text is where a renamed file came from.
   */
  private fileRow(f: CommitFileChange, wip: boolean, place: FileRow, tree: boolean, group: string) {
    const st = statusColor(f.status);
    const active = this.isActiveFile(f, group);
    const slash = f.path.lastIndexOf("/");
    const name = slash === -1 ? f.path : f.path.slice(slash + 1);
    const dir = slash === -1 ? "" : f.path.slice(0, slash);
    const binary = f.additions < 0 || f.deletions < 0;
    // In the tree a rename says where it came from: the old name when it only
    // changed its name, the whole old path when it moved.
    const from = f.oldPath
      ? f.oldPath.slice(0, f.oldPath.lastIndexOf("/") + 1) === f.path.slice(0, slash + 1)
        ? f.oldPath.slice(f.oldPath.lastIndexOf("/") + 1)
        : f.oldPath
      : "";
    return html`<div
      class="file ${f.status === "D" ? "deleted" : ""} ${active ? "active" : ""} ${this.hasFileMenu(group, place.key) ? "has-menu" : ""}"
      role="treeitem"
      tabindex="-1"
      data-key=${place.key}
      aria-level=${place.level}
      aria-setsize=${place.setsize}
      aria-posinset=${place.posinset}
      aria-selected=${active ? "true" : "false"}
      style=${styleMap({ "--st": st, "--depth": String(place.level - 1) })}
      title=${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
      @click=${() => this.openFileRow(f, wip, group)}>
      ${tree ? html`<span class="twisty" aria-hidden="true"></span>` : nothing}
      <span class="fstatus">${f.status}</span>
      <span class="fname">${name}</span>
      ${tree
        ? from
          ? html`<span class="fdir from"><span class="from-arrow">←</span><span
              class="from-path"><bdi dir="ltr">${from}</bdi></span></span>`
          : html`<span class="fdir"></span>`
        : dir
          ? html`<span class="fdir"><bdi dir="ltr">${dir}</bdi></span>`
          : html`<span class="fdir"></span>`}
      ${this.openWorkspaceFile && f.status !== "D"
        ? // Out of the tab order: the row is one stop in a roving tree, and a
          // button in every row made a long commit's list a Tab per file. It
          // shows on the row's hover and focus, as VS Code's own inline
          // list actions do.
          html`<button class="icon-btn fopen" tabindex="-1"
            title=${l10n.t("Open working tree file")} aria-label=${l10n.t("Open working tree file")}
            @click=${(e: MouseEvent) => {
              e.stopPropagation();
              this.emit("gs-workspace-file-open", { path: f.path });
            }}><span class="codicon codicon-go-to-file" aria-hidden="true"></span></button>`
        : nothing}
      <span class="fnums">
        ${binary
          ? html`<span class="bin">bin</span>`
          : html`<span class="bar">${statBar(f.additions, f.deletions)}</span>
              ${f.additions ? html`<span class="add">+${f.additions}</span>` : nothing}
              ${f.deletions ? html`<span class="del">−${f.deletions}</span>` : nothing}`}
      </span>
    </div>`;
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

function statusColor(status: string): string {
  switch (status) {
    case "A": return "var(--gs-added)";
    case "D": return "var(--gs-deleted)";
    case "R":
    case "C": return "var(--gs-renamed)";
    default: return "var(--gs-modified)";
  }
}

/** Proportional add/del meter: length log-scales with the change size, the
 *  green/red split is the true ratio (floored so a tiny side stays visible) —
 *  the same visual language as the graph's CHANGES column. */
function statBar(add: number, del: number) {
  const total = add + del;
  if (total === 0) {
    return html`<i style="width:14px"></i>`;
  }
  const barW = Math.round(Math.min(40, 12 + 9 * Math.log10(1 + total)));
  let a = Math.round((add / total) * 100);
  if (add > 0 && del > 0) a = Math.min(90, Math.max(10, a));
  return html`${add > 0
    ? html`<i class="a" style="width:${(a / 100) * barW}px"></i>`
    : nothing}${del > 0
    ? html`<i class="d" style="width:${((100 - a) / 100) * barW}px"></i>`
    : nothing}`;
}

const MIN = 60, HOUR = 3600, DAY = 86400, MONTH = 2592000, YEAR = 31536000;
function relTime(epoch: number, now = Date.now() / 1000): string {
  const d = Math.max(0, Math.floor(now - epoch));
  if (d < MIN) return "just now";
  if (d < HOUR) return `${Math.floor(d / MIN)}m ago`;
  if (d < DAY) return `${Math.floor(d / HOUR)}h ago`;
  if (d < MONTH) return `${Math.floor(d / DAY)}d ago`;
  if (d < YEAR) return `${Math.floor(d / MONTH)}mo ago`;
  return `${Math.floor(d / YEAR)}y ago`;
}

if (!customElements.get("gitstudio-commit-details")) {
  customElements.define("gitstudio-commit-details", CommitDetails);
}

declare global {
  interface HTMLElementTagNameMap {
    "gitstudio-commit-details": CommitDetails;
  }
}
