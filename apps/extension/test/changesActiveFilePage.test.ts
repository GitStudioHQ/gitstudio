import { test, after } from "node:test";
import assert from "node:assert/strict";
import { ChangesPage, stateMessage } from "./changesPage";

// Issue #165, the page half: the row whose diff is open in the editor is lit
// in the Changes list with the list's own selected look — never a bar — in
// the real page commitView.ts serves, driven with real mouse and key events.
// A click lights its row at once; the host's word (activeFile, and the state's
// activeFile) moves the light, or puts it out. The host half, which follows
// the editor's tabs, is changesActiveFile.test.ts.

const chrome = ChangesPage.chrome();
const skip = chrome ? false : "no windowless Chrome on this machine (set GS_CHROME)";

const opened: ChangesPage[] = [];
after(async () => {
  for (const p of opened) await p.close();
});

// b.ts is staged and changed again since: a row in Staged and one in Unstaged.
const STATE = {
  ...stateMessage({ local: [{ name: "main", current: true }] }),
  staged: [{ path: "src/b.ts", status: "M" }, { path: "src/c.ts", status: "M" }],
  unstaged: [{ path: "src/a.ts", status: "M" }, { path: "src/b.ts", status: "M" }],
  merge: [{ path: "src/conflict.ts", status: "!" }],
  stagedCount: 2,
};

async function open(model: "split" | "checkboxes" = "split"): Promise<ChangesPage> {
  const page = await ChangesPage.open("dark", { width: 520, height: 640 });
  opened.push(page);
  await page.send({ ...STATE, stagingModel: model });
  await page.eval(`window.__posted.length = 0`);
  return page;
}

/** The rows lit as the open diff's, as "kind:path". */
const lit = (page: ChangesPage) =>
  page.eval<string[]>(`Array.prototype.map.call(
    document.querySelectorAll("#groups .row.is-file.is-open-diff"),
    function (r) { return r.dataset.kind + ":" + r.dataset.path + (r.getAttribute("aria-current") === "true" ? "" : " (not current)"); }
  )`);

async function clickRow(page: ChangesPage, key: string): Promise<void> {
  const at = await page.eval<{ x: number; y: number }>(`(function () {
    var r = document.querySelector('#groups .row.is-file[data-key="${key}"]');
    if (!r) throw new Error("no row ${key}");
    var b = r.querySelector(".name").getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  })()`);
  await page.click(at.x, at.y);
}

test("a click lights its row; the host's word moves the light between rows and puts it out", { skip }, async () => {
  const page = await open();
  assert.deepEqual(await lit(page), [], "nothing open: nothing lit");

  await clickRow(page, "unstaged:src/a.ts");
  assert.deepEqual(await lit(page), ["unstaged:src/a.ts"], "the clicked row is lit at once");
  assert.deepEqual(
    (await page.posted()).filter((m) => m.type === "openDiff"),
    [{ type: "openDiff", path: "src/a.ts", staged: false }],
    "and its diff is asked for, as before",
  );

  // The staged diff of b in front: its Staged row, not its Unstaged one.
  await page.send({ type: "activeFile", kind: "staged", path: "src/b.ts" });
  assert.deepEqual(await lit(page), ["staged:src/b.ts"]);
  await page.send({ type: "activeFile", kind: "unstaged", path: "src/b.ts" });
  assert.deepEqual(await lit(page), ["unstaged:src/b.ts"]);

  // Closed: out.
  await page.send({ type: "activeFile" });
  assert.deepEqual(await lit(page), []);

  // A conflicted row opens in the merge editor, not a diff: it is not lit by its click.
  await page.send({ type: "activeFile", kind: "unstaged", path: "src/a.ts" });
  await clickRow(page, "merge:src/conflict.ts");
  assert.deepEqual(await lit(page), ["unstaged:src/a.ts"], "the light stays on the diff still open");
});

