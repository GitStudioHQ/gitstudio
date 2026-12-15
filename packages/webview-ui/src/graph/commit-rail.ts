// <gitstudio-commit-rail> — the sidebar-native commit log.
//
// A ground-up rebuild of the Commits sidebar surface. The editor-area
// <gitstudio-graph> is a TABLE you study (columns, docked details, avatars on
// nodes); a 250–350px sidebar can't carry that, so this element is a LOG you
// scan, designed for the space:
//
//   · two-line 40px rows — the subject owns line 1 edge-to-edge; refs, author
//     and age share a muted line 2 — instead of one truncated table row
//   · the TRUE topology at sidebar scale: the exact same gutter renderer as
//     the editor graph (verticals-over-diagonals, halo-punched junctions) at
//     a 12px pitch, with MINI author avatars riding the commit nodes. Lanes
//     beyond the rendered strip clip at its edge — never remapped, so the
//     geometry is always honest (no dangling curves or orphan dots)
//   · refs as micro-chips with the graph's remote-folding (origin/x merges
//     into the local x chip as a cloud tail), capped at 2 + "+N"
//   · NO docked details pane: single-click selects, double-click / Enter /
//     the row's hover action promote the commit to the full Commit Graph
//     panel — the sidebar navigates, the panel inspects
//   · the same wire protocol as the big graph (graphInit/graphAppend/
//     commitMenu/revealCommit), so the host is shared
//
// Rows are virtualized with @tanstack/virtual-core and painted imperatively
// (innerHTML window) exactly like <gitstudio-graph> — only the visible window
// exists in the DOM.

import { LitElement, html, css, nothing } from "lit";
import { codiconStyles } from "../styles/codicons";
import { hostTokens } from "../styles/hostTokens";
import {
  Virtualizer,
  observeElementRect,
  observeElementOffset,
  elementScroll,
  type VirtualItem,
} from "@tanstack/virtual-core";
import type {
  WireRow,
  WireRef,
  GraphRefEntry,
  GraphRefFilter,
  RefPreset,
} from "@gitstudio/host-bridge/graphProtocol";
import { renderRowGutterSVG } from "./gutter";
import { paletteForTheme, observeGraphTheme } from "./lanePalette";
import { gravatarUrl, avatarHtml, onGravatarChange } from "./avatar";
import { RefTip, refTipStyles, tipAriaLabel, tipData } from "./refTip";
import { esc, relTime, absTime } from "./format";
import {
  type SearchScope,
  SEARCH_SCOPES,
  LS_SEARCH_SCOPE,
  rowMatches,
} from "./search";
import {
  REF_PRESETS,
  activePreset,
  addRefs,
  chipCheckout,
  chipMerge,
  chipMergeInto,
  groupRefs,
  presetFilter,
  presetUnavailable,
  refDisplayName,
  refFilterHint,
  refFilterLabel,
  removeRefs,
  scrollKey,
  toggleRef,
} from "./refFilter";
import { chipRefs, presetRefs, sameRefFilter } from "@gitstudio/host-bridge/graphRefFilter";
import { chipLabel, foldRefs } from "./refLayout";
import { atPoint, closeOnFocusLeave, fitMenu, type MenuAnchor } from "../menuFit";
import {
  NO_SELECTION,
  clickSelect,
  collapse,
  contextSelect,
  inOrder,
  isMany,
  moveTo,
  only,
  reconcile,
  type Selection,
} from "./multiSelect";
import * as l10n from "@vscode/l10n";

// ── Layout constants (the sidebar's visual contract) ────────────────────────
const ROW_HEIGHT = 40;
/** Horizontal pitch between rail lanes — sparse enough that the avatar
 * reads unambiguously on ITS lane (adjacent lines stay a pitch away). */
const PITCH = 20;
/** Mini author avatar diameter, px — sits ON the commit node. */
const AVATAR_SIZE = 17;
/** The rendered strip covers this many lanes at most; deeper lanes clip at
 * its edge (real geometry, honestly cut — never remapped). */
const MAX_RAIL_LANES = 12;
const NODE_RADIUS = 3.75;
/** Left inset so a lane-0 avatar isn't clipped (avatar half + 1). */
const RAIL_INSET = 10;
/** Right breathing room between a row's last active lane and its text. */
const RAIL_GAP = 8;
const OVERSCAN = 14;
/** Trigger a loadMore when within this many rows of the bottom. */
const LOAD_MORE_THRESHOLD = 60;
/** Pages a reveal may page in on its own before giving up on a sha that is
 * further back than that — bounded, so a sha that is not in the log at all
 * (the host's pages are `--all`; a reflog-only commit never arrives) cannot
 * walk the whole history. Mirrors the host's own reveal bound. */
const REVEAL_PAGE_LIMIT = 25;
/** Ref chips shown on the meta line before collapsing into "+N". */
const MAX_CHIPS = 2;
/** The widest a cursor-positioned .pop can render (its CSS max-width). */
const POP_MAX_W = 240;
/** The all-zeros sha marks the synthetic "uncommitted changes" (WIP) row. */
const ZERO_SHA_RE = /^0{40}$/;
/** Only commits share a selection of several (issue #32) — as in the graph. */
const canJoin = (sha: string): boolean => !ZERO_SHA_RE.test(sha);
export type RailAction =
  /** Promote to the editor-area Commit Graph, revealed at this commit. */
  | { type: "open"; sha: string }
  /** The commit menu for `sha` — or, with `shas`, for the selection of
   *  several it is part of (issue #32), newest first. */
  | { type: "context"; sha: string; shas?: string[]; x: number; y: number }
  | { type: "menuAction"; sha: string; shas?: string[]; id: string }
  | { type: "copy"; text: string }
  | { type: "loadMore" }
  | { type: "refresh" }
  /** The Branches picker changed the filter (issue #30): rebuild the log
   *  around these fully-qualified refs (null = all), and remember it. */
  | { type: "setRefFilter"; refs: GraphRefFilter }
  /** "Checkout <ref>" from a chip's own menu — the host runs it as it runs
   *  the commit menu's item of the same name (a tag asks first). `fullName`
   *  is the ref resolved through the picker's list (chipRefs): the chip's
   *  own name is git's SHORT form, which names a revision rather than a
   *  branch the moment a tag shares it. */
  | { type: "checkoutRef"; sha: string; name: string; kind: WireRef["kind"]; fullName: string }
  /** "Merge <ref> into <current>" from a chip's own menu (issue #141) — the
   *  host asks first, then merges `fullName` as its branch menus do. */
  | { type: "mergeRef"; sha: string; name: string; kind: WireRef["kind"]; fullName: string }
  | { type: "mergeRefInto"; sha: string; name: string; kind: WireRef["kind"]; fullName: string };

/** One item in the commit actions popover (host-built, same as the graph's). */
export interface RailMenuItem {
  id: string;
  label: string;
  icon?: string;
  danger?: boolean;
  sep?: boolean;
}

interface RailMenu {
  sha: string;
  /** A menu for several commits (issue #32): handed back with the pick. */
  shas?: string[];
  x: number;
  y: number;
  /** What it opens from when that is more than the point (x, y): the
   *  focused row, for the menu key — so a flip up lands above the row. */
  at?: MenuAnchor;
  title: string;
  items: RailMenuItem[];
  /** Opened from the keyboard: its first item takes focus once it renders. */
  focusFirst?: boolean;
}

/** A folded, render-ready ref chip (remote twins folded into their local). */
interface ChipView {
  kind: WireRef["kind"];
  /** git's short name (data-ref), never shown. */
  name: string;
  /** The ref's full name — what the chip's menu resolves by. */
  fullName: string;
  /** What the chip says: the full name shorn ("release"). */
  label: string;
  /** The folded remote names ("origin", …) — shown as a cloud tail. */
  remotes: string[];
  /** Those twins' full names. */
  twins: string[];
  title: string;
}

export class CommitRail extends LitElement {
  static properties = {
    rows: { attribute: false },
    head: { attribute: false },
    totalColumns: { attribute: false },
    hasMore: { attribute: false },
    status: { attribute: false },
    errorMessage: { attribute: false },
    refFilter: { attribute: false },
    refPreset: { attribute: false },
    refList: { attribute: false },
    searchQuery: { state: true },
    searchScope: { state: true },
    scopeOpen: { state: true },
    branchesOpen: { state: true },
    branchQuery: { state: true },
    commitMenu: { state: true },
    chipMenu: { state: true },
    selectedSha: { state: true },
  };

