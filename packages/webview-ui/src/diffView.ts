import * as monaco from "monaco-editor";
import type { DiffInitPayload } from "@gitstudio/host-bridge/protocol";
import type { DiffBlock, DiffModel } from "@gitstudio/engine/types";
import { buildDiffModel } from "@gitstudio/engine/diffModel";
import type { WhitespaceMode } from "@gitstudio/engine/lineDiff";
import { detectEol, splitLines } from "@gitstudio/engine/lineDiff";
import { languageForFile } from "./language";
import { ensureNativeTheme, nativeFontOptions } from "./theme";
import { DiffDecorationManager } from "./decorations";
import { chevronDoubleRight, iconElement, lockIcon } from "./icons";
import { computeDiffAlignment, type Spacer } from "@gitstudio/engine/alignment";
import { DiffRibbonOverlay, lineTopY, scheduleFrame } from "./ribbons";
import { lineDocOf, planLineWrite } from "./lineEdits";
import { LARGE_FILE_LINE_THRESHOLD } from "./limits";
import { StageTickLayer, type TickRow } from "./stageTicks";
import { deriveTickStates } from "./tickState";
import * as l10n from "@vscode/l10n";

type Editor = monaco.editor.IStandaloneCodeEditor;

/**
 * The line ending a text mostly uses, as a Monaco model's; undefined when it
 * has no line break (nothing to keep) or only bare CRs (no model has those).
 */
function eolSequence(text: string): monaco.editor.EndOfLineSequence | undefined {
  const eol = detectEol(text);
  return eol === "CRLF"
    ? monaco.editor.EndOfLineSequence.CRLF
    : eol === "LF"
      ? monaco.editor.EndOfLineSequence.LF
      : undefined;
}

/** Numbers each DiffView's keybinding scope (installNavigationKeys). */
let diffViewSerial = 0;

/** Pixel height of the transfer action drawn in the gutter strip. */
const ACTION_ROW_HEIGHT = 16;

/** Debounce for re-running the diff while the right pane is being edited. */
const REDIFF_DELAY_MS = 200;

const SHARED_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  // Monaco's classic textarea, not Chromium's EditContext: the right pane is
  // editable, and VS Code delivers Cut / Paste to a webview as execCommand,
  // which an EditContext element ignores — see SHARED_OPTIONS in mergeView.ts.
  editContext: false,
  // Paste as plain text, there and then. Monaco's "paste as" path (a widget
  // to pick a paste format) applies the text later, from a promise, which no
  // one here needs and which raced every check of what a paste did.
  pasteAs: { enabled: false },
  automaticLayout: false,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderLineHighlight: "none",
  fontLigatures: false,
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
  scrollbar: { useShadows: false, vertical: "auto", horizontal: "auto" },
  lineNumbersMinChars: 3,
  lineDecorationsWidth: 6,
  folding: false,
  glyphMargin: false,
  wordWrap: "off",
  fixedOverflowWidgets: true,
  stickyScroll: { enabled: false },
  // Lockstep with the gutter overlay — see SHARED_OPTIONS in mergeView.ts.
  smoothScrolling: false,
};

export interface DiffRenderOptions {
  whitespace: WhitespaceMode;
  showInner: boolean;
}

/**
 * Two-pane JetBrains-style diff surface: Left (original, read-only), one
 * gutter strip with flat connector bands + transfer arrows, Right (modified;
 * editable when the payload allows).
 *
 * The diff is LIVE, like IntelliJ's: edits in the right pane (and refreshed
 * payloads pushed by the host when the backing documents change) re-run the
 * diff against the editors' current text, so highlights, bands, and buttons
 * never go stale.
 */
