// Mounts the SHARED Monaco surfaces — @gitstudio/webview-ui/diffView (2-pane,
// JetBrains-style, word-level) and mergeView (3-pane conflict resolver) — into
// a desktop container. The views are reused unchanged; this only feeds them the
// payload shapes they already expect (DiffInitPayload / MergeInitPayload), which
// the main process produced from git-service + the engine diff/merge models.

import * as monaco from "monaco-editor";
import { DiffView } from "@gitstudio/webview-ui/diffView";
import type { TickRow } from "@gitstudio/webview-ui/stageTicks";
import { selectedBoundaries, selectedLineNumbers } from "./selectionLines";
import { MergeView } from "@gitstudio/webview-ui/mergeView";
import { MergeShell } from "@gitstudio/webview-ui/mergeShell";
import { languageForFile } from "@gitstudio/webview-ui/language";
import { ignoreTrimWhitespaceFor } from "@gitstudio/engine/lineDiff";
import { ensureNativeTheme, nativeFontOptions } from "@gitstudio/webview-ui/theme";
import type { DiffInitPayload, MergeInitPayload } from "@gitstudio/host-bridge/protocol";
import type { ConflictModel, FileDiff } from "../shared/ipc";
import { bootMonaco } from "./monacoBoot";
import { DIFF_DEFAULTS_CHANGED, diffDefaults } from "./diffDefaults";
import { host } from "./bridge";
import { confirmDialog, toast } from "./dialogs";
import { whileSameRepo } from "./repoEpoch";
import { el, span, glyph } from "./ui";
import { didUndoable, registerMergeHistory } from "./undo";
import * as l10n from "@vscode/l10n";
import {
  DesktopMergeAdapter,
  conflictSignature,
  conflictStop,
  loadMergeSettings,
  mergePayload,
  submoduleCommits,
} from "./mergeParity";

/** What the Changes view does when the merge shell resolves, exits, or moves the operation. */
export interface ConflictHandlers {
  /** The file was resolved (Apply, a whole side taken, deleted) or brought back. */
  onResolved?: () => void;
  /** Exit viewer: leave the conflict in the file and go back to the conflicts dashboard. */
  onExit?: () => void;
  /** Continue / Abort ran from the editor: refresh everything, say what happened. */
  onOperationChanged?: (outcome: { kind: "done" | "stopped" | "failed"; text: string }) => void;
  /**
   * Put the keyboard in the editor once it is up: it was opened from a
   * button it now covers (the dashboard's Merge…), which would leave the
   * keyboard on <body>.
   */
  focusOnMount?: boolean;
}

/** How the diff renders: unified single column, or the 2-pane split view. */
type DiffMode = "inline" | "split";
const LS_DIFF_MODE = "gitstudio.diffMode";
/** Below this surface width, an unset preference defaults to inline. */
const INLINE_DEFAULT_BELOW = 1000;
/**
 * How long the unified view waits for Monaco's worker to compute its diff
 * before falling back to the in-process split view.
 *
 * Long enough that a cold worker (the bundle is ~576KB and starts on first use)
 * wins the race on any normal machine; short enough that a dead one does not
 * leave someone staring at an unmarked file wondering what changed.
 */
const INLINE_WORKER_GRACE_MS = 2500;
/**
 * The diff worker failed to answer once this session.
 *
 * Once is enough to stop asking: a worker that did not load will not load for
 * the next file either, and making every single file wait out the grace period
 * before falling back turns one broken dependency into a permanently slow app.
 * Module-level, so it resets when the window does — which is also when a
 * genuinely transient failure gets its second chance.
 */
let workerDiffBroken = false;

/**
 * A single reusable diff/merge surface. Swaps between the 2-pane DiffView and
 * the 3-pane MergeView depending on whether the opened file is conflicted,
 * disposing the previous view so Monaco editors never leak.
 */
export class DiffPanel {
  private diff?: DiffView;
  /** The shared merge shell, while a conflicted file is open. */
  private shell?: MergeShell;
  /** Drops the shell from ⌘Z routing (undo.ts) when it goes away. */
  private unregisterMergeUndo?: () => void;
  /** Bumped on every render: a merge mount that resolves late must not land on a newer file. */
  private mountGen = 0;
  /** Inline (unified) mode: Monaco's native diff editor + its two models. */
  private inline?: monaco.editor.IStandaloneDiffEditor;
  private inlineModels: monaco.editor.ITextModel[] = [];
  /** Pending "did the diff worker answer?" timer — see `renderInline`. */
  private inlineWatchdog?: number;
  /** The mode segment, so a fallback can say which view is actually on screen. */
  private seg?: HTMLElement;
  private changeNav?: HTMLElement;
  /** Whitespace / granularity, so a newly built editor starts where the last
   *  one left off — and so BOTH modes answer to the same setting. */
  private renderOpts: { whitespace: "none" | "trailing"; showInner?: boolean } = diffDefaults();
  /** The last-shown file, so the mode toggle can re-render it. */
  private lastFile?: FileDiff;
  /** The mode actually on screen. Diverges from the stored preference whenever
   *  the inline worker misses its grace period and we fall back to Split. */
  private renderedMode?: DiffMode;
  /** Fired after a tick changes the index, so the Changes list can refresh. */
  public onStagingChanged?: () => void;
  /**
   * What is on screen, when it is something a caller may want to KEEP rather
   * than rebuild: the merge shell for one conflict model, a tagged pane, or a
   * hosted component. See `shows` / `showConflict`.
   */
  private shownTag?: string;
  /** The conflict the shell is showing, for keeping it across a repaint. */
  private shownConflict?: string;
  /** The same, without the file's own text: which stop of which conflict (`conflictStop`). */
  private shownStop?: string;
  /** The merge bar above the shell, where a change on disk is said. */
  private mergeBar?: HTMLElement;
  /**
   * The conflicted file was written from outside while the shell was open
   * (another editor, a formatter, a command in a terminal): the newest
   * version seen, whether the user chose to keep their merge over it, and the
   * notice saying so. Cleared when the shell goes.
   */
  private disk?: { model: ConflictModel; kept: boolean; el?: HTMLElement };
  /** The handlers the live shell reports to — replaced when a repaint re-asks. */
  private conflictHandlers: ConflictHandlers = {};
  private disposed = false;