  static styles = [
    hostTokens,
    codiconStyles,
    refTipStyles,
    css`
      :host {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-height: 0;
        font-family: var(--gs-font-ui);
        font-size: var(--vscode-font-size, 13px);
        color: var(--gs-fg);
        background: var(--gs-bg);
        /* The halo color that keeps crossing lanes from fusing into nodes —
           follows each row's actual background via a per-row override. */
        --gs-graph-node-hole: var(--gs-bg);
      }

      /* ── Header: one slim bar — search owns it ─────────────────────────── */
      .bar {
        display: flex;
        align-items: center;
        gap: 4px;
        padding: 4px 6px 4px 8px;
        flex: 0 0 auto;
      }
      /* The search box keeps room for its placeholder: a filter's label beside
         it squeezed it to 60px ("Search cor") in a 299px sidebar. The
         Branches trigger's label gives way first; its tint and title keep
         saying what the filter is. */
      .search {
        flex: 1 1 auto;
        min-width: min(140px, 55%);
        display: flex;
        align-items: center;
        gap: 4px;
        height: 24px;
        padding: 0 4px 0 6px;
        border-radius: var(--gs-radius-sm);
        border: 1px solid var(--gs-border-soft);
        background: var(--gs-surface);
        transition: border-color var(--gs-motion-fast) var(--gs-ease);
      }
      .search:focus-within {
        border-color: var(--gs-accent);
      }
      .search > .codicon-search {
        font-size: 12px;
        color: var(--gs-fg-muted);
        flex: 0 0 auto;
      }
      .search input {
        flex: 1 1 auto;
        min-width: 32px;
        border: 0;
        outline: 0;
        background: transparent;
        color: var(--gs-fg);
        font-family: inherit;
        font-size: 12px;
        padding: 0;
      }
      .search input::placeholder {
        color: var(--gs-fg-subtle);
      }
      .count {
        flex: 0 0 auto;
        font-size: 10px;
        font-variant-numeric: tabular-nums;
        color: var(--gs-fg-muted);
        white-space: nowrap;
      }
      .count.none { color: var(--gs-status-deleted); }

      .ibtn {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: var(--gs-radius-sm);
        background: transparent;
        color: var(--gs-fg-muted);
        cursor: pointer;
      }
      .ibtn:hover { background: var(--gs-hover); color: var(--gs-fg); }
      .ibtn:focus-visible { outline: 1px solid var(--gs-accent); outline-offset: -1px; }
      .ibtn .codicon { font-size: 13px; }
      .search .ibtn { width: 18px; height: 18px; }
      .search .ibtn .codicon { font-size: 11px; }
      /* A dot on the filter icon when the scope is narrowed from "All". */
      .ibtn.scoped::after {
        content: "";
        position: absolute;
        width: 4px;
        height: 4px;
        border-radius: 50%;
        background: var(--gs-accent-text);
        transform: translate(5px, -5px);
      }
      .ibtn.scoped { position: relative; }
      /* ── Branches trigger (issue #30): the filter icon's twin, which grows a
         label naming the filter once one is set — "main, feature/x" or
         "3 branches" — so the narrowed log says what it is narrowed to. ── */
      .ibtn.branches { width: auto; min-width: 20px; padding: 0 4px; gap: 3px; flex: 0 1 auto; }
      /* The accent wash with the foreground's ink on it, as the graph's twin
         does: link-blue on that wash measured 4.00:1 in a light theme. */
      .ibtn.branches.scoped {
        padding: 0 6px 0 5px;
        background: color-mix(in srgb, var(--gs-accent) 22%, transparent);
        color: var(--gs-fg);
      }
      .ibtn.branches.scoped::after { content: none; }
      .ibtn.branches .lbl {
        font-size: 10.5px;
        font-weight: 550;
        min-width: 0;
        max-width: 96px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      /* The narrowest sidebars keep search usable: match nav hides, Enter /
         Shift+Enter still steps through matches. The filter's name goes too;
         the tint still says a filter is on. */
      @media (max-width: 235px) {
        .search .nav { display: none; }
        .ibtn.branches .lbl { display: none; }
      }

      /* ── Scroller + virtualized rows ───────────────────────────────────── */
      .scroller {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        outline: none;
        scrollbar-width: thin;
      }
      .scroller::-webkit-scrollbar { width: 8px; }
      .scroller::-webkit-scrollbar-thumb {
        background: var(--vscode-scrollbarSlider-background);
        border-radius: 4px;
      }
      .scroller::-webkit-scrollbar-thumb:hover {
        background: var(--vscode-scrollbarSlider-hoverBackground);
      }
      .sizer { position: relative; width: 100%; }

      .row {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        height: ${ROW_HEIGHT}px;
        display: flex;
        align-items: stretch;
        cursor: pointer;
        user-select: none;
        -webkit-user-select: none;
        --gs-graph-node-hole: var(--gs-bg);
        /* No content-visibility: auto here. renderRows() builds every row
           anew, and Chrome skips a fresh auto row's CONTENTS in hit testing
           until a rendering update has found it on screen: until the next
           frame, a click on a ref chip or a Copy/Open button landed on the
           bare .row and selected it instead (the chip-click check failed
           that way on a loaded CI runner). The virtualizer already keeps
           the rows to the window and its overscan; there was nothing left
           for it to skip. */
      }
      .row:hover {
        background: var(--gs-hover);
        --gs-graph-node-hole: var(--vscode-list-hoverBackground, var(--gs-bg));
      }
      /* Lit, never barred, as in the graph. Selected rows share the
         selection fill. The FOCUSED row is the keyboard's cursor: the
         selected row when there is one, and the cursor among several (issue
         #32). It is lit, with more of the accent mixed into that fill. It
         used to carry a 2px ::before bar, which the owner's rule bans. A row
         the cursor sits on after a Cmd-click deselected it keeps a faint
         accent wash. --gs-row-fill is the row's fill, so the node's hole,
         the avatar's ring and the actions' scrim follow it. */
      .row.selected {
        --gs-row-fill: var(--vscode-list-activeSelectionBackground);
        background: var(--gs-row-fill);
        --gs-graph-node-hole: var(--gs-row-fill, var(--gs-bg));
      }
      .row.selected.focused {
        --gs-row-fill: color-mix(in srgb, var(--gs-accent) 28%,
          var(--vscode-list-activeSelectionBackground));
      }
      .row.focused:not(.selected):not(:hover) {
        background: color-mix(in srgb, var(--gs-accent) 10%, transparent);
        --gs-graph-node-hole: color-mix(in srgb, var(--gs-accent) 10%, var(--gs-bg));
      }
      /* A selected commit that is also a search match (you clicked a
         result) stays SELECTED: the selection's own fill, with a little of
         the match's yellow mixed in so it still reads as a match. The match
         wash used to be declared after .row.selected and replaced it, which
         left the selection foreground (white) on pale yellow, 1.29:1 in
         Light+. The wash and the current match's tint below apply only to
         rows that are not selected. */
      .row.selected.is-match {
        --gs-row-fill: color-mix(in srgb, var(--vscode-charts-yellow, #e2c08d) 14%,
          var(--vscode-list-activeSelectionBackground));
      }
      .row.selected.focused.is-match {
        --gs-row-fill: color-mix(in srgb, var(--vscode-charts-yellow, #e2c08d) 14%,
          color-mix(in srgb, var(--gs-accent) 28%, var(--vscode-list-activeSelectionBackground)));
      }
      .row.selected .subject,
      .row.selected .who,
      .row.selected .age {
        color: var(--vscode-list-activeSelectionForeground, var(--gs-fg));
      }
      /* Words on a lit row (the cursor's wash, the current match's tint)
         take full ink. The subtle age read 3.3:1 on them in Dark+ and 2.0:1
         in Light+, and the author 3.9:1. */
      .row.focused:not(.selected) .who,
      .row.focused:not(.selected) .age,
      .row.is-match:not(.selected) .who,
      .row.is-match:not(.selected) .age {
        color: var(--gs-fg);
      }
      /* High contrast paints no selection fill: VS Code's whole dashed ring
         for a selection and a solid one for the cursor, never a side. */
      :host-context(body.vscode-high-contrast) .row.selected,
      :host-context(body.vscode-high-contrast) .row.focused {
        outline: 1px dashed var(--vscode-contrastActiveBorder, var(--vscode-focusBorder));
        outline-offset: -1px;
      }
      :host-context(body.vscode-high-contrast) .row.selected.focused {
        outline-style: solid;
      }
      .rail {
        flex: 0 0 auto;
        pointer-events: none;
      }
      .rail svg { display: block; }

      /* ── Mini author avatar — sits ON the commit node (GitKraken-style).
         Positioned off the row (its transform makes it the containing block),
         at the node's lane x. Same load discipline as the editor graph: the
         initials disc is the always-visible base; the photo starts hidden and
         is revealed only once it truly loads, so a 404/offline fetch can never
         leave a blank circle. ─────────────────────────────────────────────── */
      .avatar {
        position: absolute;
        left: var(--gs-av-x, 14px);
        /* The gutter renderer half-pixel-aligns the node center (cy = 20.5);
           anchor the avatar on the same point so it sits ON the line. */
        top: calc(50% + 0.5px);
        width: ${AVATAR_SIZE}px;
        height: ${AVATAR_SIZE}px;
        transform: translate(-50%, -50%);
        border-radius: 50%;
        overflow: hidden;
        /* A lane-colored ring, then a hole-colored ring so crossing lanes
           never visually fuse into the avatar. */
        box-shadow:
          0 0 0 1.5px var(--gs-av-ring, var(--vscode-focusBorder)),
          0 0 0 3px var(--gs-graph-node-hole);
        pointer-events: none;
        z-index: 1;
      }
      .avatar img {
        /* position:relative so it paints ABOVE the absolutely-positioned
           fallback (positioned siblings beat static ones). Hidden until a
           confirmed load — see onImgLoad. */
        position: relative;
        width: 100%;
        height: 100%;
        display: block;
        object-fit: cover;
        background: transparent;
        opacity: 0;
      }
      .avatar img.is-loaded { opacity: 1; }
      .avatar .fallback {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 6.5px;
        font-weight: 600;
        letter-spacing: 0.02em;
        color: var(--vscode-foreground);
        font-family: var(--vscode-font-family);
        /* A whisper of the author's hue mixed into the surface — identity
           without a rainbow. */
        background: color-mix(in srgb, hsl(var(--gs-av-hue, 210) 45% 50%) 30%, var(--gs-bg));
      }
      /* WIP node: a pencil glyph in an amber-ringed disc. */
      .avatar.wip-node {
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--gs-graph-node-hole);
        color: var(--gs-amber);
        --gs-av-ring: var(--gs-amber);
      }
      .avatar.wip-node .codicon { font-size: 8px; }
      .row.selected .avatar {
        box-shadow:
          0 0 0 1.5px var(--gs-av-ring, var(--vscode-focusBorder)),
          0 0 0 3px var(--gs-graph-node-hole);
      }

      .body {
        flex: 1 1 auto;
        min-width: 0;
        display: flex;
        flex-direction: column;
        justify-content: center;
        gap: 1px;
        padding-right: 8px;
      }
      .l1 {
        display: flex;
        align-items: center;
        min-width: 0;
        line-height: 17px;
      }
      .subject {
        flex: 1 1 auto;
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        font-size: var(--vscode-font-size, 13px);
      }
      .row.is-merge .subject { color: var(--gs-fg-muted); }
      .row.is-wip .subject {
        font-style: italic;
        color: var(--gs-fg-muted);
      }
      .l2 {
        display: flex;
        align-items: center;
        gap: 5px;
        min-width: 0;
        line-height: 14px;
        font-size: 11px;
        color: var(--gs-fg-muted);
      }
      .who {
        /* Shrinks 4× faster than the chips: the author name is the first
           thing to give way in a narrow sidebar, the age never moves. */
        flex: 0 4 auto;
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .age {
        flex: 0 0 auto;
        margin-left: auto;
        color: var(--gs-fg-subtle);
        font-variant-numeric: tabular-nums;
      }

      /* ── Ref micro-chips on the meta line ──────────────────────────────── */
      .chips {
        flex: 0 1 auto;
        display: flex;
        align-items: center;
        gap: 3px;
        min-width: 0;
        overflow: hidden; /* a squeezed chip clips — it never paints over the author */
      }
      /* Flat and borderless, matching <commit-graph>. A border PLUS a surface
         fill PLUS a coloured label is three encodings of one fact, and at 15px
         in a dense list that reads as a row of little buttons. The fill alone
         carries the kind; only the current HEAD gets real weight, so the eye
         has one anchor per screen. 4px radius, not an 8px capsule — capsules
         at this size look like tags-on-a-tag. */
      .chip {
        flex: 0 1 auto;
        min-width: 0;
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        gap: 3px;
        height: 15px;
        padding: 0 5px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 550;
        line-height: 1;
        max-width: 104px;
        border: 0;
        /* Default = a local branch: quiet accent wash, accent label. */
        background: color-mix(in srgb, var(--gs-accent) 13%, var(--gs-bg));
        color: var(--gs-accent-text);
        white-space: nowrap;
      }
      .chip > .name {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .chip .codicon { font-size: 9px; flex: 0 0 auto; }
      .chip.current {
        background: var(--gs-brand);
        color: var(--gs-brand-fg);
        font-weight: 650;
      }
      /* A remote-only ref is context ("this also exists upstream"), not
         something you act on — so it gets no hue of its own. Previously it was
         styled identically to a local branch, which is why a row of refs read
         as undifferentiated boxes. */
      .chip.remote {
        background: color-mix(in srgb, var(--gs-fg) 8%, var(--gs-bg));
        color: var(--gs-fg-muted);
      }
      .chip.tag {
        background: color-mix(in srgb, var(--gs-amber) 13%, var(--gs-bg));
        color: var(--gs-amber);
      }
      /* "+N" is a footnote, not a peer of the ref names — no box. */
      .chip.more {
        flex: 0 0 auto;
        min-width: 0;
        padding: 0 3px;
        background: transparent;
        color: var(--gs-fg-subtle);
        font-variant-numeric: tabular-nums;
      }
      /* On a lit row the "+N" count takes the row's full ink: the subtle ink
         read 2.35 to 3.33:1 on the selection's fill, the cursor's wash and a
         match's. */
      .row.selected .chip.more { color: var(--vscode-list-activeSelectionForeground, var(--gs-fg)); }
      .row.focused:not(.selected) .chip.more,
      .row.is-match:not(.selected) .chip.more { color: var(--gs-fg); }
      .chip .cloud { font-size: 9px; opacity: 0.85; }

      /* ── Hover actions (VS Code tree idiom): fade in over a scrim ──────── */
      .acts {
        position: absolute;
        right: 3px;
        /* Full height + centred, NOT pinned to the top. At top:2px they landed
           on line 1 — the commit subject — so the two most-read characters of
           every hovered row sat under a pair of icons. Centred, they straddle
           the gap between the subject and the meta line instead. */
        top: 0;
        bottom: 0;
        display: none;
        align-items: center;
        gap: 2px;
        padding: 0 1px 0 28px;
        /* Fade the row content out behind them rather than overprinting it.
           Keyed to the HOVER background because .acts only ever shows on hover;
           the old scrim used the row's resting colour, so on a hovered row it
           was the wrong shade and the text stayed visible through it. */
        background: linear-gradient(
          to right,
          transparent,
          var(--vscode-list-hoverBackground, var(--gs-graph-node-hole)) 26px
        );
      }
      .row.selected .acts {
        background: linear-gradient(
          to right,
          transparent,
          var(--gs-graph-node-hole) 26px
        );
      }
      .row:hover .acts,
      .row:focus-within .acts { display: inline-flex; }
      /* Legible at rest, not just on their own hover: these were --gs-fg-muted
         on a scrim, which is two dimmings stacked. */
      .acts .ibtn {
        width: 22px;
        height: 22px;
        border-radius: 4px;
        color: var(--vscode-foreground);
        opacity: 0.8;
      }
      .acts .ibtn:hover {
        opacity: 1;
        background: var(--vscode-toolbar-hoverBackground);
      }
      .acts .ibtn:focus-visible {
        opacity: 1;
        outline: 1px solid var(--vscode-focusBorder);
        outline-offset: -1px;
      }
      .acts .ibtn .codicon { font-size: 13px; }

      /* ── Search: matches pop, the rest recede ──────────────────────────── */
      /* A match is washed in a soft yellow, as in the graph, and has no
         strip down its edge (the owner's rule covers matched rows as well as
         selected ones). The rows that do not match recede, and the current
         match is lit in the accent (.is-cursor). */
      /* …but never a selected row: the commit you picked stays readable. */
      .row.is-nomatch:not(.selected) { opacity: 0.35; }
      .row.is-match:not(.selected) {
        background: color-mix(in srgb, var(--vscode-charts-yellow, #e2c08d) 16%, transparent);
        --gs-graph-node-hole: color-mix(in srgb, var(--vscode-charts-yellow, #e2c08d) 16%, var(--gs-bg));
      }
      .row.is-cursor:not(.selected) {
        background: color-mix(in srgb, var(--gs-accent-text) 12%, transparent);
        --gs-graph-node-hole: color-mix(in srgb, var(--gs-accent-text) 12%, var(--gs-bg));
      }

      /* Reveal flash — a wash that decays after the scroll lands. */
      .row.flash { animation: gs-flash 1.2s var(--gs-ease); }
      @keyframes gs-flash {
        0% { background: color-mix(in srgb, var(--gs-accent-text) 22%, transparent); }
        100% { background: transparent; }
      }
      @media (prefers-reduced-motion: reduce) {
        .row.flash { animation: none; }
      }

      /* ── Tail marker under the last row ────────────────────────────────── */
      .tail {
        padding: 10px 8px 14px;
        text-align: center;
        font-size: 10px;
        letter-spacing: 0.4px;
        color: var(--gs-fg-subtle);
        user-select: none;
      }

      /* ── Placeholder states ────────────────────────────────────────────── */
      .state {
        flex: 1 1 auto;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 6px;
        padding: 20px 16px;
        text-align: center;
      }
      .state .codicon { font-size: 22px; color: var(--gs-fg-subtle); }
      .state .t { font-size: 12px; color: var(--gs-fg-muted); }
      .state .s { font-size: 11px; color: var(--gs-fg-subtle); max-width: 220px; }
      .state .spinner {
        width: 16px;
        height: 16px;
        border-radius: 50%;
        border: 2px solid color-mix(in srgb, var(--gs-fg-subtle) 30%, transparent);
        border-top-color: var(--gs-fg-subtle);
        animation: state-spin 0.8s linear infinite;
      }
      @keyframes state-spin {
        to { transform: rotate(360deg); }
      }
      @media (prefers-reduced-motion: reduce) {
        .state .spinner { animation: none; }
      }
      .state button {
        margin-top: 6px;
        padding: 3px 12px;
        font-family: inherit;
        font-size: 11px;
        color: var(--gs-fg);
        background: var(--gs-surface);
        border: 1px solid var(--gs-border);
        border-radius: var(--gs-radius-sm);
        cursor: pointer;
      }
      .state button:hover { background: var(--gs-hover); }

      /* Skeleton shimmer while the first page loads. */
      .skel { flex: 1 1 auto; overflow: hidden; padding-top: 2px; }
      .skel .srow {
        display: flex;
        align-items: center;
        height: ${ROW_HEIGHT}px;
        padding: 0 10px 0 0;
      }
      .skel .srail {
        flex: 0 0 18px;
        display: flex;
        align-items: center;
        justify-content: center;
        align-self: stretch;
        position: relative;
      }
      .skel .srail::before {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        width: 1.75px;
        background: var(--gs-border-soft);
      }
      .skel .srail::after {
        content: "";
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--gs-border);
        position: relative;
      }
      .skel .stext { flex: 1 1 auto; min-width: 0; }
      .skel .b {
        height: 8px;
        border-radius: 4px;
        background: linear-gradient(
          100deg,
          var(--gs-border-soft) 40%,
          var(--gs-border) 50%,
          var(--gs-border-soft) 60%
        );
        background-size: 200% 100%;
        animation: gs-shimmer 1.6s linear infinite;
      }
      .skel .b + .b { margin-top: 7px; }
      .skel .b.w2 { width: 45%; height: 6px; }
      .skel .srow:nth-child(2n) .b.w1 { width: 72%; }
      .skel .srow:nth-child(2n + 1) .b.w1 { width: 88%; }
      .skel .srow:nth-child(3n) .b.w1 { width: 60%; }
      @keyframes gs-shimmer {
        from { background-position: 200% 0; }
        to { background-position: -200% 0; }
      }
      @media (prefers-reduced-motion: reduce) {
        .skel .b { animation: none; }
      }

      /* ── Popovers: search scope + commit actions share the shell ───────── */
      /* max-width (POP_MAX_W) is border-box, so the rendered shell IS that
         wide: a "Checkout origin/<long name>" item is a ref name, and
         unbounded it made the menu 248px in a 240px sidebar, 44px past the
         edge. The commit and chip menus are then fitted inside the view by
         measure (fitPopMenu). */
      .pop {
        position: fixed;
        z-index: 40;
        box-sizing: border-box;
        min-width: 150px;
        max-width: min(${POP_MAX_W}px, calc(100vw - 8px));
        max-height: calc(100vh - 16px);
        overflow-y: auto;
        padding: 4px;
        border-radius: var(--gs-radius);
        border: 1px solid var(--gs-border);
        background: var(--vscode-menu-background, var(--gs-bg));
        color: var(--vscode-menu-foreground, var(--gs-fg));
        box-shadow: var(--gs-shadow-2);
      }
      /* The popovers' muted text (.hd, .cur, .hint): --gs-menu-muted, AA on
         the menu's own ground in Light+ and Dark+ (popoverContrast.test.ts).
         It was --gs-fg-subtle — 50% toward transparent — at 2.17:1 in Light+. */
      .pop .hd {
        padding: 3px 8px 5px;
        font-size: 10px;
        letter-spacing: 0.4px;
        text-transform: uppercase;
        color: var(--gs-menu-muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .pop .mi {
        display: flex;
        align-items: center;
        gap: 7px;
        width: 100%;
        padding: 4px 8px;
        border: 0;
        border-radius: var(--gs-radius-sm);
        background: transparent;
        color: inherit;
        font-family: inherit;
        font-size: 12px;
        text-align: left;
        cursor: pointer;
        white-space: nowrap;
      }
      .pop .mi:hover,
      .pop .mi:focus-visible {
        background: var(--vscode-menu-selectionBackground, var(--gs-hover));
        color: var(--vscode-menu-selectionForeground, var(--gs-fg));
        outline: none;
      }
      .pop .mi .codicon { font-size: 13px; width: 15px; }
      .pop .mi.danger { color: var(--vscode-errorForeground, #f66); }
      .pop .mi .check { margin-left: auto; font-size: 12px; }
      .pop .sep {
        height: 1px;
        margin: 4px 6px;
        background: var(--gs-border-soft);
      }
      /* ── The Branches picker (issue #30) in the same shell: presets, a
         filter box, and the refs grouped Local / Remote / Tags. ─────────── */
      /* Never wider than the sidebar it sits in; branchesPopTpl mirrors this.
         border-box, so the width IS the shell: .pop's padding and border on
         top of a content width overhung a ≤240px sidebar by 6px. */
      .pop.branches { box-sizing: border-box; width: min(232px, calc(100vw - 8px)); max-width: none; }
      /* A column whose list is the one part that gives up height, so the
         presets, the box and the hint stay in view in a short sidebar view
         (branchesPopTpl sets the max-height from where it opens). Below a
         usable list the whole shell scrolls rather than clipping. */
      .pop.branches { display: flex; flex-direction: column; overflow-y: auto; }
      .pop.branches > * { flex: 0 0 auto; }
      .pop .presets {
        display: flex;
        flex-wrap: wrap;
        gap: 3px;
        padding: 1px 4px 6px;
      }
      .pop .preset {
        height: 20px;
        padding: 0 8px;
        border: 1px solid var(--gs-border-soft);
        border-radius: 999px;
        background: transparent;
        color: inherit;
        font-family: inherit;
        font-size: 10.5px;
        white-space: nowrap;
        cursor: pointer;
      }
      .pop .preset:hover { background: var(--gs-hover); }
      .pop .preset:focus-visible { outline: 1px solid var(--gs-accent); outline-offset: 1px; }
      /* Lit, never outlined, as the graph's presets are: the selected tint
         and its soft glow, with the idle presets' neutral edge. The menu's
         own ink goes on it, because link-blue on it read 3.34:1 in a light
         theme. */
      .pop .preset.active {
        background: var(--gs-sel-fill);
        box-shadow: var(--gs-sel-glow-soft);
      }
      .pop .preset[disabled] { opacity: 0.5; cursor: default; }
      .pop .preset[disabled]:hover { background: transparent; }
      .pop .flt {
        display: flex;
        align-items: center;
        gap: 4px;
        height: 24px;
        margin: 0 4px 4px;
        padding: 0 6px;
        border-radius: var(--gs-radius-sm);
        border: 1px solid var(--gs-border-soft);
        background: var(--gs-surface);
      }
      .pop .flt:focus-within { border-color: var(--gs-accent); }
      .pop .flt .codicon { font-size: 11px; color: var(--gs-fg-muted); flex: 0 0 auto; }
      .pop .flt input {
        flex: 1 1 auto;
        min-width: 0;
        border: 0;
        outline: 0;
        background: transparent;
        color: var(--gs-fg);
        font-family: inherit;
        font-size: 12px;
        padding: 0;
      }
      .pop .flt input::placeholder { color: var(--gs-fg-subtle); }
      .pop .list { max-height: 280px; overflow-y: auto; overflow-x: hidden; scrollbar-width: thin; }
      /* Not a fixed cap here: 280px was taller than the whole shell in a
         240px view, so the list scrolled inside a shell that scrolled too.
         Its floor is a group heading and most of a row. It was 52px: a UI
         font with a taller line than the tests' default (Windows' Segoe UI
         and Linux's Noto Sans stand 1.33 and 1.36 of their size, against
         1.15) grows the heading and the footnote by 9–13px, which left Segoe
         nothing to spare in the default 240px view and scrolled the whole
         shell under Noto, the footnote off its bottom (filterFollowUp.test.ts). */
      .pop.branches > .list { flex: 1 1 auto; min-height: 40px; max-height: none; }
      .pop .list .hd { padding-top: 5px; }
      .pop .mi .nm { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      .pop .mi .cur {
        margin-left: auto;
        flex: 0 0 auto;
        font-size: 9.5px;
        letter-spacing: 0.4px;
        text-transform: uppercase;
        color: var(--gs-menu-muted);
      }
      /* On the selection wash the item takes the selection's ink; "current"
         follows it rather than sitting grey on blue. */
      .pop .mi:hover .cur,
      .pop .mi:focus-visible .cur { color: inherit; opacity: 0.85; }
      .pop .mi .cur + .check { margin-left: 4px; }
      .pop .hint {
        padding: 3px 8px 4px;
        font-size: 10.5px;
        color: var(--gs-menu-muted);
        white-space: normal;
      }
    `,
  ];