export class DiffView {
  private editors: Editor[] = [];
  private resizeObserver?: ResizeObserver;
  private themeObserver?: MutationObserver;
  private decorations?: DiffDecorationManager;
  private ribbons?: DiffRibbonOverlay;
  private zoneIds = new Map<Editor, string[]>();
  private viewSubs: monaco.IDisposable[] = [];
  private syncingScroll = false;
  private rediffTimer = 0;
  /** Cancels the pending button-layer repaint (see scheduleButtons). */
  private cancelButtons?: () => void;
  /** F7 is registered once per view, scoped to its editors (installNavigationKeys). */
  private navKeysInstalled = false;
  private readonly keyScope = `gsDiffView${++diffViewSerial}`;
  private revealFirstOnLayout = false;
  private revealedBlock?: DiffBlock;
  /** Timestamp of the last local right-pane edit (typing / transfer). */
  private lastLocalEdit = 0;
  /** Guards the content listener while WE write external text into a pane. */
  private applyingExternal = false;

  private gutter?: HTMLElement;
  private buttonLayer?: HTMLElement;
  /** The staging ticks, built only in staging mode. */
  private tickLayer?: StageTickLayer;
  /** The index text the ticks are derived against; undefined = not staging. */
  private indexText?: string;

  private leftLines: string[] = [];
  private payload?: DiffInitPayload;
  private renderOptions: DiffRenderOptions = {
    whitespace: "none",
    showInner: true,
  };
  private largeFile = false;

  public left?: Editor;
  public right?: Editor;
  public model?: DiffModel;

  /** Notified whenever the right (editable) document content changes. */
  public onRightChanged?: () => void;
  /** Notified when the large-file fallback kicks in (line-level only). */
  public onLargeFile?: (large: boolean) => void;
  /** Notified after every (re)diff with the current change count. */
  public onCountsChanged?: (changes: number) => void;
  /**
   * Staging mode: the left pane is HEAD and the right the working tree, and the
   * centre gutter carries a tick per change instead of transfer arrows.
   *
   * The two cannot coexist. In staging mode "replace with the left side" would
   * mean "throw this change away, including the part you already staged" sitting
   * two pixels from a control that stages it — so the arrows are suppressed.
   */
  public staging = false;
  /** Notified when a tick is toggled. The host performs the git write. */
  public onToggleTick?: (row: TickRow, staged: boolean) => void;

  constructor(private readonly container: HTMLElement) {}

  /**
   * Initial render builds the editors; subsequent renders for the same pane
   * pair update the text in place (preserving scroll, cursor, and undo) and
   * re-diff, so host-pushed refreshes don't flash or reset the view.
   */
  public render(payload: DiffInitPayload): void {
    const samePanes =
      this.left &&
      this.right &&
      this.payload &&
      this.payload.fileName === payload.fileName &&
      this.payload.leftLabel === payload.leftLabel &&
      this.payload.rightLabel === payload.rightLabel &&
      this.payload.rightEditable === payload.rightEditable;

    this.payload = payload;
    if (!samePanes) {
      this.build();
      return;
    }
    this.setEditorText(this.left!, payload.leftText);
    // Never clobber in-flight typing: right after a local edit (or while the
    // right editor is focused), a differing external text is either our own
    // sync echo (identical, a no-op) or older than what the user has — the
    // outgoing sync reconciles the backing document to the webview shortly.
    const recentlyEdited = Date.now() - this.lastLocalEdit < 1000;
    if (
      this.getRightText() === payload.rightText ||
      (!this.right!.hasTextFocus() && !recentlyEdited)
    ) {
      this.setEditorText(this.right!, payload.rightText);
    }
    this.refreshDiff();
  }

  /** Re-runs the diff with new whitespace / granularity options. */
  public setRenderOptions(options: Partial<DiffRenderOptions>): void {
    this.renderOptions = { ...this.renderOptions, ...options };
    if (this.left && this.right) {
      this.refreshDiff();
    } else if (this.payload) {
      this.build();
    }
  }