  constructor(private readonly container: HTMLElement) {
    bootMonaco();
    // Settings changed where comparisons start: an open one follows — the
    // Changes view keeps its panel alive (detached while you are in Settings),
    // so "the next comparison you open" would have been never.
    window.addEventListener(DIFF_DEFAULTS_CHANGED, this.followDefaults);
  }

  private readonly followDefaults = (): void => {
    if (this.disposed) return;
    this.setRenderOptions(diffDefaults());
  };

  /** The whitespace mode on screen — what the Changes toolbar's toggle shows. */
  get whitespace(): "none" | "trailing" {
    return this.renderOpts.whitespace;
  }

  /** Disposed panels are never reused (the Changes view keeps one across repaints). */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Is `tag` what is on screen? (A tagged pane, a hosted component.) */
  shows(tag: string): boolean {
    return this.shownTag === tag;
  }

  /** The element a `showHost` handed out, while it is still the content. */
  hostElement(className: string): HTMLElement | undefined {
    if (this.shownTag !== `host:${className}`) return undefined;
    const el = this.container.firstElementChild as HTMLElement | null;
    return el && el.classList.contains(className) ? el : undefined;
  }

  /** The active mode: the user's persisted choice, else width-derived —
   *  narrow surfaces read better unified, wide ones side-by-side. */
  private resolveMode(): DiffMode {
    try {
      const saved = localStorage.getItem(LS_DIFF_MODE);
      if (saved === "inline" || saved === "split") return saved;
    } catch {
      /* storage unavailable → width heuristic */
    }
    const w = this.container.clientWidth || window.innerWidth;
    return w < INLINE_DEFAULT_BELOW ? "inline" : "split";
  }