  declare rows: WireRow[];
  declare head: string;
  declare totalColumns: number;
  declare hasMore: boolean;
  /** "no-repo": no repository is open (GraphInitMessage.noRepo) — not an empty history.
   *  "discovering": none YET — the host is still looking (GraphInitMessage.discovering). */
  declare status: "loading" | "ready" | "empty" | "error" | "no-repo" | "discovering";
  declare errorMessage: string;
  /** The branch filter the rows were built under (issue #30); null = all. */
  declare refFilter: GraphRefFilter;
  /** The preset that filter IS, when the host says so (a graphInit's
   *  refPreset): lit in the picker, named by the trigger. */
  declare refPreset: RefPreset | undefined;
  /** Every ref the Branches picker offers — filtered-out ones included. */
  declare refList: GraphRefEntry[];
  private declare searchQuery: string;
  private declare searchScope: SearchScope;
  private declare scopeOpen: boolean;
  /** The Branches picker (issue #30): open, and its list's filter text. */
  private declare branchesOpen: boolean;
  private declare branchQuery: string;
  private declare commitMenu: RailMenu | null;
  /**
   * A ref chip's own menu (right-click or ⌥-click on a chip): the filter
   * shortcuts — show only this branch, add it, remove it — and the checkout
   * the row's commit menu used to offer for that click. `refs` is the chip's
   * ref plus the remote twins folded into it, so the chip moves as one thing;
   * `sha` is the row it sits on, for the checkout.
   */
  private declare chipMenu: {
    /** git's short name, for the host's checkout request only. */
    name: string;
    /** The chip's full name: what it resolves by and is titled by. */
    fullName: string;
    kind: WireRef["kind"];
    sha: string;
    refs: string[];
    x: number;
    y: number;
  } | null;
  /** The FOCUSED row ("" for none): the keyboard's cursor — with one row
   *  selected, that row. */
  private declare selectedSha: string;
  /** Which rows are selected, and the Shift-range anchor (issue #32 — see
   *  multiSelect.ts). Its `focus` is `selectedSha`. */
  private sel: Selection = NO_SELECTION;
  /** Stops closing the popovers when focus leaves the page (closeOnFocusLeave). */
  private stopFocusLeave?: () => void;