  private build(): void {
    const payload = this.payload;
    if (!payload) {
      return;
    }
    this.dispose();

    const language = languageForFile(payload.fileName);
    const theme = ensureNativeTheme();
    const font = nativeFontOptions();

    const grid = document.createElement("div");
    grid.className = "jb-diff-grid";
    this.container.replaceChildren(grid);

    const leftBody = this.addPane(grid, 1, payload.leftLabel, true);
    this.gutter = this.addGutter(grid, 2);
    const rightBody = this.addPane(
      grid,
      3,
      payload.rightLabel,
      !payload.rightEditable,
    );

    this.left = monaco.editor.create(leftBody, {
      ...SHARED_OPTIONS,
      ...font,
      theme,
      language,
      value: payload.leftText,
      readOnly: true,
      domReadOnly: true,
      scrollbar: { useShadows: false, vertical: "hidden", horizontal: "auto" },
    });
    this.right = monaco.editor.create(rightBody, {
      ...SHARED_OPTIONS,
      ...font,
      theme,
      language,
      value: payload.rightText,
      readOnly: !payload.rightEditable,
      domReadOnly: !payload.rightEditable,
      // IntelliJ's "error stripe": colored change marks beside the scrollbar.
      overviewRulerLanes: 1,
      overviewRulerBorder: false,
    });
    this.editors = [this.left, this.right];

    this.decorations = new DiffDecorationManager({
      left: this.left,
      right: this.right,
    });
    this.buttonLayer = this.addButtonLayer(this.gutter);
    this.ribbons = new DiffRibbonOverlay(
      this.gutter,
      { left: this.left, right: this.right },
      () => this.model,
    );

    this.installViewListeners();
    this.installNavigationKeys();
    this.installSyncScroll();
    this.observeResize();
    this.observeTheme();

    this.refreshDiff();
  }

  // --- live re-diff ---

  private scheduleRediff(): void {
    if (this.rediffTimer) {
      window.clearTimeout(this.rediffTimer);
    }
    this.rediffTimer = window.setTimeout(() => {
      this.rediffTimer = 0;
      this.refreshDiff();
    }, REDIFF_DELAY_MS);
  }

  /**
   * Recomputes the diff from the editors' CURRENT text and reapplies all
   * derived rendering (decorations, alignment spacers, bands, buttons).
   */
  private refreshDiff(): void {
    if (!this.left || !this.right) {
      return;
    }
    if (this.rediffTimer) {
      window.clearTimeout(this.rediffTimer);
      this.rediffTimer = 0;
    }
    const leftText = this.left.getModel()?.getValue() ?? "";
    const rightText = this.right.getModel()?.getValue() ?? "";
    this.leftLines = splitLines(leftText);

    const totalLines = this.leftLines.length + splitLines(rightText).length;
    this.largeFile = totalLines > LARGE_FILE_LINE_THRESHOLD;
    this.onLargeFile?.(this.largeFile);

    this.model = buildDiffModel(leftText, rightText, {
      whitespace: this.renderOptions.whitespace,
      // A large file draws no word ranges, so none are computed either.
      innerLineBudget: this.largeFile ? 0 : undefined,
    });
    this.revealedBlock = undefined;
    this.installAlignment(this.model);
    this.decorations?.apply(this.model, {
      showInner: this.renderOptions.showInner && !this.largeFile,
    });
    this.ribbons?.scheduleDraw();
    this.refreshTicks(leftText, rightText);
    this.rebuildButtons();
    this.onCountsChanged?.(this.model.blocks.length);
  }

  /** Full-range in-place replacement that survives readOnly and keeps undo. */
  private setEditorText(editor: Editor, text: string): void {
    const model = editor.getModel();
    if (!model || model.getValue() === text) {
      return;
    }
    const lastLine = model.getLineCount();
    this.applyingExternal = true;
    try {
      // The text's own line ending, not the one the model was made with: an
      // edit takes the model's, and a model made from text with no line break
      // has the PLATFORM's (CRLF on Windows), so a file that was empty when
      // the diff opened and gained lines outside it came back CRLF. Pushed,
      // so it is undone with the text in one step.
      const eol = eolSequence(text);
      if (eol !== undefined && eol !== model.getEndOfLineSequence()) {
        model.pushEOL(eol);
      }
      model.pushEditOperations(
        [],
        [
          {
            range: new monaco.Range(1, 1, lastLine, model.getLineMaxColumn(lastLine)),
            text,
          },
        ],
        () => null,
      );
    } finally {
      this.applyingExternal = false;
    }
  }