  /** Renders a file diff — unified or 2-pane per the mode toggle. */
  showDiff(file: FileDiff): void {
    this.teardown();
    // A BINARY file has no text diff, and mounting an editor over two empty
    // strings is how "the diff doesn't show" happened: two blank panes, no
    // explanation, and the app looking broken over a PNG behaving normally.
    if (file.binary) {
      // WHAT happened to it, not just that it is binary. "Its contents changed"
      // is a specific claim, and it is wrong for the two cases where the file
      // only exists on one side: an image that was ADDED has no previous
      // contents to have changed, and one that was DELETED has no current
      // ones. Both are ordinary, and both read as a puzzling non-answer.
      const what =
        file.onlySide === "added"
          ? l10n.t("It was added.")
          : file.onlySide === "deleted" || file.deleted
            ? l10n.t("It was deleted.")
            : l10n.t("Its contents changed.");
      this.showEmpty(
        l10n.t("{0} is a binary file, so there is nothing to diff line by line. {1}", file.path, what),
        { title: l10n.t("Binary file"), kind: "none" },
      );
      return;
    }
    // NOTHING CAME BACK, because the file was too big to send.
    //
    // A producer that hits its size limit and has nothing to show returns two
    // EMPTY sides with `truncated` set — GitHub's Contents API does this for
    // any blob over its inline cap, for both the base and the head ref. The
    // panel mounted an editor over two empty strings and then wrote "showing
    // the first part of it" underneath: two blank panes under a note claiming
    // they held something.
    if (file.truncated && !file.leftText && !file.rightText) {
      this.showEmpty(
        l10n.t(
          "{0} is too large to fetch a diff for, so none of it could be read. Nothing here is a statement about what changed in it.",
          file.path,
        ),
        { title: l10n.t("Too large to diff"), kind: "none" },
      );
      return;
    }
    // EMPTY ON BOTH SIDES, genuinely. Two empty strings mount an editor over
    // nothing: a blank field, no note, no hint that the file simply has no
    // contents. It fell through every guard here because the identical-sides
    // test below requires a non-zero length, and it is a real state —
    // `touch`ing a file and staging it, or emptying one without deleting it.
    if (!file.leftText && !file.rightText) {
      // NOT NECESSARILY AN EMPTY FILE. A path added to the index and then
      // deleted from the working tree — git's `AD` — has nothing in HEAD and
      // nothing on disk, and reads exactly like a file with no contents. "This
      // file is empty" and "you deleted this file" are different claims, and
      // only the producer can tell them apart.
      if (file.deleted) {
        // WHICH deletion. `deleted` says only that the path is not on disk, and
        // two different things reach here that way: a file added to the index
        // and then removed (git's `AD`), and a tracked file that was EMPTY in
        // HEAD and has now been deleted. Both have two empty sides; only the
        // first is "staged as a new file", and saying that about the second
        // tells the reader their committed file was never committed.
        const wasCommitted = file.onlySide === "deleted";
        this.showEmpty(
          wasCommitted
            ? l10n.t(
                "{0} was empty, and has been deleted. There are no lines to show — the change is the deletion itself.",
                file.path,
              )
            : l10n.t(
                "{0} is staged as a new file but is no longer on disk. There is nothing to show — committing it as it stands would add nothing.",
                file.path,
              ),
          {
            title: wasCommitted ? l10n.t("Deleted") : l10n.t("Deleted before it was committed"),
            kind: "none",
          },
        );
        return;
      }
      this.showEmpty(l10n.t("{0} is empty on both sides — there are no lines to compare.", file.path), {
        title: l10n.t("Empty file"),
        kind: "none",
      });
      return;
    }
    // IDENTICAL SIDES. A rename with no edit, or a mode-only change, has two
    // equal texts — and the inline editor is built with
    // `hideUnchangedRegions`, which then collapses the entire file and renders
    // as an empty box, while Split shows two identical panes. That is exactly
    // "sometimes it doesn't show the diff on just one of the two views". Say
    // what happened instead of drawing nothing.
    //
    // NOT when the file was truncated. Then these are not the file's contents,
    // they are the first N bytes of each side — and two large files whose
    // openings match are the ordinary case, not a rename. This branch returned
    // before the truncation note below could be added, so a half-read file was
    // confidently declared "renamed, or only its file mode changed" with
    // nothing on screen saying the rest had not been looked at.
    if (file.leftText === file.rightText && file.leftText.length > 0) {
      if (file.truncated) {
        this.showEmpty(
          l10n.t(
            "{0} is too large to diff in full. The part that could be read is identical on both sides, so whatever changed is further into the file.",
            file.path,
          ),
          { title: l10n.t("Too large to diff"), kind: "none" },
        );
        return;
      }
      // …and not a rename either, if the INDEX holds something different from
      // both. That is git's `MM` with the working copy edited back to HEAD: a
      // staged change that the working tree has since undone. HEAD and the
      // working tree match, so the two panes are identical — but there is a
      // real staged change sitting between them, and calling it a rename hides
      // the one thing about this state worth knowing.
      if (file.indexText !== undefined && file.indexText !== file.leftText) {
        this.showEmpty(
          l10n.t(
            "{0} is back to its committed contents, but a different version of it is STAGED. Committing now would commit the staged version, not what is on disk.",
            file.path,
          ),
          { title: l10n.t("Staged, then undone on disk"), kind: "none" },
        );
        return;
      }
      this.showEmpty(
        l10n.t(
          "{0} has the same contents on both sides — it was renamed, or only its file mode changed.",
          file.path,
        ),
        { title: l10n.t("No line changes"), kind: "none" },
      );
      return;
    }
    this.lastFile = file;
    const mode = this.resolveMode();

    const wrap = el("div", "diffmode-wrap");
    const bar = el("div", "diffmode-bar");
    const seg = el("div", "cmp-mode diffmode-seg");
    const mkBtn = (m: DiffMode, icon: string, label: string): HTMLButtonElement => {
      const b = el("button", "cmp-mode-btn" + (mode === m ? " active" : "")) as HTMLButtonElement;
      b.append(glyph(icon), span(label));
      b.title = m === "inline" ? l10n.t("Unified diff (one column)") : l10n.t("Side-by-side diff");
      b.setAttribute("aria-pressed", String(mode === m));
      b.dataset.mode = m;
      b.addEventListener("click", () => {
        // A no-op only when there is nothing to change on EITHER side.
        //
        // It used to compare the click to the stored preference alone. After a
        // worker fallback that preference is still "inline" while the segment
        // correctly shows Split, so pressing Inline matched and returned —
        // leaving the button inert for the rest of the session with no way to
        // ask for the unified view again. Comparing only to what is rendered
        // has the mirror problem: pressing Split while Split is showing
        // BECAUSE of a fallback is a real choice, and it has to record the
        // preference and clear the note explaining a fallback you have now
        // accepted.
        if (this.renderedMode === m && localStorage.getItem(LS_DIFF_MODE) === m) return;
        try {
          localStorage.setItem(LS_DIFF_MODE, m);
        } catch {
          /* non-fatal */
        }
        // Swap the EDITOR, not the toolbar. This used to re-run showDiff, which
        // replaced the whole panel — so the button you had just pressed was
        // destroyed under your finger, taking hover, focus and the pressed
        // state with it, and the panel's Monaco instance was thrown away and
        // rebuilt even though the file had not changed.
        this.swapMode(body, m);
      });
      return b;
    };
    seg.append(
      mkBtn("inline", "list-flat", l10n.t("Inline")),
      mkBtn("split", "split-horizontal", l10n.t("Split")),
    );
    this.seg = seg;
    // The path is truncated from the LEFT (the filename is the part that
    // identifies it), which the stylesheet does with `direction: rtl`. That
    // reorders NEUTRAL characters at the edges of the string, and a leading dot
    // is neutral: ".github/workflows/ci.yml" rendered as
    // "github/workflows/ci.yml." — every dotfile path in the app naming a file
    // that does not exist. An inner LTR isolate keeps the characters in the
    // order they were written while the outer box still ellipsises on the left.
    const path = span("", "diffmode-path");
    path.appendChild(span(file.path, "diffmode-path-text"));
    path.title = file.path;
    bar.append(path, seg);
    const body = el("div", "diffmode-body");
    wrap.append(bar, body);
    this.container.replaceChildren(wrap);

    // Say it BEFORE the editor, not after: a diff that silently stops halfway
    // through a large file reads as a diff, and the reader draws conclusions
    // from the half they can see.
    if (file.truncated) {
      const note = el("div", "diff-truncated-note");
      note.append(
        glyph("warning"),
        span(l10n.t("This file is too large to diff in full — showing the first part of it.")),
      );
      wrap.insertBefore(note, body);
    }

    this.renderMode(body, file, mode);
  }