  /** Row intents, forwarded to the host by the entry point. */
  onAction: (action: RailAction) => void = () => {};

  /** URLs that have completed a load once — rendered visible immediately on
   * recycled rows so scrolling never flickers the initials disc. */
  private loadedAvatars = new Set<string>();
  private _authorAvatars: Record<string, string> = {};
  /** Host-resolved author photos (lowercased email → URL); repaints in place. */
  set authorAvatars(map: Record<string, string> | undefined) {
    this._authorAvatars = map ?? {};
    this.renderRows();
  }
  get authorAvatars(): Record<string, string> {
    return this._authorAvatars;
  }
  private avatarFor(email: string): string | undefined {
    return email ? this._authorAvatars[email.toLowerCase()] : undefined;
  }

  // Avatar <img> load/error don't bubble — delegated capture-phase handlers on
  // the scroller. Load reveals the photo over the initials base and remembers
  // the URL; error keeps it hidden so the disc stays.
  private onImgLoad = (e: Event): void => {
    const t = e.target;
    if (t instanceof HTMLImageElement && t.classList.contains("av-img")) {
      t.classList.add("is-loaded");
      const src = t.getAttribute("src");
      if (src) this.loadedAvatars.add(src);
    }
  };
  private onImgLoadOptions = {
    handleEvent: (e: Event) => this.onImgLoad(e),
    capture: true,
  };
  private onImgError = (e: Event): void => {
    const t = e.target;
    if (t instanceof HTMLImageElement && t.classList.contains("av-img")) {
      t.classList.remove("is-loaded");
    }
  };
  private onImgErrorOptions = {
    handleEvent: (e: Event) => this.onImgError(e),
    capture: true,
  };

  private virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement> | undefined;
  private cleanupVirtualizer: (() => void) | undefined;
  private boundScroller: HTMLDivElement | undefined;
  /** Where the list was scrolled, kept while attached — a detached scroller
   *  loses its offset (the same rule, and the same reason, as the graph's
   *  keptScrollTop in commit-graph.ts). */
  private keptScrollTop = 0;
  private restoreScrollPending = false;
  /** The "+N" ref pill's hover card (see refTip.ts). */
  private readonly refTip = new RefTip(() =>
    this.renderRoot.querySelector(".reftip"),
  );
  private palette: readonly string[] = paletteForTheme();
  private disposeTheme: (() => void) | undefined;
  /** Unsubscribes from the author-picture switch (see avatar.ts). */
  private disposeGravatar: (() => void) | undefined;
  private shaToIndex = new Map<string, number>();
  private loadMoreArmed = true;
  /** scrollKey of the filter the current rows were built under (see updated). */
  private rowsKey: string | undefined;
  /** Sha to reveal once it can land: the virtualizer is not live yet (a host
   * reveal can beat the first paint), or the row is further back than the
   * loaded pages and a page is on its way toward it. */
  private pendingReveal: string | undefined;
  /** Pages requested on behalf of `pendingReveal` (see REVEAL_PAGE_LIMIT). */
  private revealPages = 0;
  /** Sha currently playing the reveal flash. */
  private flashSha = "";
  private flashTimer: ReturnType<typeof setTimeout> | undefined;
  private searchMatches: number[] = [];
  private matchSet = new Set<number>();
  private matchIdx = 0;

  constructor() {
    super();
    this.rows = [];
    this.head = "";
    this.totalColumns = 1;
    this.hasMore = false;
    this.status = "loading";
    this.errorMessage = "";
    this.refFilter = null;
    this.refPreset = undefined;
    this.refList = [];
    this.searchQuery = "";
    this.searchScope = "all";
    this.scopeOpen = false;
    this.branchesOpen = false;
    this.branchQuery = "";
    this.commitMenu = null;
    this.chipMenu = null;
    this.selectedSha = "";
    try {
      const s = localStorage.getItem(LS_SEARCH_SCOPE);
      if (s && SEARCH_SCOPES.some((x) => x.id === s)) {
        this.searchScope = s as SearchScope;
      }
    } catch {
      /* non-fatal */
    }
  }

  connectedCallback(): void {
    super.connectedCallback();
    // Re-attaching asks for a repaint. `disconnectedCallback` tears the
    // virtualizer down, and only `updated()` builds one — which Lit runs on a
    // reactive change, not on a reconnect. The desktop keeps this element alive
    // across view switches and re-parents it (renderer.ts's viewCache), so
    // without this the list came back with no virtualizer at all: the rows of
    // the window you last looked at, still at their old offsets, and nothing
    // ever repainting them. Scrolled down first, that is a blank list.
    this.requestUpdate();
    // A RE-attach (see keptScrollTop): the first connect has nothing to keep.
    this.restoreScrollPending = this.keptScrollTop > 0;
    this.disposeTheme = observeGraphTheme((palette) => {
      this.palette = palette;
      this.renderRows();
    });
    // Author pictures turned off (or back on): rebuild the drawn rows, so no
    // <img> is left behind to load.
    this.disposeGravatar = onGravatarChange(() => this.renderRows());
    // A click in the editor, the Explorer or the terminal never reaches this
    // view; focus leaving it is the one sign (issue #103). The popovers close
    // then, as a click anywhere else in the view closes them.
    this.stopFocusLeave = closeOnFocusLeave(() => this.closePopovers());
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopFocusLeave?.();
    this.stopFocusLeave = undefined;
    this.disposeTheme?.();
    this.disposeTheme = undefined;
    this.disposeGravatar?.();
    this.disposeGravatar = undefined;
    this.teardownVirtualizer();
    document.removeEventListener("pointerdown", this.onDocPointerDown, true);
    document.removeEventListener("keydown", this.onDocKeyDown, true);
    if (this.flashTimer) clearTimeout(this.flashTimer);
  }

  willUpdate(changed: Map<PropertyKey, unknown>): void {
    // An empty filter is All (issue #30): the protocol says a host never sends
    // one, but a host that did tinted the trigger "scoped" under an accessible
    // name reading "All branches". Folded here, so every reader sees the same.
    // …unless it is a preset's: "Current branch" on a detached HEAD ticks no
    // branch and walks HEAD alone, which is not every branch.
    if (changed.has("refFilter") && this.refFilter?.length === 0 && !this.refPreset) this.refFilter = null;
  }

  updated(changed: Map<PropertyKey, unknown>): void {
    if (changed.has("rows")) {
      // Rows built under a DIFFERENT filter are a different history, not a
      // refresh of this one: start at its top. The graph does the same (its
      // twin in commit-graph.ts); a refresh under the same filter keeps its
      // place.
      const key = scrollKey(this.refFilter, this.refPreset);
      if (this.rowsKey !== undefined && key !== this.rowsKey) this.scrollToTop();
      this.rowsKey = key;
      this.rebuildIndex();
      this.loadMoreArmed = true;
      if (this.searchQuery.trim()) this.computeMatches(false);
    }
    this.syncPopoverListener();
    // A menu at the pointer, inside the view — before focus lands in it.
    this.fitPopMenu();
    // The Branches picker opens with its filter box focused — typing is how
    // you find one ref among hundreds, and the box is where typing goes.
    if (changed.has("branchesOpen") && this.branchesOpen) {
      this.renderRoot.querySelector<HTMLInputElement>(".pop .flt input")?.focus();
    }
    // The commit menu the menu key opened takes the keyboard, or ↓ moves the
    // selection under a menu that is still open for the old one (issue #32).
    if (changed.has("commitMenu") && this.commitMenu?.focusFirst) {
      this.renderRoot.querySelector<HTMLElement>(".pop.commitmenu .mi:not([disabled])")?.focus();
    }

    const scroller = this.renderRoot.querySelector<HTMLDivElement>(".scroller");
    if (scroller) {
      if (!this.virtualizer || this.boundScroller !== scroller) {
        this.setupVirtualizer(scroller);
      } else {
        this.virtualizer.setOptions(this.virtualizerOptions());
      }
      // A queued reveal used to REPLACE this paint: it re-ran reveal(), which
      // re-queued a sha that was not loaded without painting — so while it
      // pended, every reactive update (a page landing, a search keystroke)
      // skipped renderRows(): the sizer never grew for the new rows and the
      // near-bottom loadMore trigger never fired. Paint first; landing the
      // reveal, when it can land, is its own paint on top.
      this.renderRows();
      this.restoreKeptScroll(scroller);
      if (this.pendingReveal) this.retryReveal();
    } else {
      this.teardownVirtualizer();
    }
  }

