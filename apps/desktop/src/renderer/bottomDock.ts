// The dock takes its natural height in a column flex host. The sibling view
// needs flex: 1 and min-height: 0 so it can shrink as the body grows.

import { el, glyph, wireResizerKeys } from "./ui";
import * as l10n from "@vscode/l10n";

export interface BottomDockOptions {
  /** Start collapsed (just the footer bar) vs expanded (footer + body). */
  collapsed: boolean;
  /** Body height in px when expanded. */
  height: number;
  /** Minimum body height while dragging (px). Defaults to 120. */
  minHeight?: number;
  /** Fires continuously while the body resizes and on collapse/expand, so the
   *  consumer can relayout its content (e.g. re-fit an xterm). */
  onResize?: () => void;
  /** Fires when the user toggles collapse — persist the new state. */
  onToggle?: (collapsed: boolean) => void;
  /** Fires when a drag-resize settles — persist the new height. */
  onHeightChange?: (height: number) => void;
  /** Accessible label for the panel region. */
  label?: string;
}

export class BottomDock {
  /** The whole dock (resizer + popped-up body + footer) — appended to the host. */
  readonly root: HTMLElement;
  /** Footer's left region — the consumer fills this (e.g. with tabs). */
  readonly tabsEl: HTMLElement;
  /** Footer's right region (before the chevron) — consumer action buttons. */
  readonly actionsEl: HTMLElement;
  /** The panel body — hidden when collapsed. Consumer mounts content here. */
  readonly bodyEl: HTMLElement;

  private readonly panel: HTMLElement;
  private readonly resizer: HTMLElement;
  private readonly chevron: HTMLElement;
  private readonly opts: BottomDockOptions;
  private collapsed: boolean;
  private heightPx: number;

  private readonly observer = new ResizeObserver(() => this.reclamp());

  constructor(private readonly host: HTMLElement, opts: BottomDockOptions) {
    this.opts = opts;
    this.collapsed = opts.collapsed;
    this.resizer = el("div", "dock-resizer");
    this.resizer.append(el("div", "dock-resizer-grip"));
    this.resizer.addEventListener("pointerdown", (e) => this.startResize(e));
    this.bodyEl = el("div", "dock-body");

    // ── The footer bar (always visible): tabs · actions · collapse chevron. ──
    const footer = el("div", "dock-footer");
    if (opts.label) footer.setAttribute("aria-label", opts.label);
    this.tabsEl = el("div", "dock-tabs");
    this.actionsEl = el("div", "dock-actions");
    this.chevron = el("button", "dock-chevron");
    this.syncChevron();
    this.chevron.addEventListener("click", () => this.toggle());
    footer.append(this.tabsEl, el("div", "dock-spacer"), this.actionsEl, this.chevron);
    // Clicking empty footer space expands a collapsed dock (collapse is the
    // chevron's job — so a stray click on the bar never hides your terminal).
    footer.addEventListener("pointerdown", (e) => {
      const target = e.target as HTMLElement;
      if (this.collapsed && !target.closest("button, .term-tab")) this.toggle();
    });

    this.panel = el("div", "dock-overlay");
    this.panel.append(this.resizer, footer, this.bodyEl);

    this.root = el("div", "dock-mount" + (this.collapsed ? " collapsed" : ""));
    this.root.append(this.panel);
    host.appendChild(this.root);
    this.heightPx = this.clampHeight(opts.height);
    this.bodyEl.style.height = `${this.heightPx}px`;
    this.observer.observe(host);

    wireResizerKeys(this.resizer, {
      orientation: "horizontal",
      // Sentence case, like every other control in the app ("Resize sidebar",
      // "Resize file list"). `label` is a region name — "Panel", "Terminal" —
      // and interpolating it verbatim produced the app's only Title Case
      // accessible name, "Resize Panel".
      label: opts.label
        ? l10n.t("Resize {0}", `${opts.label.charAt(0).toLowerCase()}${opts.label.slice(1)}`)
        : l10n.t("Resize panel"),
      min: opts.minHeight ?? 120,
      max: () => this.maxHeight(),
      get: () => this.heightPx,
      set: (h) => {
        this.heightPx = this.clampHeight(h);
        this.bodyEl.style.height = `${this.heightPx}px`;
        this.opts.onResize?.();
      },
      onCommit: () => this.opts.onHeightChange?.(this.heightPx),
      disabled: () => this.collapsed,
    });
  }