  /**
   * F7 / Shift+F7. Monaco's addCommand registers into a PAGE-GLOBAL
   * keybinding service with no disposable, so — as in the merge view — the
   * rules are registered once per view (build() runs on every re-render, and
   * each run used to add two more), and scoped by a context key only this
   * view's editors carry: unscoped, F7 in any other Monaco editor on the page
   * moved this diff.
   */
  private installNavigationKeys(): void {
    for (const editor of this.editors) {
      editor.createContextKey(this.keyScope, true);
    }
    if (this.navKeysInstalled) {
      return;
    }
    this.navKeysInstalled = true;
    for (const editor of this.editors) {
      editor.addCommand(monaco.KeyCode.F7, () => this.goToNextChange(), this.keyScope);
      editor.addCommand(
        monaco.KeyMod.Shift | monaco.KeyCode.F7,
        () => this.goToPrevChange(),
        this.keyScope,
      );
    }
  }

  // --- layout helpers ---

  private addPane(
    grid: HTMLElement,
    column: number,
    titleText: string,
    locked: boolean,
  ): HTMLElement {
    const title = document.createElement("div");
    title.className = "jb-pane-title";
    title.style.gridColumn = String(column);
    title.style.gridRow = "1";
    title.title = titleText;
    if (locked) {
      title.appendChild(iconElement(lockIcon, "jb-svg jb-lock"));
    }
    const label = document.createElement("span");
    label.className = "jb-pane-label";
    label.textContent = titleText;
    title.appendChild(label);

    const body = document.createElement("div");
    body.className = "jb-pane-body";
    body.style.gridColumn = String(column);
    body.style.gridRow = "2";

    grid.append(title, body);
    return body;
  }

  private addGutter(grid: HTMLElement, column: number): HTMLElement {
    const gutter = document.createElement("div");
    // jb-gutter-a anchors the transfer arrows against the left pane, like
    // IntelliJ's diff gutter.
    gutter.className = "jb-gutter jb-gutter-a";
    gutter.style.gridColumn = String(column);
    gutter.style.gridRow = "2";
    grid.append(gutter);
    return gutter;
  }

  private addButtonLayer(gutter: HTMLElement): HTMLElement {
    const layer = document.createElement("div");
    layer.className = "jb-button-layer";
    gutter.appendChild(layer);
    return layer;
  }

  // --- transfer arrows (copy left change into the editable right pane) ---

  /**
   * Coalesces button-layer rebuilds to one per frame — racing the frame with
   * a timer (scheduleFrame), like the merge view's overlays: an occluded
   * window or a headless run is served no frames, and the arrows never came.
   */
  private scheduleButtons(): void {
    if (this.cancelButtons) {
      return;
    }
    this.cancelButtons = scheduleFrame(() => {
      this.cancelButtons = undefined;
      this.rebuildButtons();
    });
  }

  private rebuildButtons(): void {
    if (!this.model || !this.left || !this.buttonLayer) {
      return;
    }
    if (this.staging) {
      // Ticks own the gutter in staging mode; the transfer arrows are not drawn
      // at all rather than being drawn and ignored.
      this.tickLayer?.render();
      return;
    }
    this.buttonLayer.replaceChildren();
    if (!this.payload?.rightEditable) {
      return;
    }

    const height = this.gutter?.clientHeight ?? 0;
    const lineHeight = this.left.getOption(monaco.editor.EditorOption.lineHeight);
    const centerOffset = Math.max(0, (lineHeight - ACTION_ROW_HEIGHT) / 2);

    for (const block of this.model.blocks) {
      // lineTopY: a point after an unterminated last line is its bottom edge.
      const y = lineTopY(this.left, block.leftSpan.start, lineHeight);
      if (y < -24 || y > height + 24) {
        continue;
      }
      this.buttonLayer.appendChild(this.makeTransfer(block, y + centerOffset));
    }
  }

  // --- staging ticks (one tri-state checkbox per change) ---

  /**
   * Enters (or refreshes) staging mode with the index text the ticks describe.
   *
   * Pass `undefined` to leave staging mode. Nothing is recomputed here beyond
   * the tick states; the diff itself is HEAD-vs-working either way.
   */
  public setStagingState(indexText: string | undefined): void {
    this.indexText = indexText;
    this.staging = indexText !== undefined;
    this.gutter?.classList.toggle("jb-gutter-staging", this.staging);
    if (!this.staging) {
      this.tickLayer?.dispose();
      this.tickLayer = undefined;
    }
    const leftText = this.left?.getModel()?.getValue() ?? "";
    const rightText = this.right?.getModel()?.getValue() ?? "";
    this.refreshTicks(leftText, rightText);
    this.rebuildButtons();
  }