  /** After a re-attach, back to where the list was (see commit-graph.ts). */
  private restoreKeptScroll(scroller: HTMLDivElement): void {
    if (!this.restoreScrollPending || !this.rows.length) return;
    this.restoreScrollPending = false;
    const want = Math.min(this.keptScrollTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
    if (want <= 0 || scroller.scrollTop === want) return;
    scroller.scrollTop = want;
    scroller.dispatchEvent(new Event("scroll"));
  }

  // ── Virtualizer ─────────────────────────────────────────────────────────

  private virtualizerOptions() {
    return {
      count: this.rows.length,
      getScrollElement: () => this.boundScroller ?? null,
      estimateSize: () => ROW_HEIGHT,
      overscan: OVERSCAN,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange: () => this.renderRows(),
    };
  }

  private setupVirtualizer(scroller: HTMLDivElement): void {
    this.teardownVirtualizer();
    this.boundScroller = scroller;
    const v = new Virtualizer<HTMLDivElement, HTMLDivElement>(
      this.virtualizerOptions(),
    );
    this.virtualizer = v;
    const unmount = v._didMount();
    // Only while attached: a detached scroller fires nothing, so the last
    // offset read is the one it had when it was taken out.
    const keep = (): void => {
      if (this.isConnected) this.keptScrollTop = scroller.scrollTop;
    };
    scroller.addEventListener("scroll", keep, { passive: true });
    this.cleanupVirtualizer = () => {
      scroller.removeEventListener("scroll", keep);
      unmount();
    };
    v._willUpdate();
  }

  private teardownVirtualizer(): void {
    this.cleanupVirtualizer?.();
    this.cleanupVirtualizer = undefined;
    this.virtualizer = undefined;
    this.boundScroller = undefined;
  }

  private rebuildIndex(): void {
    this.shaToIndex.clear();
    for (let i = 0; i < this.rows.length; i++) {
      this.shaToIndex.set(this.rows[i].sha, i);
    }
    // Rows that are gone leave the selection (issue #32): a menu for "3
    // commits" must not include one a rewrite replaced.
    const next = reconcile(this.sel, this.order());
    if (next !== this.sel) {
      this.sel = next;
      this.selectedSha = next.focus ?? "";
    }
  }

  /** Every loaded row's sha, in list order. */
  private order(): string[] {
    return this.rows.map((r) => r.sha);
  }

  /** The selected commits, newest first as the list shows them (issue #32). */
  get selectedShas(): string[] {
    return inOrder(this.sel, this.order());
  }

  /** Apply a selection gesture's result and repaint. The rail has no details
   *  pane, so nothing goes to the host until a menu is asked for. */
  private setSelection(next: Selection, scroll = false): void {
    this.sel = next;
    this.selectedSha = next.focus ?? "";
    if (scroll && next.focus) {
      // scrollToRow, not a bare scrollToIndex: the paint below must draw the
      // window the list lands on (End, PageDown, Shift+End far down the list).
      const i = this.shaToIndex.get(next.focus);
      if (i !== undefined) this.scrollToRow(i, "auto");
    }
    this.renderRows();
  }

  /** PER-ROW rail width: exactly the lanes THIS row uses (its node + every
   * segment crossing it), capped at the strip max. The text hugs the graph
   * like `git log --graph` — a linear stretch pays ~31px even when history
   * fans out elsewhere, instead of reserving a worst-case block of space. */
  private rowRailWidth(row: WireRow): number {
    let maxCol = row.column;
    for (const seg of row.segments) {
      if (seg.fromColumn > maxCol) maxCol = seg.fromColumn;
      if (seg.toColumn > maxCol) maxCol = seg.toColumn;
    }
    const lanes = Math.min(maxCol, MAX_RAIL_LANES - 1) + 1;
    return lanes * PITCH + RAIL_INSET + RAIL_GAP;
  }

  private renderRows(): void {
    const v = this.virtualizer;
    const sizer = this.renderRoot.querySelector<HTMLElement>(".sizer");
    if (!v || !sizer) return;
    // The row DOM is replaced wholesale, so the pill the card is anchored to
    // stops existing — a card left open would hang over a commit that moved.
    this.refTip.hide();
    v._willUpdate();
    const items = v.getVirtualItems();
    sizer.style.height = `${v.getTotalSize()}px`;

    let lastIndex = -1;
    let out = "";
    for (const item of items) {
      lastIndex = Math.max(lastIndex, item.index);
      out += this.rowHtml(item);
    }
    sizer.innerHTML = out;

    if (
      this.hasMore &&
      this.loadMoreArmed &&
      lastIndex >= this.rows.length - LOAD_MORE_THRESHOLD
    ) {
      this.loadMoreArmed = false;
      this.onAction({ type: "loadMore" });
      // Not reactive on its own — nudge Lit so the tail shows the loading hint.
      this.requestUpdate();
    }
  }

  // ── Row markup ──────────────────────────────────────────────────────────

  private rowHtml(item: VirtualItem): string {
    const row = this.rows[item.index];
    if (!row) return "";
    const railW = this.rowRailWidth(row);
    const isWip = ZERO_SHA_RE.test(row.sha);
    const selected = this.sel.selected.has(row.sha);
    const focused = row.sha === this.selectedSha;
    const searching = this.searchQuery.trim().length > 0;
    const isMatch = searching && this.matchSet.has(item.index);
    const isCursor =
      searching &&
      this.searchMatches.length > 0 &&
      this.searchMatches[this.matchIdx] === item.index;
    const cls =
      "row" +
      (selected ? " selected" : "") +
      (focused ? " focused" : "") +
      (isWip ? " is-wip" : "") +
      (row.isMerge ? " is-merge" : "") +
      (searching ? (isMatch ? " is-match" : " is-nomatch") : "") +
      (isCursor ? " is-cursor" : "") +
      (row.sha === this.flashSha ? " flash" : "");

    // The REAL geometry from the shared gutter renderer — lanes beyond the
    // strip width clip at its edge instead of being remapped. curveSpan keeps
    // the bends taut inside the tall two-line rows (a full-height S at 40px
    // reads as a droopy wobble); the heavier stroke carries at 16px pitch.
    const rail = renderRowGutterSVG(
      row,
      {
        colWidth: PITCH,
        rowHeight: ROW_HEIGHT,
        nodeRadius: NODE_RADIUS,
        nodeInset: RAIL_INSET,
        palette: this.palette,
        curveSpan: 26,
        strokeWidth: 2,
      },
      railW,
    );
    // The mini avatar rides the node — anchored on the EXACT lane-line center
    // (gutter.ts half-pixel-aligns lane x; match it or the icon sits off the
    // line). Skipped only when the node is beyond the strip cap.
    const cx =
      Math.round(row.column * PITCH + PITCH / 2 + RAIL_INSET) + 0.5;
    const ring = this.palette[row.color % this.palette.length] ?? "#888";
    let avatar = "";
    if (cx + AVATAR_SIZE / 2 <= railW) {
      if (isWip) {
        avatar =
          `<span class="avatar wip-node" style="--gs-av-x:${cx}px" aria-hidden="true">` +
          `<span class="codicon codicon-edit"></span></span>`;
      } else {
        const url = this.avatarFor(row.authorEmail) || gravatarUrl(row.authorEmail, 28);
        avatar = avatarHtml(
          row.author,
          row.authorEmail,
          cx,
          ring,
          url,
          this.loadedAvatars.has(url),
        );
      }
    }
    const subject = esc(isWip ? row.subject || l10n.t("Uncommitted changes") : row.subject);
    const chips = row.refs.length ? this.chipsHtml(row.refs) : "";
    const who = isWip ? "" : esc(shortAuthor(row.author));
    const age = isWip ? "now" : esc(relTime(row.authorDate));

    const tipRefs = row.refs.length
      ? `\n${row.refs.map((r) => chipLabel(r)).join(", ")}`
      : "";
    const tip = isWip
      ? l10n.t("Uncommitted changes — open in the Commit Graph for details")
      : `${row.shortSha} · ${row.subject}\n${row.author} · ${absTime(row.authorDate)}${tipRefs}`;

    const acts = isWip
      ? `<span class="acts">` +
        `<button class="ibtn" data-act="open" tabindex="-1" title="${l10n.t("Open in Commit Graph")}"><span class="codicon codicon-link-external"></span></button>` +
        `</span>`
      : `<span class="acts">` +
        `<button class="ibtn" data-act="copy" tabindex="-1" title="${l10n.t("Copy SHA {0}", esc(row.shortSha))}"><span class="codicon codicon-copy"></span></button>` +
        `<button class="ibtn" data-act="open" tabindex="-1" title="${l10n.t("Open in Commit Graph")}"><span class="codicon codicon-link-external"></span></button>` +
        `</span>`;

    return (
      `<div class="${cls}" role="option" id="gs-rail-${row.sha}" data-sha="${row.sha}" data-idx="${item.index}" ` +
      `aria-selected="${selected ? "true" : "false"}" title="${esc(tip)}" ` +
      `style="transform:translateY(${item.start}px)">` +
      `<div class="rail" style="width:${railW}px">${rail}${avatar}</div>` +
      `<div class="body">` +
      `<div class="l1"><span class="subject" title="" data-text="${esc(row.subject)}"` +
      `>${subject}</span></div>` +
      `<div class="l2">${chips}<span class="who">${who}</span><span class="age">${age}</span></div>` +
      `</div>` +
      acts +
      `</div>`
    );
  }

  /** Meta-line ref chips: remote twins fold into locals, capped at 2 + "+N".
   *
   *  Folded and labelled by the graph's own rule (foldRefs): by FULL name, so
   *  a branch beside a tag of its name reads "release", not git's
   *  "heads/release", and still takes its origin twin in. This used to be a
   *  second copy of the fold, over the SHORT names, and it drifted the way
   *  copies do. Locals first, then remotes and tags — the rail's order. */
  private chipsHtml(refs: WireRef[]): string {
    const folded = foldRefs(refs);
    const chips: ChipView[] = [
      ...folded.filter((e) => e.ref.kind === "head" || e.ref.kind === "currentHead"),
      ...folded.filter((e) => e.ref.kind === "remoteHead" || e.ref.kind === "tag"),
    ].map((e) => ({
      kind: e.ref.kind,
      name: e.ref.name,
      fullName: e.ref.fullName ?? "",
      label: e.label,
      remotes: e.remotes,
      twins: e.twins,
      title:
        e.ref.kind === "tag"
          ? l10n.t("tag: {0}", e.label)
          : [e.label, ...e.twins.map((t) => refDisplayName(t))].join(", "),
    }));

    const visible = chips.slice(0, MAX_CHIPS);
    const rest = chips.slice(MAX_CHIPS);
    let out = `<span class="chips">`;
    for (const chip of visible) {
      const cls =
        "chip" +
        (chip.kind === "currentHead" ? " current" : "") +
        (chip.kind === "remoteHead" ? " remote" : "") +
        (chip.kind === "tag" ? " tag" : "");
      const icon =
        chip.kind === "tag"
          ? "tag"
          : chip.kind === "remoteHead"
            ? "cloud"
            : "git-branch";
      const cloud =
        chip.remotes.length > 0
          ? `<span class="codicon codicon-cloud cloud" aria-hidden="true"></span>`
          : "";
      // Same hover card the "+N" pill uses, so a chip the rail had to
      // ellipsize can still be read. `title=""` for the reason spelled out
      // below: the ROW's tooltip covers every descendant, and an empty title is
      // the only way to opt one out — without it the row's slow native tooltip
      // is what you get, which is exactly what it looked like before.
      const tip = esc(
        tipData([{ name: chip.name, label: chip.label, fullName: chip.fullName, kind: chip.kind, remotes: chip.remotes, twins: chip.twins }]),
      );
      // `data-full` / `data-twins` are what the chip's filter menu (issue #30)
      // resolves by: the ref behind the chip and the folded twins that move
      // with it as the one thing it looks like, all by FULL name. `data-ref`
      // is git's short name, as the graph's chips carry it.
      out +=
        `<span class="${cls}" title="" data-more="${tip}"` +
        ` data-ref="${esc(chip.name)}" data-full="${esc(chip.fullName)}" data-kind="${chip.kind}"` +
        (chip.remotes.length
          ? ` data-remotes="${esc(chip.remotes.join(","))}" data-twins="${esc(chip.twins.join(","))}"`
          : "") +
        ` aria-label="${esc(chip.title)}">` +
        `<span class="codicon codicon-${icon}" aria-hidden="true"></span>` +
        `<span class="name">${esc(chip.label)}</span>${cloud}</span>`;
    }
    if (rest.length) {
      // `title=""` is load-bearing, not a leftover. The ROW carries a title
      // (sha, subject, author, date) and an ancestor's tooltip applies to every
      // descendant, so the pill's own tooltip never won here — hovering it just
      // produced the row's, a second later. An empty title is the only way to
      // opt a descendant out. The card in refTip.ts renders from `data-more`.
      const hidden = rest.map((c) => ({
        name: c.name,
        label: c.label,
        fullName: c.fullName,
        kind: c.kind,
        remotes: c.remotes,
        twins: c.twins,
      }));
      out +=
        `<span class="chip more" title="" data-more="${esc(tipData(hidden))}"` +
        ` aria-label="${esc(tipAriaLabel(hidden))}">+${rest.length}</span>`;
    }
    return out + `</span>`;
  }

  // ── Pointer interaction (delegated on the scroller) ─────────────────────

  private rowFromEvent(e: Event): { sha: string; idx: number } | null {
    const el = (e.composedPath()[0] as HTMLElement | null)?.closest?.(
      ".row",
    ) as HTMLElement | null;
    if (!el?.dataset.sha) return null;
    return { sha: el.dataset.sha, idx: Number(el.dataset.idx ?? -1) };
  }

  private onPointerOver = (e: PointerEvent): void => {
    this.refTip.handleOver(e);
  };

  private onPointerOut = (e: PointerEvent): void => {
    this.refTip.handleOut(e);
  };

  private onPointerLeaveList = (): void => {
    this.refTip.hide();
  };

  /** The ref chip under an event, if any — the "+N" pill carries no ref. */
  private chipFromEvent(e: Event): HTMLElement | null {
    return (e.composedPath()[0] as HTMLElement | null)?.closest?.(
      ".chip[data-ref]",
    ) as HTMLElement | null;
  }

  private onScrollerClick = (e: MouseEvent): void => {
    // A click on a ref chip is its filter menu (issue #30) — the same one a
    // right-click or ⌥-click opens. It used to select the row here and do
    // nothing at all in the editor-area graph, so the two lists disagreed
    // about the most natural gesture; both open the menu now.
    const chip = this.chipFromEvent(e);
    if (chip) {
      e.preventDefault();
      e.stopPropagation();
      this.openChipMenu(chip, e.clientX, e.clientY);
      return;
    }
    const act = (e.composedPath()[0] as HTMLElement | null)?.closest?.(
      "[data-act]",
    ) as HTMLElement | null;
    const hit = this.rowFromEvent(e);
    if (!hit) return;
    if (act) {
      e.preventDefault();
      e.stopPropagation();
      if (act.dataset.act === "open") {
        this.onAction({ type: "open", sha: hit.sha });
      } else if (act.dataset.act === "copy") {
        this.onAction({ type: "copy", text: hit.sha });
      }
      return;
    }
    // Cmd/Ctrl adds or removes the row, Shift selects from the anchor
    // (issue #32 — multiSelect.ts has the whole table).
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      this.setSelection(clickSelect(this.sel, this.order(), hit.sha, e, canJoin));
    } else {
      this.select(hit.sha);
    }
    this.boundScroller?.focus({ preventScroll: true });
  };