  /** Paint one mode's editor into the panel body. Owns nothing above it. */
  private renderMode(body: HTMLElement, file: FileDiff, mode: DiffMode): void {
    // A worker that already failed this session will fail again; skip the wait.
    if (mode === "inline" && workerDiffBroken) {
      this.markSegment("split");
      this.noteFallback(body);
      this.renderMode(body, file, "split");
      return;
    }
    // The single funnel every render passes through, so the toggle's guard can
    // ask what is on screen rather than what was once preferred.
    this.renderedMode = mode;
    if (mode === "split") {
      const payload: DiffInitPayload = {
        leftLabel: file.leftLabel,
        rightLabel: file.rightLabel,
        leftText: file.leftText,
        rightText: file.rightText,
        fileName: file.path,
        rightEditable: false,
      };
      const diff = new DiffView(body);
      this.diff = diff;
      diff.onToggleTick = (row, staged) => {
        void this.toggleTick(file.path, row, staged);
      };
      const nav = el("div", "cmp-mode diffmode-nav");
      const prev = this.changeButton("arrow-up", l10n.t("Previous change (Shift+F7)"), () => diff.goToPrevChange(false));
      const next = this.changeButton("arrow-down", l10n.t("Next change (F7)"), () => diff.goToNextChange(false));
      nav.append(prev, next);
      this.seg?.before(nav);
      this.changeNav = nav;
      diff.onCountsChanged = (changes) => {
        prev.disabled = next.disabled = changes === 0;
      };
      // Start where the last editor left off — a rebuild (a file switch, a
      // mode toggle) used to silently reset the whitespace setting to the
      // default, so the toggle appeared to un-toggle itself.
      diff.setRenderOptions(this.renderOpts);
      diff.render(payload);
      // Staging ticks only where staging means something: a working-tree diff
      // (HEAD on the left) that is not conflicted. A commit diff carries no
      // index text and gets none.
      diff.setStagingState(file.indexText);
      diff.goToFirstChange();
    } else {
      this.renderInline(body, file);
      if (file.indexText !== undefined) {
        this.showInlineStagingHint(body);
      }
    }
  }

  private changeButton(icon: string, label: string, jump: () => void): HTMLButtonElement {
    const button = el("button", "cmp-mode-btn") as HTMLButtonElement;
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.append(glyph(icon));
    button.addEventListener("click", jump);
    return button;
  }

  /**
   * Change diff mode in place: dispose only the editor, repaint only the body,
   * and re-mark the segment. The bar — and the button under the pointer —
   * survives.
   */
  private swapMode(body: HTMLElement, mode: DiffMode): void {
    const file = this.lastFile;
    if (!file) return;
    this.disposeEditors();
    body.replaceChildren();
    body.parentElement?.querySelector(".diff-staging-hint")?.remove();
    // A note left by an earlier fallback describes a render that no longer
    // exists — asking for a mode explicitly clears it.
    //
    // The FALLBACK note only. This used to remove `.diff-truncated-note`, which
    // was the class for both notes, so on any file over FILE_CAP_BYTES one
    // press of the toggle permanently deleted "this file is too large to diff
    // in full" — a warning about the CONTENT, still true in either mode, and
    // the only thing telling the reader the diff they are drawing conclusions
    // from stops halfway.
    body.parentElement?.querySelector(".diff-fallback-note")?.remove();
    this.markSegment(mode);
    this.renderMode(body, file, mode);
  }

  /** Paint the segment to match the view that is actually rendered. */
  private markSegment(mode: DiffMode): void {
    this.renderedMode = mode;
    for (const b of this.seg?.querySelectorAll<HTMLElement>(".cmp-mode-btn") ?? []) {
      const on = b.dataset.mode === mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    }
  }

  /**
   * Inline mode carries no ticks, and says so rather than looking broken.
   *
   * Monaco's unified view renders deleted lines as view zones with no model line
   * behind them, so nothing — glyph margin or overlay — can put a control beside
   * a pure deletion there. Inline is the reading mode; Split is the staging one.
   */
  private showInlineStagingHint(body: HTMLElement): void {
    const hint = el("div", "diff-staging-hint");
    hint.append(glyph("info"), span(l10n.t("Switch to Split to stage individual changes")));
    body.parentElement?.insertBefore(hint, body);
  }