  /** Blocks tick input while a stage/unstage round trip is outstanding. */
  public setTicksBusy(busy: boolean): void {
    this.tickLayer?.setBusy(busy);
    this.rebuildButtons();
  }

  /**
   * Recomputes the tick set from the current texts.
   *
   * Ticks are DERIVED state, recomputed on every diff rather than held and
   * mutated, so there is no tick lifecycle that can drift out of step with the
   * file — the class of bug this codebase keeps hitting. A large file gets no
   * ticks at all, matching the existing inner-diff cutoff.
   */
  private refreshTicks(leftText: string, rightText: string): void {
    if (!this.staging || this.indexText === undefined || !this.model) {
      return;
    }
    if (this.largeFile) {
      this.tickLayer?.setRows([]);
      return;
    }
    this.tickLayer ??= new StageTickLayer({
      left: () => this.left,
      right: () => this.right,
      layer: () => this.buttonLayer,
      onToggle: (row, staged) => this.onToggleTick?.(row, staged),
    });

    const blocks = this.model.blocks;
    const ticks = deriveTickStates(leftText, this.indexText, rightText, blocks.length);
    if (!ticks.trustworthy) {
      // The texts and the rendered blocks disagree — a repaint is mid-flight.
      // Showing nothing beats pinning states onto the wrong changes.
      this.tickLayer.setRows([]);
      return;
    }
    this.tickLayer.setRows(
      blocks.map((block, index): TickRow => ({
        block,
        index,
        state: ticks.blocks[index].state,
      })),
    );
  }

  private makeTransfer(block: DiffBlock, y: number): HTMLElement {
    const group = document.createElement("div");
    group.className = "jb-change-actions";
    group.style.top = `${Math.round(y)}px`;

    const accept = document.createElement("button");
    accept.type = "button";
    accept.className = `jb-gutter-btn jb-btn-accept jb-role-${block.role}`;
    accept.appendChild(iconElement(chevronDoubleRight));
    accept.title = l10n.t("Replace with the left side's text");
    accept.setAttribute("aria-label", l10n.t("Replace with the left side's text"));
    accept.addEventListener("mousedown", (event) => {
      event.preventDefault();
      this.transferBlock(block);
    });

    group.append(accept);
    return group;
  }

  /** Replaces the right span with the left span's text. */
  private transferBlock(block: DiffBlock): void {
    const editor = this.right;
    const model = editor?.getModel();
    if (!editor || !model || !this.payload?.rightEditable) {
      return;
    }
    // If edits are still awaiting the debounced re-diff, the clicked block's
    // right span may be stale. Re-diff now and re-locate the change via its
    // left span, which is stable (the left pane is read-only).
    if (this.rediffTimer) {
      this.refreshDiff();
      const fresh = this.model?.blocks.find(
        (b) =>
          b.leftSpan.start === block.leftSpan.start &&
          b.leftSpan.endExclusive === block.leftSpan.endExclusive,
      );
      if (!fresh) {
        return; // the change no longer exists in the updated diff
      }
      block = fresh;
    }
    // The left side's lines as an ARRAY, never joined: [""] (one blank line)
    // joined is "", which wrote nothing.
    const lines = this.leftLines.slice(block.leftSpan.start - 1, block.leftSpan.endExclusive - 1);
    // The same line-break rules as the merge view's accepts (lineEdits.ts):
    // this copy used to carry its own, and restoring a deleted unterminated
    // last line glued it onto the line above. No forceMoveMarkers either — it
    // dragged a neighbour's edge over the inserted lines.
    const plan = planLineWrite(lineDocOf(model), block.rightSpan, lines);
    if (!plan) return;
    // The copy keeps the LEFT side's line endings. Written text takes the
    // model's, and a right pane with no line break of its own has none to
    // keep — Monaco made it with the platform's, CRLF on Windows, where
    // restoring "a\nb" into an empty file wrote "a\r\nb". It takes the left
    // text's (as the host sent it: the left model may be platform-made too),
    // pushed so the copy's undo puts it back.
    const leftEol = eolSequence(this.payload.leftText);
    if (model.getLineCount() === 1 && leftEol !== undefined && leftEol !== model.getEndOfLineSequence()) {
      model.pushEOL(leftEol);
    }
    const r = plan.range;
    const range = new monaco.Range(r.startLine, r.startColumn, r.endLine, r.endColumn);
    editor.executeEdits("jbDiff", [{ range, text: plan.text }]);
    // Re-diff immediately so the applied change's band/button vanish in step.
    this.refreshDiff();
  }