test("the state carries the open file: a refresh keeps it lit, and a row the render makes is lit as it is made", { skip }, async () => {
  const page = await open();
  await page.send({ ...STATE, activeFile: { kind: "staged", path: "src/c.ts" } });
  assert.deepEqual(await lit(page), ["staged:src/c.ts"]);
  // A new file in the list: the render rebuilds, the light stays on its row.
  await page.send({
    ...STATE,
    unstaged: [...STATE.unstaged, { path: "src/new.ts", status: "U" }],
    activeFile: { kind: "staged", path: "src/c.ts" },
  });
  assert.deepEqual(await lit(page), ["staged:src/c.ts"]);
  // A render the page makes on its own (the tree layout, every row built afresh): still lit.
  await page.eval(`document.getElementById("layout-toggle").click()`);
  assert.equal(await page.eval<number>(`document.querySelectorAll("#groups .row.is-folder, #groups [data-tkey^='d:']").length > 0 ? 1 : 0`), 1, "the tree is drawn");
  assert.deepEqual(await lit(page), ["staged:src/c.ts"], "the tree's row is lit as it is made");
  await page.eval(`document.getElementById("layout-toggle").click()`);
  // Not a row of this list (another repository's, or a file since committed): nothing lit.
  await page.send({ ...STATE, activeFile: { kind: "staged", path: "src/gone.ts" } });
  assert.deepEqual(await lit(page), []);
  // A state without one: none open.
  await page.send({ ...STATE, activeFile: { kind: "unstaged", path: "src/a.ts" } });
  await page.send(STATE);
  assert.deepEqual(await lit(page), []);
});

test("the checkbox model has one row per file: it is lit whichever of the file's diffs is open", { skip }, async () => {
  const page = await open("checkboxes");
  await page.send({ type: "activeFile", kind: "staged", path: "src/b.ts" });
  assert.deepEqual(await lit(page), ["unstaged:src/b.ts"], "partly staged: its one row (an unstaged one) is lit by its staged diff");
  await page.send({ type: "activeFile", kind: "unstaged", path: "src/c.ts" });
  assert.deepEqual(await lit(page), ["staged:src/c.ts"]);
});

test("lit with the selection's own fill, under the pointer too, and never a line", { skip }, async () => {
  const page = await open();
  await page.send({ type: "activeFile", kind: "unstaged", path: "src/a.ts" });
  const look = await page.eval<Record<string, string>>(`(function () {
    var litRow = document.querySelector('#groups .row.is-file[data-key="unstaged:src/a.ts"]');
    var plain = document.querySelector('#groups .row.is-file[data-key="unstaged:src/b.ts"]');
    var cs = getComputedStyle(litRow);
    var out = {
      lit: cs.backgroundColor,
      plain: getComputedStyle(plain).backgroundColor,
      borderLeft: cs.borderLeftWidth + " " + cs.borderLeftStyle,
      borderTop: cs.borderTopWidth + " " + cs.borderTopStyle,
      borderBottom: cs.borderBottomWidth + " " + cs.borderBottomStyle,
      shadow: cs.boxShadow,
      before: getComputedStyle(litRow, "::before").content + " " + getComputedStyle(litRow, "::before").width,
      after: getComputedStyle(litRow, "::after").content,
    };
    // The selection's look, on the same row: selected instead of open.
    litRow.classList.remove("is-open-diff");
    litRow.classList.add("is-selected");
    out.selected = getComputedStyle(litRow).backgroundColor;
    litRow.classList.remove("is-selected");
    litRow.classList.add("is-open-diff");
    return out;
  })()`);
  assert.equal(look.lit, look.selected, "the open file's row wears the selected row's fill");
  assert.notEqual(look.lit, look.plain, "which a plain row does not");
  assert.match(look.borderLeft, /^0px|none$/, `no bar down its side: ${look.borderLeft}`);
  assert.match(look.borderTop, /^0px|none$/, `no rule above: ${look.borderTop}`);
  assert.match(look.borderBottom, /^0px|none$/, `no rule below: ${look.borderBottom}`);
  assert.equal(look.shadow, "none", "no inset line");
  assert.match(look.after, /^(none|normal)$/);

  // Under the pointer: the selection's stronger fill, as a selected row's.
  const box = await page.eval<{ x: number; y: number }>(`(function () {
    var b = document.querySelector('#groups .row.is-file[data-key="unstaged:src/a.ts"] .name').getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  })()`);
  await page.mouseMove(box.x, box.y);
  const hover = await page.eval<{ lit: string; selected: string }>(`(function () {
    var r = document.querySelector('#groups .row.is-file[data-key="unstaged:src/a.ts"]');
    var a = getComputedStyle(r).backgroundColor;
    r.classList.remove("is-open-diff"); r.classList.add("is-selected");
    var s = getComputedStyle(r).backgroundColor;
    r.classList.remove("is-selected"); r.classList.add("is-open-diff");
    return { lit: a, selected: s };
  })()`);
  assert.equal(hover.lit, hover.selected);
  assert.notEqual(hover.lit, look.lit, "the pointer strengthens it");
});