  /** Round-trips one tick to git, then repaints from the index git reports. */
  private async toggleTick(path: string, row: TickRow, staged: boolean): Promise<void> {
    const view = this.diff;
    if (!view) return;
    // Locked while in flight so a double click cannot stage twice.
    view.setTicksBusy(true);
    try {
      const r = await host.invoke("blocks:set", {
        path,
        block: {
          head: { start: row.block.leftSpan.start, end: row.block.leftSpan.endExclusive },
          working: { start: row.block.rightSpan.start, end: row.block.rightSpan.endExclusive },
          state: row.state,
        },
        staged,
      });
      if (!r.ok) {
        toast(r.message ?? l10n.t("Could not stage that change."), r.expected ? "info" : "error");
        this.onStagingChanged?.();
        return;
      }
      // Repaint from what git now holds, never from an optimistic guess.
      view.setStagingState(r.indexText ?? "");
      this.onStagingChanged?.();
    } finally {
      view.setTicksBusy(false);
    }
  }

  /**
   * Unified diff via Monaco's native diff editor (renderSideBySide: false).
   *
   * This mode has a dependency the Split mode does not: Monaco computes its
   * diff in the EDITOR WEB WORKER, asynchronously. The editor mounts and paints
   * the modified text immediately, and if the worker is missing, cold, crashed,
   * or answering for a model that has since been disposed, the diff never
   * arrives and you are left looking at a plain file with no changes marked —
   * or, for a deleted file, at nothing at all. Every error that path produces
   * is swallowed as worker noise, so the surface simply looks broken.
   *
   * Split has no such failure mode: it computes in-process. So inline waits a
   * moment for the worker, and if the diff has not been computed by then it
   * falls back to Split, which cannot fail this way, and says why.
   */
  private renderInline(body: HTMLElement, file: FileDiff): void {
    const language = languageForFile(file.path);
    const original = monaco.editor.createModel(file.leftText, language);
    const modified = monaco.editor.createModel(file.rightText, language);
    this.inlineModels = [original, modified];
    this.inline = monaco.editor.createDiffEditor(body, {
      theme: ensureNativeTheme(),
      ...nativeFontOptions(),
      // Monaco's textarea, like every editor in the app (the Split diff and
      // the merge panes use it for the clipboard, #84). On Chromium's
      // EditContext the focused element is a plain DIV, which no "is the user
      // typing?" guard recognises: ← in this diff went Back off the page and
      // ? opened the cheat sheet, while the Split view kept them.
      editContext: false,
      renderSideBySide: false,
      // The SAME whitespace rule the split view uses. Monaco defaults
      // `ignoreTrimWhitespace` to TRUE; the engine's `buildDiffModel` maps our
      // default `whitespace: "none"` to FALSE. So a trailing-whitespace-only
      // change showed in Split and vanished in Inline — the same file, the same
      // click, one view showing a diff and the other showing none.
      //
      // The toggle sends "trailing", never "all", for the same reason. Under
      // "all" the engine normalizes internal whitespace runs before diffing,
      // and Monaco has no equivalent — its only whitespace option is this flag.
      // So "all" made the two views disagree again, the other way round: Split
      // called `a  b` → `a b` unchanged while Inline drew it as a change. Both
      // sides now run the same vscode-diff computer with the same flag set.
      ignoreTrimWhitespace: ignoreTrimWhitespaceFor(this.renderOpts.whitespace),
      readOnly: true,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderLineHighlight: "none",
      folding: false,
      stickyScroll: { enabled: false },
      hideUnchangedRegions: { enabled: true },
      renderOverviewRuler: false,
      diffWordWrap: "off",
      lineNumbersMinChars: 3,
    });
    this.inline.setModel({ original, modified });

    // Did the worker actually answer? `onDidUpdateDiff` fires once the
    // computation lands; `getLineChanges()` is null until it does.
    const editor = this.inline;
    let answered = false;
    const sub = editor.onDidUpdateDiff(() => {
      answered = true;
      sub.dispose();
      window.clearTimeout(this.inlineWatchdog);
    });
    this.inlineWatchdog = window.setTimeout(() => {
      sub.dispose();
      // Identical texts legitimately produce no changes — and `showDiff`
      // already refused that case above, so reaching here with a diff still
      // uncomputed means the worker did not answer.
      if (answered || this.inline !== editor) return;
      if (editor.getLineChanges()) return;
      this.fallBackToSplit(body, file);
    }, INLINE_WORKER_GRACE_MS);
  }

  /**
   * The inline editor never got its diff. Render the Split view instead, which
   * computes in-process, and say so — quietly, once, above the diff.
   */
  private fallBackToSplit(body: HTMLElement, file: FileDiff): void {
    this.disposeEditors();
    body.replaceChildren();
    // "Switch to Split to stage individual changes" — which is what is about to
    // be rendered. swapMode has always cleared this; the fallback did not, so
    // the surface flipped to Split and went on telling you to switch to Split.
    body.parentElement?.querySelector(".diff-staging-hint")?.remove();
    workerDiffBroken = true;
    this.noteFallback(body);
    // Mark the segment to match what is ON SCREEN. The stored preference is
    // deliberately left alone: it is still what you asked for, and it comes
    // back the next time the window starts with a working worker.
    this.markSegment("split");
    this.renderMode(body, file, "split");
  }

  /** One line above the diff saying which view this actually is, and why. */
  private noteFallback(body: HTMLElement): void {
    if (body.parentElement?.querySelector(".diff-fallback-note")) return;
    // Its OWN class. Sharing one with the truncation note also meant that on a
    // truncated file this early return fired against the wrong note and the
    // fallback said nothing at all.
    const note = el("div", "diff-truncated-note diff-fallback-note");
    note.append(
      glyph("warning"),
      span(l10n.t("Showing this diff side by side — the unified view didn't come back.")),
    );
    body.parentElement?.insertBefore(note, body);
  }