  private onScrollerDblClick = (e: MouseEvent): void => {
    const hit = this.rowFromEvent(e);
    if (hit) this.onAction({ type: "open", sha: hit.sha });
  };

  private onScrollerContextMenu = (e: MouseEvent): void => {
    // A ref chip has a menu of its own: the branch-filter shortcuts (issue
    // #30). The row's commit menu is one right-click away, beside the chip.
    const chip = this.chipFromEvent(e);
    if (chip) {
      e.preventDefault();
      this.openChipMenu(chip, e.clientX, e.clientY);
      return;
    }
    const hit = this.rowFromEvent(e);
    if (!hit) return;
    e.preventDefault();
    this.openMenuFor(hit.sha, e.clientX, e.clientY);
  };

  /**
   * The commit menu for a right-click (or the menu key) on `sha`: inside a
   * selection of several it is for ALL of them and the selection stays;
   * anywhere else that row is selected alone — as in the graph (issue #32).
   */
  private openMenuFor(sha: string, x: number, y: number): void {
    const next = contextSelect(this.sel, sha);
    if (isMany(next)) {
      this.setSelection(next);
      this.onAction({ type: "context", sha, shas: this.selectedShas, x, y });
      return;
    }
    this.select(sha);
    this.onAction({ type: "context", sha, x, y });
  }

  private select(sha: string): void {
    if (this.selectedSha === sha && this.sel.selected.size === 1 && this.sel.selected.has(sha)) return;
    this.sel = only(sha);
    this.selectedSha = sha;
    this.renderRows();
  }

  // ── Keyboard ────────────────────────────────────────────────────────────

  private onScrollerKeyDown = (e: KeyboardEvent): void => {
    if (!this.rows.length) return;
    const idx = this.shaToIndex.get(this.selectedSha) ?? -1;
    const move = (to: number): void => {
      const i = Math.max(0, Math.min(this.rows.length - 1, to));
      const sha = this.rows[i].sha;
      // Shift extends the selection from its anchor (issue #32).
      this.setSelection(e.shiftKey ? moveTo(this.sel, this.order(), sha, true, canJoin) : only(sha), true);
    };
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        move(idx + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        move(idx < 0 ? 0 : idx - 1);
        break;
      case "PageDown":
        e.preventDefault();
        move(idx + this.visibleCount());
        break;
      case "PageUp":
        e.preventDefault();
        move(idx - this.visibleCount());
        break;
      case "Home":
        e.preventDefault();
        move(0);
        break;
      case "End":
        e.preventDefault();
        move(this.rows.length - 1);
        break;
      case "Enter":
        if (this.selectedSha) {
          e.preventDefault();
          // The row the keyboard is on opens, alone — as in the graph, the
          // commit that opens is the one left selected (issue #32).
          if (isMany(this.sel)) this.setSelection(collapse(this.sel));
          this.onAction({ type: "open", sha: this.selectedSha });
        }
        break;
      case "ContextMenu":
      case "F10":
        if ((e.key === "F10" && !e.shiftKey) || !this.selectedSha) break;
        e.preventDefault();
        // x/y -1: under the focused row (showCommitMenu). Inside a selection
        // of several the menu is for all of it, as a right-click's is.
        this.openMenuFor(this.selectedSha, -1, -1);
        break;
      case "/":
        e.preventDefault();
        this.focusSearch();
        break;
      case "Escape":
        if (this.searchQuery) {
          this.clearSearch();
        } else if (isMany(this.sel)) {
          // Several selected: keep only the focused row (issue #32).
          e.preventDefault();
          e.stopPropagation();
          this.setSelection(collapse(this.sel));
        } else if (this.selectedSha) {
          this.sel = NO_SELECTION;
          this.selectedSha = "";
          this.renderRows();
        }
        break;
    }
  };

  private visibleCount(): number {
    const h = this.boundScroller?.clientHeight ?? 400;
    return Math.max(1, Math.floor(h / ROW_HEIGHT) - 1);
  }

  // ── Public host entry points ────────────────────────────────────────────

  /** Select + center a commit (host `revealCommit`, the header's Jump to HEAD),
   * with a landing flash. A commit further back than the loaded pages is paged
   * toward (bounded) and lands when its page does. */
  reveal(sha: string): void {
    this.pendingReveal = sha;
    this.revealPages = 0;
    if (!this.virtualizer) return; // `updated` retries once the list is live
    this.retryReveal();
  }

  /**
   * Land `pendingReveal` if its row is loaded; otherwise page toward it while
   * pages remain and the bound allows, and drop it when neither does. Dropping
   * matters: a reveal that could never land — Jump to HEAD with HEAD past the
   * loaded window, before the rail paged for itself — used to sit in the queue
   * forever, and the queue hijacked every later update (see `updated`).
   */
  private retryReveal(): void {
    const sha = this.pendingReveal;
    if (!sha) return;
    if (this.shaToIndex.has(sha)) {
      this.pendingReveal = undefined;
      this.revealPages = 0;
      this.land(sha);
      return;
    }
    if (!this.hasMore || this.revealPages >= REVEAL_PAGE_LIMIT) {
      this.pendingReveal = undefined;
      this.revealPages = 0;
      return;
    }
    // The same arm the scroll-to-bottom trigger uses, so a page already in
    // flight is never requested twice; `updated` retries when it lands.
    if (this.loadMoreArmed) {
      this.loadMoreArmed = false;
      this.revealPages++;
      this.onAction({ type: "loadMore" });
      this.requestUpdate();
    }
  }