  /** Current text of the right (modified) pane, for write-back. */
  public getRightText(): string {
    return this.right?.getModel()?.getValue() ?? "";
  }


  // --- alignment / scrolling / observers ---

  private installAlignment(model: DiffModel): void {
    if (!this.left || !this.right) {
      return;
    }
    const zones = computeDiffAlignment(model);
    this.installZones(this.left, zones.left);
    this.installZones(this.right, zones.right);
  }

  private installZones(editor: Editor, spacers: Spacer[]): void {
    const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight);
    editor.changeViewZones((accessor) => {
      for (const id of this.zoneIds.get(editor) ?? []) {
        accessor.removeZone(id);
      }
      const ids = spacers.map((spacer) =>
        accessor.addZone({
          afterLineNumber: spacer.afterLineNumber,
          heightInPx: spacer.lines * lineHeight,
          domNode: document.createElement("div"),
        }),
      );
      this.zoneIds.set(editor, ids);
    });
  }

  private installSyncScroll(): void {
    for (const editor of this.editors) {
      const sub = editor.onDidScrollChange(() => {
        if (this.syncingScroll) {
          return;
        }
        this.syncingScroll = true;
        const top = editor.getScrollTop();
        for (const other of this.editors) {
          if (other !== editor && other.getScrollTop() !== top) {
            other.setScrollTop(top);
          }
        }
        this.syncingScroll = false;
      });
      this.viewSubs.push(sub);
    }
  }

  private installViewListeners(): void {
    for (const editor of this.editors) {
      this.viewSubs.push(editor.onDidChangeConfiguration((event) => {
        if (!event.hasChanged(monaco.editor.EditorOption.lineHeight)) return;
        if (this.model) this.installAlignment(this.model);
        this.ribbons?.scheduleDraw();
        this.scheduleButtons();
      }));
    }

    if (!this.left || !this.right) {
      return;
    }
    this.viewSubs.push(
      this.left.onDidScrollChange(() => this.scheduleButtons()),
      this.right.onDidChangeCursorPosition(() => { this.revealedBlock = undefined; }),
      this.right.onDidChangeModelContent(() => {
        // Keep overlays tracking the text instantly; the model catches up
        // via the debounced re-diff.
        this.ribbons?.scheduleDraw();
        this.scheduleButtons();
        if (this.applyingExternal) {
          return; // host-pushed text; render() re-diffs synchronously next
        }
        this.lastLocalEdit = Date.now();
        this.scheduleRediff();
        if (this.payload?.rightEditable) {
          this.onRightChanged?.();
        }
      }),
    );
  }

  private observeResize(): void {
    this.resizeObserver = new ResizeObserver(() => {
      this.layout();
      this.scheduleButtons();
    });
    this.resizeObserver.observe(this.container);
  }

  private observeTheme(): void {
    this.themeObserver = new MutationObserver(() => {
      monaco.editor.setTheme(ensureNativeTheme());
    });
    this.themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }

  // --- change navigation (F7 / Shift+F7) ---

  /** Reveal the first change once the editor is visible, without taking focus. */
  public goToFirstChange(): void {
    const first = this.model?.blocks[0];
    this.revealFirstOnLayout = !!first && !this.container.clientHeight;
    if (first && !this.revealFirstOnLayout) this.revealBlock(first, false);
  }

  public goToNextChange(focus = true): void {
    this.navigate(1, focus);
  }

  public goToPrevChange(focus = true): void {
    this.navigate(-1, focus);
  }

  private navigate(direction: 1 | -1, focus: boolean): void {
    if (!this.model || !this.right || this.model.blocks.length === 0) {
      return;
    }
    const blocks = this.model.blocks;
    const current = this.revealedBlock?.rightSpan.start ?? this.right.getPosition()?.lineNumber ?? 1;

    let target: DiffBlock;
    if (direction === 1) {
      target = blocks.find((b) => b.rightSpan.start > current) ?? blocks[0];
    } else {
      const before = blocks.filter((b) => b.rightSpan.start < current);
      target = before.length ? before[before.length - 1] : blocks[blocks.length - 1];
    }
    this.revealBlock(target, focus);
  }

  /** Put the caret in the right side, where it is unless the user moved it. */
  focusRight(): void {
    this.right?.focus();
  }

  private revealBlock(block: DiffBlock, focus: boolean): void {
    if (!this.left || !this.right) {
      return;
    }
    this.right.setPosition({ lineNumber: block.rightSpan.start, column: 1 });
    this.revealedBlock = block;
    // A deletion has no right-side line to reveal, especially at EOF.
    if (block.rightSpan.start === block.rightSpan.endExclusive) {
      this.left.revealLineInCenter(block.leftSpan.start, monaco.editor.ScrollType.Immediate);
    } else {
      this.right.revealLineInCenter(block.rightSpan.start, monaco.editor.ScrollType.Immediate);
    }
    if (focus) this.right.focus();
  }

  /**
   * Re-measure both editors now.
   *
   * The ResizeObserver already does this when the CONTAINER changes, but a host
   * that resizes on a pointer drag wants the new width in the same frame as the
   * drag, not on the observer's next delivery.
   */
  public layout(): void {
    for (const editor of this.editors) editor.layout();
    if (this.revealFirstOnLayout) this.goToFirstChange();
  }

  public dispose(): void {
    if (this.rediffTimer) {
      window.clearTimeout(this.rediffTimer);
      this.rediffTimer = 0;
    }
    this.cancelButtons?.();
    this.cancelButtons = undefined;
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    this.themeObserver?.disconnect();
    this.themeObserver = undefined;
    this.ribbons?.dispose();
    this.ribbons = undefined;
    this.tickLayer?.dispose();
    this.tickLayer = undefined;
    this.indexText = undefined;
    this.decorations?.clear();
    this.decorations = undefined;
    this.model = undefined;
    this.revealedBlock = undefined;
    this.revealFirstOnLayout = false;
    for (const sub of this.viewSubs) {
      sub.dispose();
    }
    this.viewSubs = [];
    this.zoneIds.clear();
    for (const editor of this.editors) {
      // `editor.dispose()` ONLY.
      //
      // These editors were built with `monaco.editor.create(dom, { value,
      // language })` — no model passed — so Monaco creates the model itself and
      // the STANDALONE EDITOR OWNS IT (`_ownsModel`), disposing it in
      // `_postDetachModelCleanup`. Disposing it here first re-entered Monaco's
      // emitter (`onWillDispose` → `setModel(null)` → `_postDetachModelCleanup`
      // → `dispose()` again) and threw
      // `Cannot read properties of undefined (reading '0')` on EVERY teardown —
      // every mode toggle, every file switch, every panel dispose — which
      // aborted the rest of that emitter's listener delivery, including the
      // model service's and the worker sync's unregistration. A diff editor
      // whose worker sync was never unregistered is a diff editor whose worker
      // can stop answering, which is what "the diff sometimes doesn't show"
      // looked like from the outside.
      //
      // The asymmetry is real and worth stating: the INLINE path in
      // desktop/diffPanel.ts calls `monaco.editor.createModel` itself and
      // therefore must dispose those models by hand. Ownership follows who
      // created the model, not who used it. If this ever switches to
      // `create(dom, { model })`, the model becomes ours again and must be
      // disposed AFTER `editor.dispose()`, never before.
      editor.dispose();
    }
    this.editors = [];
    this.left = this.right = undefined;
    this.buttonLayer = undefined;
    this.gutter = undefined;
  }
}