  /**
   * Opens a conflicted file in the SHARED merge shell — the same toolbar,
   * operation strip, no-text panel and bottom bar the extension and Merge
   * Studio mount — wired to the main process by DesktopMergeAdapter.
   *
   * This replaces the desktop's own three-button bar ("Take ours / Take theirs
   * / Mark resolved"), which offered different moves, different words and a
   * different Apply rule from the other two products for the same conflict:
   * a hard gate where they confirm, stage labels where they name the branches,
   * and no way to continue or cancel the operation from the file.
   *
   * Auto-applying the non-conflicting changes is Settings ▸ Merge's
   * `autoApplyNonConflicting`, OFF by default; it used to be unconditional.
   */
  showConflict(model: ConflictModel, handlers: ConflictHandlers = {}): void {
    // The SAME conflict, asked again (the Changes view repaints on every
    // watcher tick and reopens the file it had open): keep the live shell.
    // Rebuilding it threw away the merge in progress and every confirm on
    // screen — Abort's, Continue's "drop the emptied commit?", Apply's — the
    // moment anything on disk moved (memory: refresh-closing-dialogs).
    const sig = conflictSignature(model);
    this.conflictHandlers = handlers;
    if (this.shell && this.shownConflict === sig) {
      // The file is back to the text the editor opened with (a formatter
      // undone, a checkout of the same content): nothing left to say.
      this.clearDiskNotice();
      return;
    }
    // The SAME conflict at the same stop, and only the file's own text moved:
    // it was written from outside while the editor was open. Rebuilding here
    // threw away every accept and edit not applied yet, without a word, on
    // the watcher's next tick. The editor and its work stay; the merge bar
    // says what happened and asks what to do about it.
    if (this.shell && this.shownStop === conflictStop(model)) {
      this.fileChangedOnDisk(model);
      return;
    }
    this.mountConflict(model, !!handlers.focusOnMount);
  }

  /** Build the merge editor for `model`, replacing whatever the panel shows. */
  private mountConflict(model: ConflictModel, focusOnMount: boolean): void {
    this.teardown();
    this.shownConflict = conflictSignature(model);
    this.shownStop = conflictStop(model);
    const gen = ++this.mountGen;

    const wrap = el("div", "merge-wrap");
    // The path, as the diff view shows it. The extension names the file on its
    // editor tab; a pane in the middle of the Changes view has no tab.
    const bar = el("div", "merge-bar");
    this.mergeBar = bar;
    const title = el("div", "merge-bar-title");
    const path = span("", "merge-bar-path");
    path.appendChild(span(model.path, "merge-bar-path-text"));
    path.title = model.path;
    title.append(glyph("git-merge"), path);
    bar.append(title);
    // A file resolved before the editor opened (by hand, or by git rerere) is
    // said in the merge shell itself: the Result starts from that resolution
    // (POLISH A1.2), and the shell's strip says so, the same in every host.
    const surface = el("div", "merge-surface");
    wrap.append(bar, surface);
    this.container.replaceChildren(wrap);

    void Promise.all([
      loadMergeSettings(host.invoke),
      // A submodule's panel names its two commits; the model has none.
      submoduleCommits(host.invoke, model),
    ]).then(([settings, commits]) => {
      if (gen !== this.mountGen) return;
      let shell: MergeShell | undefined;
      const adapter = new DesktopMergeAdapter(model, {
        invoke: host.invoke,
        deliver: (message) => shell?.handle(message),
        // Read through the panel: a repaint that keeps this shell hands it the
        // new view's handlers.
        onResolved: () => this.conflictHandlers.onResolved?.(),
        onExit: () => this.conflictHandlers.onExit?.(),
        onOperationChanged: (outcome) => this.conflictHandlers.onOperationChanged?.(outcome),
        undoable: didUndoable,
        notify: (message, kind, action) => toast(message, kind, action ? 8000 : undefined, action),
        // Asked mid-merge: a watcher refresh must not answer it (memory:
        // refresh-closing-dialogs).
        confirm: (spec) => confirmDialog({ ...spec, holdWhile: whileSameRepo() }),
      });
      shell = new MergeShell(surface, mergePayload(model, settings, commits), {
        adapter,
        createView: (container) => new MergeView(container),
        // Outside the merge surface ⌘Z is the app's own undo; inside it, the
        // shell takes it (and undo.ts routes the Edit menu's copy here).
        windowUndoKeys: false,
      });
      this.shell = shell;
      const live = shell;
      this.unregisterMergeUndo = registerMergeHistory({
        root: live.element,
        undo: () => live.undo(),
        redo: () => live.redo(),
      });
      // The surface has no height until the flex layout settles. A frame is
      // not guaranteed (an occluded window, a headless run), so measure now
      // and once more on a timer.
      live.layout();
      window.setTimeout(() => {
        if (this.shell === live) live.layout();
      }, 60);
      // Only if the keyboard is still nowhere: a user who has moved on while
      // the editor loaded keeps their place.
      const active = document.activeElement;
      if (focusOnMount && (!active || active === document.body)) live.focus();
    });
  }