  /** The reveal itself: select, flash, centre. `sha` is a loaded row. */
  private land(sha: string): void {
    const idx = this.shaToIndex.get(sha);
    if (idx === undefined || !this.virtualizer) return;
    this.sel = only(sha);
    this.selectedSha = sha;
    this.flashSha = sha;
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      this.flashSha = "";
      this.renderRows();
    }, 1300);
    this.scrollToRow(idx, "center");
    this.renderRows();
  }

  /**
   * Scroll to a row, and tell the virtualizer at once. It learns its offset
   * from scroll events, which the browser sends at its next rendering update
   * (and not at all to an occluded webview, or to a headless page that gets
   * no frame), so the paint after a bare scrollToIndex drew the OLD window
   * at the new offset: a jump far down the list — a reveal, End, a search
   * match — left the row it jumped to out of the DOM until that event came.
   * scrollToTop tells it the same way.
   */
  private scrollToRow(index: number, align: "auto" | "center"): void {
    const v = this.virtualizer;
    if (!v) return;
    const s = this.boundScroller;
    const from = s?.scrollTop;
    v.scrollToIndex(index, { align });
    if (s && s.scrollTop !== from) s.dispatchEvent(new Event("scroll"));
  }

  /** Open the host-built commit actions menu as a popover at (x, y). */
  showCommitMenu(
    sha: string,
    x: number,
    y: number,
    title: string,
    items: RailMenuItem[],
    /** A menu for several commits (issue #32), newest first. */
    shas?: string[],
  ): void {
    this.scopeOpen = false;
    this.branchesOpen = false;
    this.chipMenu = null;
    let px = x;
    let py = y;
    let at: MenuAnchor | undefined;
    if (x < 0 || y < 0) {
      // Under the FOCUSED row — among several selected, the keyboard's one —
      // or above it when the view has no room below.
      const row = this.renderRoot.querySelector<HTMLElement>(".row.focused");
      const r = row?.getBoundingClientRect();
      px = r ? r.left + 40 : window.innerWidth / 2;
      py = r ? r.bottom - 4 : window.innerHeight / 2;
      if (r) at = { left: px, right: px, top: r.top + 4, bottom: py };
    }
    // Where it fits is measured once it renders (fitPopMenu), not guessed
    // here: an estimated height clamped at 320px slid a long menu up by too
    // little in a short view, and its foot ran off the view (issue #103).
    // x/y < 0 is the menu key's request coming back (onScrollerKeyDown).
    const focusFirst = x < 0 || y < 0;
    this.commitMenu = {
      sha,
      ...(shas && shas.length > 1 ? { shas } : {}),
      x: px,
      y: py,
      ...(at ? { at } : {}),
      title,
      items,
      ...(focusFirst ? { focusFirst } : {}),
    };
  }

  /**
   * Put the open commit or chip menu where it fits in the view (issue #103):
   * down from the pointer, up from it when there is no room below, capped
   * and scrolling when it is taller than the view. Measured after it renders,
   * on every update while it is open — a re-render rewrites its style
   * attribute — and idempotent, so nothing moves twice.
   */
  private fitPopMenu(): void {
    const m = this.commitMenu ?? this.chipMenu;
    if (!m) return;
    const el = this.renderRoot.querySelector<HTMLElement>(this.commitMenu ? ".pop.commitmenu" : ".pop.chipmenu");
    if (el) fitMenu(el, ("at" in m && m.at) || atPoint(m.x, m.y), { pad: 4 });
  }

  // ── Popover dismissal ───────────────────────────────────────────────────

  private syncPopoverListener(): void {
    const open =
      this.scopeOpen || this.branchesOpen || this.commitMenu !== null || this.chipMenu !== null;
    document.removeEventListener("pointerdown", this.onDocPointerDown, true);
    document.removeEventListener("keydown", this.onDocKeyDown, true);
    if (open) {
      document.addEventListener("pointerdown", this.onDocPointerDown, true);
      // Escape must dismiss from ANYWHERE — focus often sits on the trigger
      // (the filter button / the clicked row), not inside the popover.
      document.addEventListener("keydown", this.onDocKeyDown, true);
    }
  }

  /** Every popover, closed — the four share one dismissal contract. */
  private closePopovers(): void {
    this.scopeOpen = false;
    this.branchesOpen = false;
    this.commitMenu = null;
    this.chipMenu = null;
  }

  private onDocKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    // Capture phase at the document: the popover's own Escape handler never
    // runs while this listener is attached, so focus is handed back here —
    // to the trigger of an anchored popover, to the list for the commit menu
    // — or a keyboard user is dropped on <body> with the removed item.
    const sel = this.branchesOpen ? ".anchor.branches" : this.scopeOpen ? ".search .anchor" : undefined;
    this.closePopovers();
    if (sel) {
      // After the update that removes the popover, not a frame later.
      void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLElement>(sel)?.focus());
    } else {
      this.boundScroller?.focus({ preventScroll: true });
    }
  };

  private onDocPointerDown = (e: Event): void => {
    const inside = e
      .composedPath()
      .some(
        (n) =>
          n instanceof HTMLElement &&
          (n.classList.contains("pop") || n.classList.contains("anchor")),
      );
    if (!inside) {
      this.closePopovers();
    }
  };

  private onPopKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.closePopovers();
      this.boundScroller?.focus({ preventScroll: true });
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const items = Array.from(
        this.renderRoot.querySelectorAll<HTMLElement>(".pop .mi:not([disabled])"),
      );
      if (!items.length) return;
      const active = (this.renderRoot as ShadowRoot).activeElement as HTMLElement | null;
      const i = items.findIndex((x) => x === active);
      const n = items.length;
      // From outside the rows (the filter box, the trigger) ArrowUp lands on
      // the LAST row: wrapping (i - 1 + n) % n from i = -1 is the second-to-last.
      const next =
        i < 0 ? (e.key === "ArrowDown" ? 0 : n - 1) : e.key === "ArrowDown" ? (i + 1) % n : (i - 1 + n) % n;
      items[next]?.focus();
    }
  };

  // ── Search ──────────────────────────────────────────────────────────────

  private focusSearch(): void {
    this.renderRoot.querySelector<HTMLInputElement>(".search input")?.focus();
  }

  private onSearchInput = (e: Event): void => {
    this.searchQuery = (e.target as HTMLInputElement).value;
    this.computeMatches();
    this.renderRows();
  };

  private onSearchKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Enter") {
      e.preventDefault();
      this.stepMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.clearSearch();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      this.boundScroller?.focus({ preventScroll: true });
    }
  };

  private clearSearch(): void {
    this.searchQuery = "";
    this.searchMatches = [];
    this.matchSet.clear();
    this.matchIdx = 0;
    this.renderRows();
  }

  private computeMatches(jump = true): void {
    const q = this.searchQuery.trim().toLowerCase();
    this.searchMatches = [];
    this.matchSet.clear();
    this.matchIdx = 0;
    if (!q) return;
    const scope = this.searchScope;
    for (let i = 0; i < this.rows.length; i++) {
      if (rowMatches(this.rows[i], q, scope)) {
        this.searchMatches.push(i);
        this.matchSet.add(i);
      }
    }
    if (jump && this.searchMatches.length) {
      this.scrollToRow(this.searchMatches[0], "auto");
    }
  }

  private stepMatch(delta: number): void {
    if (!this.searchMatches.length) return;
    this.matchIdx =
      (this.matchIdx + delta + this.searchMatches.length) %
      this.searchMatches.length;
    this.scrollToRow(this.searchMatches[this.matchIdx], "center");
    this.requestUpdate();
    this.renderRows();
  }

  private setScope(scope: SearchScope): void {
    this.searchScope = scope;
    this.scopeOpen = false;
    try {
      localStorage.setItem(LS_SEARCH_SCOPE, scope);
    } catch {
      /* non-fatal */
    }
    this.computeMatches();
    this.renderRows();
    this.focusSearch();
  }

  // ── Branch filter (issue #30) ───────────────────────────────────────────

  /**
   * Apply a new filter: shown here at once, so the tick and the trigger move
   * under the pointer, and posted to the host, whose graphInit is the word on
   * what was actually applied. The picker stays open — one tick is rarely
   * the whole selection.
   */
  private applyRefFilter(refs: GraphRefFilter, preset?: RefPreset): void {
    const p = preset && preset !== "all" ? preset : undefined;
    if (sameRefFilter(refs, this.refFilter) && p === this.refPreset) return;
    this.refFilter = refs;
    this.refPreset = p;
    // A preset goes to the host as what it MEANS (presetRefs), so it is stored
    // that way and follows a checkout; the ticks above are what it means now.
    this.onAction({ type: "setRefFilter", refs: p ? presetRefs(p) : refs });
  }

  /** Back to the first row, before the paint — see the graph's twin. */
  private scrollToTop(): void {
    const s = this.boundScroller;
    if (!s || s.scrollTop === 0) return;
    s.scrollTop = 0;
    s.dispatchEvent(new Event("scroll"));
  }

  /** Open a chip's own menu at (x, y): the filter shortcuts for that ref. */
  private openChipMenu(chip: HTMLElement, x: number, y: number): void {
    const name = chip.dataset.ref;
    if (!name) return;
    const kind = (chip.dataset.kind ?? "head") as WireRef["kind"];
    // The chip and the remote twins folded into it move as one thing — what
    // you see is "main ☁", and "only this" means what you see. Both by FULL
    // name, resolved through the picker's list: see chipRefs.
    const fullName = chip.dataset.full ?? "";
    const twins = (chip.dataset.twins ?? "").split(",").filter(Boolean);
    const refs = chipRefs(this.refList, fullName, twins);
    const sha = (chip.closest(".row") as HTMLElement | null)?.dataset.sha ?? "";
    // At the pointer; fitted like the commit menu once it renders.
    this.closePopovers();
    this.chipMenu = { name, fullName, kind, sha, refs, x, y };
  }

  // ── Template ────────────────────────────────────────────────────────────

  render() {
    return html`
      ${this.headerTpl()}
      ${this.status === "loading"
        ? this.skeletonTpl()
        : this.status === "empty"
          ? this.emptyTpl()
          : this.status === "no-repo"
            ? this.noRepoTpl()
            : this.status === "discovering"
              ? this.discoveringTpl()
            : this.status === "error"
              ? this.errorTpl()
              : this.listTpl()}
      ${this.scopeOpen ? this.scopePopTpl() : nothing}
      ${this.branchesOpen ? this.branchesPopTpl() : nothing}
      ${this.commitMenu ? this.menuPopTpl(this.commitMenu) : nothing}
      ${this.chipMenu ? this.chipMenuTpl(this.chipMenu) : nothing}
    `;
  }

  private headerTpl() {
    const q = this.searchQuery.trim();
    const count = q
      ? this.searchMatches.length
        ? `${this.matchIdx + 1}/${this.searchMatches.length}`
        : "0"
      : "";
    return html`
      <div class="bar">
        <span class="search">
          <span class="codicon codicon-search" aria-hidden="true"></span>
          <input
            type="text"
            placeholder="${l10n.t("Search commits")}"
            aria-label="${l10n.t("Search commits ({0})", this.scopeLabel())}"
            .value=${this.searchQuery}
            @input=${this.onSearchInput}
            @keydown=${this.onSearchKeyDown}
          />
          ${q
            ? html`
                <span class="count ${this.searchMatches.length ? "" : "none"}"
                  >${count}</span
                >
                <button
                  class="ibtn nav"
                  title="${l10n.t("Previous match (Shift+Enter)")}"
                  @click=${() => this.stepMatch(-1)}
                >
                  <span class="codicon codicon-chevron-up"></span>
                </button>
                <button
                  class="ibtn nav"
                  title="${l10n.t("Next match (Enter)")}"
                  @click=${() => this.stepMatch(1)}
                >
                  <span class="codicon codicon-chevron-down"></span>
                </button>
                <button
                  class="ibtn"
                  title="${l10n.t("Clear (Esc)")}"
                  @click=${() => {
                    this.clearSearch();
                    this.focusSearch();
                  }}
                >
                  <span class="codicon codicon-close"></span>
                </button>
              `
            : html`
                <button
                  class="ibtn anchor ${this.searchScope !== "all" ? "scoped" : ""}"
                  title="${l10n.t("Search in: {0}", this.scopeLabel())}"
                  aria-haspopup="menu"
                  aria-expanded=${this.scopeOpen ? "true" : "false"}
                  @click=${(e: MouseEvent) => {
                    e.stopPropagation();
                    this.scopeOpen = !this.scopeOpen;
                  }}
                >
                  <span class="codicon codicon-filter"></span>
                </button>
              `}
        </span>
        ${this.branchesTriggerTpl()}
        ${this.headInGraph()
          ? html`<button
              class="ibtn"
              title="${l10n.t("Jump to HEAD")}"
              @click=${() => this.reveal(this.head)}
            >
              <span class="codicon codicon-target"></span>
            </button>`
          : nothing}
        <button
          class="ibtn"
          title="${l10n.t("Refresh")}"
          @click=${() => this.onAction({ type: "refresh" })}
        >
          <span class="codicon codicon-refresh"></span>
        </button>
      </div>
    `;
  }

  /**
   * Whether Jump to HEAD can land. A filter walks an attached HEAD only when
   * its branch is ticked (issue #30), so under "Show only origin/x" HEAD's
   * commit is usually not in this history at all — and the jump paged up to
   * 25 pages of it looking, then dropped the reveal without a word. Shown
   * with no filter, for a detached HEAD (always walked), when the current
   * branch is ticked, or when HEAD's commit is on a loaded row anyway.
   */
  private headInGraph(): boolean {
    if (!this.head) return false;
    if (!this.refFilter) return true;
    const cur = this.refList.find((r) => r.kind === "head" && r.isCurrent);
    if (!cur || this.refFilter.includes(cur.fullName)) return true;
    return this.rows.some((r) => r.sha === this.head);
  }

  private scopeLabel(): string {
    return SEARCH_SCOPES.find((s) => s.id === this.searchScope)?.label ?? l10n.t("All");
  }

  /**
   * The Branches trigger (issue #30): the filter icon's twin. Icon-only while
   * every branch shows; once a filter is set it wears the accent wash and
   * names the filter, so the narrowed log says what it is narrowed to.
   */
  private branchesTriggerTpl() {
    const label = refFilterLabel(this.refFilter, this.refList, this.refPreset);
    const filtered = this.refFilter !== null;
    return html`
      <button
        class="ibtn anchor branches ${filtered ? "scoped" : ""}"
        title="${l10n.t("Branches: {0}", label)}"
        aria-label="${l10n.t("Filter branches: {0}", label)}"
        aria-haspopup="menu"
        aria-expanded=${this.branchesOpen ? "true" : "false"}
        @click=${(e: MouseEvent) => {
          e.stopPropagation();
          this.scopeOpen = false;
          this.branchesOpen = !this.branchesOpen;
          // A fresh open starts with the whole list; the query is not a preference.
          if (this.branchesOpen) this.branchQuery = "";
        }}
      >
        <span class="codicon codicon-git-branch"></span>
        ${filtered ? html`<span class="lbl">${label}</span>` : nothing}
      </button>
    `;
  }

  /** The picker: presets, a filter box, the refs grouped Local / Remote /
   *  Tags with the current branch pinned first. Same shell as the scope
   *  popover and the commit menu, anchored under its trigger. */
  private branchesPopTpl() {
    const refs = this.refList;
    const active = activePreset(this.refFilter, this.refPreset);
    const selected = new Set(this.refFilter ?? []);
    const groups = groupRefs(refs, this.branchQuery);
    const anchor = this.renderRoot
      .querySelector(".anchor.branches")
      ?.getBoundingClientRect();
    // Right-aligned under its trigger, clamped inside the sidebar (the CSS
    // width rule above is the same min()).
    const W = Math.min(232, window.innerWidth - 8);
    const x = Math.max(4, Math.min((anchor?.right ?? 200) - W, window.innerWidth - W - 4));
    const y = (anchor?.bottom ?? 28) + 4;
    // Never past the bottom of the view it opens in. The default sidebar gives
    // the Commits view about 240px under an expanded Changes view, and the
    // shell's old cap (100vh less 16px) ignored its own top: it ran 15px off
    // the view, the hint below the list was never reachable, and a click on
    // the last visible row landed outside the webview. The list gives up its
    // height first (.pop.branches is a column and .list the only part that
    // shrinks); below a usable list the shell scrolls as a whole.
    const maxH = Math.max(120, Math.floor(window.innerHeight - y - 8));
    const kindIcon = (k: GraphRefEntry["kind"]) =>
      k === "tag" ? "tag" : k === "remoteHead" ? "cloud" : "git-branch";
    const hint = refFilterHint(this.refFilter, refs, this.refPreset);
    return html`
      <div
        class="pop branches"
        role="menu"
        aria-label="${l10n.t("Branches")}"
        style="left:${x}px;top:${y}px;max-height:${maxH}px"
        @keydown=${this.onPopKeyDown}
      >
        <div class="hd">${l10n.t("Show branches")}</div>
        <div class="presets">
          ${REF_PRESETS.map((p) => {
            const why = presetUnavailable(p.id, refs);
            return html`<button
              class="preset ${active === p.id ? "active" : ""}"
              type="button"
              data-preset=${p.id}
              ?disabled=${!!why}
              title=${why || p.label}
              aria-pressed=${active === p.id ? "true" : "false"}
              @click=${() => {
                const f = presetFilter(p.id, refs);
                if (f !== undefined) this.applyRefFilter(f, p.id);
              }}
            >
              ${p.label}
            </button>`;
          })}
        </div>
        <label class="flt">
          <span class="codicon codicon-search" aria-hidden="true"></span>
          <input
            type="text"
            placeholder="${l10n.t("Filter branches…")}"
            aria-label="${l10n.t("Filter the branch list")}"
            .value=${this.branchQuery}
            @input=${(e: Event) => {
              this.branchQuery = (e.target as HTMLInputElement).value;
            }}
          />
        </label>
        <div class="list">
          ${groups.map(
            (g) => html`<div class="hd">${g.label}</div>
              ${g.refs.map(
                (r) => html`<button
                  class="mi"
                  role="menuitemcheckbox"
                  aria-checked=${selected.has(r.fullName) ? "true" : "false"}
                  data-ref=${r.fullName}
                  title=${r.fullName}
                  @click=${() => this.applyRefFilter(toggleRef(this.refFilter, r.fullName))}
                >
                  <span class="codicon codicon-${kindIcon(r.kind)}" aria-hidden="true"></span>
                  <span class="nm">${refDisplayName(r.fullName)}</span>
                  ${r.isCurrent ? html`<span class="cur">${l10n.t("current")}</span>` : nothing}
                  ${selected.has(r.fullName)
                    ? html`<span class="codicon codicon-check check"></span>`
                    : nothing}
                </button>`,
              )}
              ${g.hidden ? html`<div class="hint">${l10n.t("{0} more — type to narrow", g.hidden)}</div>` : nothing}`,
          )}
          ${groups.length === 0 && refs.length
            ? html`<div class="hint">${l10n.t("No branches match")}</div>`
            : nothing}
        </div>
        <div class="sep" role="separator"></div>
        <div class="hint">${hint}</div>
      </div>
    `;
  }

  private scopePopTpl() {
    // The search box's own trigger: the Branches trigger is an `.anchor` too.
    const anchor = this.renderRoot
      .querySelector(".search .anchor")
      ?.getBoundingClientRect();
    const x = Math.max(4, Math.min((anchor?.left ?? 40) - 90, window.innerWidth - 160));
    const y = (anchor?.bottom ?? 28) + 4;
    return html`
      <div
        class="pop"
        role="menu"
        aria-label="${l10n.t("Search scope")}"
        style="left:${x}px;top:${y}px"
        @keydown=${this.onPopKeyDown}
      >
        <div class="hd">${l10n.t("Search in")}</div>
        ${SEARCH_SCOPES.map(
          (s) => html`
            <button
              class="mi"
              role="menuitemradio"
              aria-checked=${this.searchScope === s.id ? "true" : "false"}
              @click=${() => this.setScope(s.id)}
            >
              ${s.label}
              ${this.searchScope === s.id
                ? html`<span class="codicon codicon-check check"></span>`
                : nothing}
            </button>
          `,
        )}
      </div>
    `;
  }

  /** A ref chip's menu: show only it, add it to / remove it from the filter,
   *  check it out, and merge it into the current branch. */
  private chipMenuTpl(m: NonNullable<CommitRail["chipMenu"]>) {
    // A chip the ref list has no entry for resolves to nothing (chipRefs):
    // its menu says so and acts on nothing, rather than guess a full name.
    const known = m.refs.length > 0;
    const inFilter = known && !!this.refFilter && m.refs.every((r) => this.refFilter!.includes(r));
    const isOnly = known && sameRefFilter(m.refs, this.refFilter);
    const pick = (refs: GraphRefFilter) => {
      this.chipMenu = null;
      this.applyRefFilter(refs);
    };
    // The ref's own name, not git's disambiguated short form ("heads/x"
    // beside a tag "x") — the chip's full name, shorn, even when the list
    // does not know it.
    const title = refDisplayName(known ? m.refs[0] : m.fullName || m.name);
    const checkout = known ? chipCheckout({ ...m, name: title }) : undefined;
    const cur = this.refList.find((r) => r.kind === "head" && r.isCurrent);
    const merge = known ? chipMerge({ ...m, name: title }, cur ? refDisplayName(cur.fullName) : "") : undefined;
    const mergeInto = known ? chipMergeInto({ ...m, name: title }) : undefined;
    return html`
      <div
        class="pop chipmenu"
        role="menu"
        aria-label="${l10n.t("Filter by {0}", title)}"
        style="left:${m.x}px;top:${m.y}px"
        @keydown=${this.onPopKeyDown}
      >
        <div class="hd">${title}</div>
        <button
          class="mi"
          role="menuitem"
          data-chip-action="only"
          ?disabled=${isOnly || !known}
          @click=${() => pick(m.refs)}
        >
          <span class="codicon codicon-filter"></span>
          ${m.kind === "tag" ? l10n.t("Show only this tag") : l10n.t("Show only this branch")}
        </button>
        ${this.refFilter
          ? html`
              <button
                class="mi"
                role="menuitem"
                data-chip-action=${inFilter ? "remove" : "add"}
                ?disabled=${!known}
                @click=${() =>
                  pick(inFilter ? removeRefs(this.refFilter, m.refs) : addRefs(this.refFilter, m.refs))}
              >
                <span class="codicon codicon-${inFilter ? "dash" : "add"}"></span>
                ${inFilter ? l10n.t("Remove from filter") : l10n.t("Add to filter")}
              </button>
              <div class="sep" role="separator"></div>
              <button class="mi" role="menuitem" data-chip-action="all" @click=${() => pick(null)}>
                <span class="codicon codicon-list-flat"></span>
                ${l10n.t("Show all branches")}
              </button>
            `
          : nothing}
        ${checkout
          ? html`
              <div class="sep" role="separator"></div>
              <button
                class="mi"
                role="menuitem"
                data-chip-action="checkout"
                @click=${() => {
                  this.chipMenu = null;
                  // refs[0] is the chip's own ref, resolved through the list; the
                  // folded remote twins follow it.
                  this.onAction({ type: "checkoutRef", sha: m.sha, name: m.name, kind: m.kind, fullName: m.refs[0] });
                }}
              >
                <span class="codicon codicon-${checkout.icon}"></span>
                <span class="nm">${checkout.label}</span>
              </button>
            `
          : nothing}
        ${merge
          ? html`
              ${checkout ? nothing : html`<div class="sep" role="separator"></div>`}
              <button
                class="mi"
                role="menuitem"
                data-chip-action="merge"
                @click=${() => {
                  this.chipMenu = null;
                  this.onAction({ type: "mergeRef", sha: m.sha, name: m.name, kind: m.kind, fullName: m.refs[0] });
                }}
              >
                <span class="codicon codicon-${merge.icon}"></span>
                <span class="nm">${merge.label}</span>
              </button>
            `
          : nothing}
        ${mergeInto
          ? html`
              ${checkout || merge ? nothing : html`<div class="sep" role="separator"></div>`}
              <button
                class="mi"
                role="menuitem"
                data-chip-action="mergeInto"
                @click=${() => {
                  this.chipMenu = null;
                  this.onAction({ type: "mergeRefInto", sha: m.sha, name: m.name, kind: m.kind, fullName: m.refs[0] });
                }}
              >
                <span class="codicon codicon-${mergeInto.icon}"></span>
                <span class="nm">${mergeInto.label}</span>
              </button>
            `
          : nothing}
        ${known
          ? nothing
          : html`<div class="sep" role="separator"></div>
              <div class="hint">${l10n.t("Not in the branch list yet — refresh")}</div>`}
      </div>
    `;
  }

  private menuPopTpl(menu: RailMenu) {
    return html`
      <div
        class="pop commitmenu"
        role="menu"
        aria-label="${l10n.t("Commit actions")}"
        style="left:${menu.x}px;top:${menu.y}px"
        @keydown=${this.onPopKeyDown}
      >
        <div class="hd">${menu.title}</div>
        ${menu.items.map((item) =>
          item.sep
            ? html`<div class="sep" role="separator"></div>`
            : html`
                <button
                  class="mi ${item.danger ? "danger" : ""}"
                  role="menuitem"
                  @click=${() => {
                    this.commitMenu = null;
                    this.onAction({
                      type: "menuAction",
                      sha: menu.sha,
                      ...(menu.shas ? { shas: menu.shas } : {}),
                      id: item.id,
                    });
                  }}
                >
                  ${item.icon
                    ? html`<span class="codicon codicon-${item.icon}"></span>`
                    : html`<span class="codicon"></span>`}
                  <span class="nm">${item.label}</span>
                </button>
              `,
        )}
      </div>
    `;
  }

  private listTpl() {
    return html`
      <div
        class="scroller"
        role="listbox"
        aria-label="${l10n.t("Commits")}"
        aria-multiselectable="true"
        aria-activedescendant=${this.selectedSha ? `gs-rail-${this.selectedSha}` : nothing}
        tabindex="0"
        @click=${this.onScrollerClick}
        @dblclick=${this.onScrollerDblClick}
        @contextmenu=${this.onScrollerContextMenu}
        @keydown=${this.onScrollerKeyDown}
        @load=${this.onImgLoadOptions}
        @error=${this.onImgErrorOptions}
        @pointerover=${this.onPointerOver}
        @pointerout=${this.onPointerOut}
        @pointerleave=${this.onPointerLeaveList}
      >
        <div class="sizer"></div>
        <div class="tail">
          ${this.hasMore
            ? this.loadMoreArmed
              ? nothing
              : l10n.t("loading older commits…")
            : l10n.t("· start of history ·")}
        </div>
      </div>
      <div class="reftip" role="tooltip" hidden></div>
    `;
  }

  private skeletonTpl() {
    return html`
      <div class="skel" aria-label="${l10n.t("Loading history…")}">
        ${Array.from({ length: 10 }, () => html`
          <div class="srow">
            <span class="srail"></span>
            <span class="stext">
              <div class="b w1"></div>
              <div class="b w2"></div>
            </span>
          </div>
        `)}
      </div>
    `;
  }

  /** The Changes view above the rail says "Looking for a repository…" while
   *  discovery runs; the rail must not say "No repository open" under it. */
  private discoveringTpl() {
    return html`
      <div class="state" role="status">
        <span class="spinner" aria-hidden="true"></span>
        <span class="t">${l10n.t("Looking for a repository…")}</span>
      </div>
    `;
  }

  private noRepoTpl() {
    return html`
      <div class="state">
        <span class="codicon codicon-source-control"></span>
        <span class="t">${l10n.t("No repository open")}</span>
        <span class="s">${l10n.t("Open a folder that's under Git and its history will appear here.")}</span>
      </div>
    `;
  }

  private emptyTpl() {
    return html`
      <div class="state">
        <span class="codicon codicon-git-commit"></span>
        <span class="t">${l10n.t("No commits yet")}</span>
        <span class="s">${l10n.t("Your history will appear here after the first commit.")}</span>
      </div>
    `;
  }

  private errorTpl() {
    return html`
      <div class="state">
        <span class="codicon codicon-warning"></span>
        <span class="t">${l10n.t("Couldn't load history")}</span>
        ${this.errorMessage
          ? html`<span class="s">${this.errorMessage}</span>`
          : nothing}
        <button @click=${() => this.onAction({ type: "refresh" })}>${l10n.t("Retry")}</button>
      </div>
    `;
  }
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

/** "Anton Arnaudov" → "Anton A." — the meta line is 11px; keep it short. */
function shortAuthor(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length < 2) return name;
  const last = parts[parts.length - 1];
  return `${parts[0]} ${last.charAt(0).toUpperCase()}.`;
}

if (!customElements.get("gitstudio-commit-rail")) {
  customElements.define("gitstudio-commit-rail", CommitRail);
}

declare global {
  interface HTMLElementTagNameMap {
    "gitstudio-commit-rail": CommitRail;
  }
}