  /** Collapse to just the footer bar, or expand back to footer + body. */
  toggle(): void {
    this.setCollapsed(!this.collapsed);
    this.opts.onToggle?.(this.collapsed);
  }

  setCollapsed(collapsed: boolean): void {
    if (this.collapsed === collapsed) return;
    this.collapsed = collapsed;
    this.root.classList.toggle("collapsed", collapsed);
    if (!collapsed) {
      this.heightPx = this.clampHeight(this.heightPx);
      this.bodyEl.style.height = `${this.heightPx}px`;
    }
    this.syncChevron();
    this.opts.onResize?.();
  }

  isCollapsed(): boolean {
    return this.collapsed;
  }

  get height(): number {
    return this.heightPx;
  }

  /** Point the chevron the right way (up = expand, down = collapse). */
  private syncChevron(): void {
    this.chevron.replaceChildren(glyph(this.collapsed ? "chevron-up" : "chevron-down"));
    const what = this.collapsed ? l10n.t("Expand panel") : l10n.t("Collapse panel");
    this.chevron.title = what;
    // The label moves with the state, and the state is announced.
    //
    // It was a fixed "Toggle panel" while the tooltip changed underneath it, so
    // a screen reader heard the same three words whether the dock was open or
    // shut — and was never told which. `aria-expanded` is the part that makes
    // the answer available without operating the control to find out.
    this.chevron.setAttribute("aria-label", what);
    this.chevron.setAttribute("aria-expanded", String(!this.collapsed));
    // A collapsed dock has nothing to resize, and `wireResizerKeys` already
    // refuses the keys (`disabled: () => this.collapsed`). Say so, and stop
    // being a tab stop: a focusable separator that answers no key at all is a
    // dead stop in the tab order and a value a screen reader reads out as
    // adjustable when it is not.
    this.resizer.setAttribute("aria-disabled", String(this.collapsed));
    this.resizer.tabIndex = this.collapsed ? -1 : 0;
  }

  /** Leave a tenth of the host for the view, including when the shell changes size. */
  private maxHeight(): number {
    // A detached repository tab has no layout yet. The observer reclamps on mount.
    if (!this.host.clientHeight) return window.innerHeight;
    const barAndBorder = this.root.offsetHeight - this.bodyEl.offsetHeight;
    return Math.max(0, Math.floor(this.host.clientHeight * 0.9) - barAndBorder);
  }

  private clampHeight(h: number): number {
    return Math.min(this.maxHeight(), Math.max(this.opts.minHeight ?? 120, Math.round(h)));
  }

  /** Set the body height (clamped). Used when a surface is opened
   *  programmatically and the stored height is unsuitable for it. */
  setHeight(h: number): void {
    this.heightPx = this.clampHeight(h);
    this.bodyEl.style.height = `${this.heightPx}px`;
    this.opts.onResize?.();
    this.opts.onHeightChange?.(this.heightPx);
  }

  reclamp(): void {
    const next = this.clampHeight(this.heightPx);
    if (next !== this.heightPx) {
      this.heightPx = next;
      this.bodyEl.style.height = `${next}px`;
      this.opts.onResize?.();
    }
  }

  /** Drag the top edge to resize the body height (clamped), then relayout. */
  private startResize(e: PointerEvent): void {
    if (this.collapsed) return;
    e.preventDefault();
    document.body.classList.add("resizing-v");
    const startY = e.clientY;
    const startH = this.heightPx;
    const move = (ev: PointerEvent): void => {
      const h = this.clampHeight(startH + startY - ev.clientY);
      this.heightPx = h;
      this.bodyEl.style.height = `${h}px`;
      this.opts.onResize?.();
    };
    const up = (): void => {
      document.body.classList.remove("resizing-v");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      this.opts.onResize?.();
      this.opts.onHeightChange?.(this.heightPx);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  dispose(): void {
    this.observer.disconnect();
    this.root.remove();
  }
}