test("the keyboard's one tab stop follows the open file, unless the keyboard is in the list", { skip }, async () => {
  const page = await open();
  const stop = () =>
    page.eval<string[]>(`Array.prototype.map.call(
      document.querySelectorAll('#groups [role="treeitem"][tabindex="0"]'),
      function (r) { return r.dataset.key || r.dataset.tkey; }
    )`);
  await page.send({ type: "activeFile", kind: "unstaged", path: "src/b.ts" });
  assert.deepEqual(await stop(), ["unstaged:src/b.ts"], "Tab comes back to the file whose diff is open");
  await page.send({ type: "activeFile", kind: "staged", path: "src/c.ts" });
  assert.deepEqual(await stop(), ["staged:src/c.ts"], "and moves with it");

  // The keyboard in the list: it stays where the keyboard is.
  await page.eval(`document.querySelector('#groups .row.is-file[data-key="unstaged:src/a.ts"]').focus()`);
  await page.send({ type: "activeFile", kind: "unstaged", path: "src/b.ts" });
  assert.deepEqual(await stop(), ["unstaged:src/a.ts"]);
  assert.deepEqual(await lit(page), ["unstaged:src/b.ts"], "while the light moves");

  // Enter on a row opens it, and lights it.
  await page.key("ArrowDown");
  const focused = await page.eval<string>(`document.activeElement.dataset.key || ""`);
  await page.key("Enter");
  assert.deepEqual(await lit(page), [focused]);
  assert.deepEqual(
    (await page.posted()).filter((m) => m.type === "openDiff").at(-1),
    { type: "openDiff", path: focused.slice(focused.indexOf(":") + 1), staged: focused.startsWith("staged:") },
  );
});

test("in a long list the light moved from the editor is brought into view", { skip }, async () => {
  const page = await ChangesPage.open("dark", { width: 520, height: 640 });
  opened.push(page);
  const many = Array.from({ length: 80 }, (_, i) => ({ path: `src/file${String(i).padStart(2, "0")}.ts`, status: "M" }));
  await page.send({ ...STATE, staged: [], stagedCount: 0, merge: [], unstaged: many, stagingModel: "split" });
  await page.send({ type: "activeFile", kind: "unstaged", path: "src/file78.ts" });
  assert.deepEqual(await lit(page), ["unstaged:src/file78.ts"]);
  const inView = await page.eval<boolean>(`(function () {
    var r = document.querySelector('#groups .row.is-file.is-open-diff').getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  })()`);
  assert.equal(inView, true, "the lit row is on screen, not 2000px below the fold");
});

test("a light moved while the user types the commit message does not scroll the composer away", { skip }, async () => {
  const page = await ChangesPage.open("dark", { width: 520, height: 640 });
  opened.push(page);
  const many = Array.from({ length: 80 }, (_, i) => ({ path: `src/file${String(i).padStart(2, "0")}.ts`, status: "M" }));
  await page.send({ ...STATE, staged: [], stagedCount: 0, merge: [], unstaged: many, stagingModel: "split" });
  const box = await page.eval<string>(`(function () { var t = document.querySelector("textarea"); t.focus(); return t.tagName; })()`);
  assert.equal(box, "TEXTAREA");
  const before = await page.eval<number>(`document.scrollingElement.scrollTop`);
  await page.send({ type: "activeFile", kind: "unstaged", path: "src/file78.ts" });
  assert.deepEqual(await lit(page), ["unstaged:src/file78.ts"]);
  assert.equal(await page.eval<number>(`document.scrollingElement.scrollTop`), before);
});