  /**
   * Say, in the merge bar, that the open file changed on disk — once per
   * version of it — and offer the two answers: Reload from disk (start over
   * from the file as it is now, discarding the editor's work after a
   * confirm) or Keep my merge (carry on; Apply re-reads the file and asks
   * before replacing it, DesktopMergeAdapter.overwriteRefusal).
   */
  private fileChangedOnDisk(model: ConflictModel): void {
    // The same text again (every watcher tick re-reads the file): already
    // said, and possibly already answered.
    if (this.disk && this.disk.model.result === model.result) {
      this.disk.model = model;
      return;
    }
    // New, or changed AGAIN after a Keep: that answer was about other text.
    this.disk = { model, kept: false, el: this.disk?.el };
    this.renderDiskNotice();
  }

  private renderDiskNotice(): void {
    const disk = this.disk;
    const bar = this.mergeBar;
    if (!disk || !bar) return;
    const name = baseName(disk.model.path);
    const box = el("div", "merge-disk");
    if (disk.kept) {
      box.classList.add("is-kept");
      box.setAttribute("role", "status");
      box.append(
        glyph("info"),
        span(
          l10n.t("{0} changed on disk. Your merge is kept: Apply asks before replacing the file.", name),
          "merge-disk-text",
        ),
      );
    } else {
      // Asked, not announced in passing: the user owes it an answer before the
      // work in the editor and the file on disk can agree again.
      box.setAttribute("role", "alert");
      const actions = el("div", "merge-disk-actions");
      const reload = el("button", "mini-btn") as HTMLButtonElement;
      reload.type = "button";
      reload.append(glyph("refresh"), span(l10n.t("Reload from disk")));
      reload.title = l10n.t(
        "Open {0} again as it is on disk now. The work in this editor is discarded (you are asked first).",
        name,
      );
      reload.addEventListener("click", () => void this.reloadFromDisk());
      const keep = el("button", "mini-btn") as HTMLButtonElement;
      keep.type = "button";
      keep.append(span(l10n.t("Keep my merge")));
      keep.title = l10n.t("Carry on with the merge here. Apply asks before replacing what is on disk.");
      keep.addEventListener("click", () => this.keepMyMerge());
      actions.append(reload, keep);
      box.append(
        glyph("warning"),
        span(l10n.t("{0} changed on disk while the merge editor was open.", name), "merge-disk-text"),
        actions,
      );
    }
    if (disk.el?.isConnected) disk.el.replaceWith(box);
    else bar.append(box);
    disk.el = box;
    bar.classList.add("has-disk");
  }

  /** Keep my merge: the question is answered; the bar keeps one quiet line. */
  private keepMyMerge(): void {
    if (!this.disk) return;
    const hadKeyboard = !!this.disk.el?.contains(document.activeElement);
    this.disk.kept = true;
    this.renderDiskNotice();
    // The button that had the keyboard is gone: hand it back to the editor.
    if (hadKeyboard || document.activeElement === document.body) this.shell?.focus();
  }

  /**
   * Reload from disk: start the merge over from the file as it is now. With
   * work in the editor that is not applied yet, that throws it away — so it
   * asks first, and the question outlives the watcher's refresh.
   */
  private async reloadFromDisk(): Promise<void> {
    const live = this.shell;
    const disk = this.disk;
    if (!live || !disk) return;
    if (live.view?.canUndo()) {
      const name = baseName(disk.model.path);
      const ok = await confirmDialog({
        title: l10n.t("Reload {0} from disk?", name),
        message: l10n.t(
          "The work in the merge editor that is not applied yet is discarded, and {0} opens again from the file as it is on disk now.",
          name,
        ),
        confirmLabel: l10n.t("Discard and reload"),
        danger: true,
        holdWhile: whileSameRepo(),
      });
      if (!ok) return;
    }
    // Asked while something else moved on (the file resolved, another opened).
    if (this.shell !== live || !this.disk) return;
    // The newest version seen — it may have changed again while asking.
    this.mountConflict(this.disk.model, true);
  }

  private clearDiskNotice(): void {
    this.disk?.el?.remove();
    this.disk = undefined;
    this.mergeBar?.classList.remove("has-disk");
  }

  /** The 1-based line numbers currently selected in the working (right) editor —
   *  for line/hunk staging. Returns null when no real diff/selection is present.
   *
   *  ALL selections, not just the primary one: Monaco supports multi-cursor, and
   *  reading getSelection() staged the first range and dropped the rest. */
  /** Is a line-by-line diff editor actually mounted?
   *
   *  The same condition `getSelectedLines` tests, exposed so the toolbar can be
   *  set from it. "Stage lines" and the whitespace toggle were enabled by
   *  SELECTING A ROW, before the diff had even been asked for — so over a
   *  binary, a conflict, a truncated file or a failed read they stayed lit over
   *  a pane with no editor in it, and answered a click with "select some lines
   *  first": advice you cannot follow, about a control that could never work
   *  here. */
  hasLineEditor(): boolean {
    return !!(this.diff?.right ?? this.inline?.getModifiedEditor());
  }

  getSelectedLines(): number[] | null {
    // Both modes, not just split. `this.diff` is undefined in inline mode, and
    // inline is the DEFAULT below 1000px of surface width — so on a narrow
    // window "Stage lines" was reading from an editor that did not exist and
    // reporting "select some lines first" over a live selection.
    const ed = this.diff?.right ?? this.inline?.getModifiedEditor();
    if (!ed) return null;
    return selectedLineNumbers(ed.getSelections(), documentEndOf(ed));
  }

  /** The line edges the selection reaches (see selectedBoundaries), 1-based. */
  getSelectedBoundaries(): number[] | null {
    const ed = this.diff?.right ?? this.inline?.getModifiedEditor();
    if (!ed) return null;
    return selectedBoundaries(ed.getSelections(), documentEndOf(ed));
  }

  /**
   * Re-run the diff with new whitespace / granularity options.
   *
   * BOTH surfaces. This reached only the split view, so the app's own
   * whitespace toggle silently did nothing in unified mode — and the two modes
   * then disagreed about what counted as a change.
   */
  setRenderOptions(opts: { whitespace?: "none" | "trailing"; showInner?: boolean }): void {
    this.renderOpts = { ...this.renderOpts, ...opts };
    this.diff?.setRenderOptions(opts);
    if (this.inline && opts.whitespace !== undefined) {
      this.inline.updateOptions({ ignoreTrimWhitespace: ignoreTrimWhitespaceFor(opts.whitespace) });
    }
  }

  /**
   * The placeholder this panel shows when there is no diff on screen.
   *
   * It used to be one line of grey text under the same compare icon whatever
   * the reason was — "select a file", "there is no diff", and "the request
   * failed" all looked identical, so a failure read as an instruction. It now
   * takes a title and picks its icon from the KIND of nothing it is showing.
   */
  showEmpty(
    text: string,
    opts: {
      title?: string;
      kind?: "waiting" | "none" | "error";
      /** Buttons under the explanation. */
      actions?: Array<{ label: string; icon?: string; primary?: boolean; onClick: () => void }>;
      /** Names this content, so a repaint can ask whether it is still what is shown (`shows`). */
      tag?: string;
    } = {},
  ): void {
    this.teardown();
    this.shownTag = opts.tag;
    const kind = opts.kind ?? "waiting";
    const icon = kind === "error" ? "warning" : kind === "none" ? "check-all" : "git-compare";
    const title =
      opts.title ??
      (kind === "error"
        ? l10n.t("Couldn't load this diff")
        : kind === "none"
          ? l10n.t("No changes")
          : l10n.t("Nothing selected"));
    const empty = document.createElement("div");
    empty.className = `diff-empty list-empty is-${kind}`;
    const badge = document.createElement("div");
    badge.className = "list-empty-badge";
    badge.innerHTML = `<span class="glyph codicon codicon-${icon}"></span>`;
    const h = document.createElement("div");
    h.className = "list-empty-title";
    h.textContent = title;
    const t = document.createElement("div");
    t.className = "list-empty-desc";
    t.textContent = text;
    empty.append(badge, h, t);
    if (opts.actions?.length) {
      const row = el("div", "diff-empty-actions");
      for (const a of opts.actions) {
        const b = el("button", a.primary ? "btn btn-primary mini-btn" : "mini-btn") as HTMLButtonElement;
        if (a.icon) b.appendChild(glyph(a.icon));
        b.appendChild(span(a.label));
        b.addEventListener("click", a.onClick);
        row.appendChild(b);
      }
      empty.appendChild(row);
    }
    this.container.replaceChildren(empty);
  }

  /**
   * Hand the surface to another component (the conflicts dashboard): tear
   * down whatever editor was here and return an empty host element for it.
   */
  showHost(className: string): HTMLElement {
    this.teardown();
    const hostEl = el("div", className);
    this.container.replaceChildren(hostEl);
    this.shownTag = `host:${className}`;
    return hostEl;
  }

  /**
   * Re-measure the editors after the container changes size for a reason no
   * observer will see (a resizer drag, a pane collapsing).
   *
   * Both surfaces do keep themselves laid out — DiffView watches its container,
   * the inline editor uses automaticLayout — but a host that resizes on a
   * pointer drag wants the new width THIS frame, not on the observer's.
   */
  layout(): void {
    this.diff?.layout?.();
    this.inline?.layout();
    this.shell?.layout();
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener(DIFF_DEFAULTS_CHANGED, this.followDefaults);
    this.teardown();
  }

  /** Dispose every editor and model this panel owns, keeping the DOM. */
  private disposeEditors(): void {
    window.clearTimeout(this.inlineWatchdog);
    this.inlineWatchdog = undefined;
    this.diff?.dispose();
    this.diff = undefined;
    this.changeNav?.remove();
    this.changeNav = undefined;
    this.mountGen++;
    this.unregisterMergeUndo?.();
    this.unregisterMergeUndo = undefined;
    this.shell?.dispose();
    this.shell = undefined;
    this.inline?.dispose();
    this.inline = undefined;
    // Monaco models are not owned by the editor that used them: leaving these
    // behind on every rebuild leaked one pair of models per diff shown.
    for (const m of this.inlineModels) m.dispose();
    this.inlineModels = [];
  }

  private teardown(): void {
    this.disposeEditors();
    this.shownTag = undefined;
    this.shownConflict = undefined;
    this.shownStop = undefined;
    this.mergeBar = undefined;
    this.disk = undefined;
    this.container.replaceChildren();
  }
}

/** The file name as a sentence names it. */
function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

/** The end of an editor's document (its last line and that line's max column), when it has one. */
function documentEndOf(ed: monaco.editor.ICodeEditor): { lineNumber: number; column: number } | undefined {
  const model = ed.getModel();
  if (!model) return undefined;
  const last = model.getLineCount();
  return { lineNumber: last, column: model.getLineMaxColumn(last) };
}
