import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { findChrome, runInChrome } from "./headless";

/**
 * Issue #172: a changed file's or folder's context menu in the details pane's
 * "Files changed" — one commit's and the "N commits selected" summary's —
 * through the REAL graph entry (graph/main.ts), driven as the host drives it.
 * A right-click on a row opens the pane's own menu instead of the browser's
 * Cut / Copy / Paste; anywhere else the browser's stays. Each item posts what
 * the extension host acts on (`fileAction`), or does the pane's own work:
 * Open Changes is the row's click, a folder's Expand / Collapse All Folders
 * opens or closes its subtree. Shift+F10 and the menu key open it for the
 * focused row; Escape closes it and hands the keyboard back to the row.
 */
const ENTRY = fileURLToPath(new URL("../src/graph/main.ts", import.meta.url));
const CHROME = findChrome();
const skip = !CHROME && "no Chrome on this machine";

const PRELUDE = `
  window.__posted = [];
  window.acquireVsCodeApi = () => ({
    postMessage: (m) => window.__posted.push(m),
    getState: () => undefined,
    setState: () => {},
  });
`;

const MOUNT = `
  const sha = (i) => i.toString(16).padStart(4, "0").repeat(10);
  const row = (i) => ({
    sha: sha(i), shortSha: sha(i).slice(0, 7), column: 0, color: 0, isMerge: false,
    segments: [{ fromColumn: 0, toColumn: 0, color: 0 }],
    subject: "commit " + i, author: "Ada", authorEmail: "ada@example.com",
    authorDate: 1700000000 - i * 3600, refs: [],
  });
  const tick = () => new Promise((r) => setTimeout(r, 40));
  const host = async (m) => { window.postMessage(m, "*"); await tick(); await tick(); };
  const FILES = [
    { path: "src/app/main.ts", status: "M", additions: 3, deletions: 1 },
    { path: "src/app/deep/util.ts", status: "A", additions: 9, deletions: 0 },
    { path: "src/lib/old.ts", status: "D", additions: 0, deletions: 4 },
    { path: "README.md", status: "M", additions: 1, deletions: 1 },
  ];
  await host({ type: "graphInit", rows: [row(0), row(1), row(2)], head: sha(0), totalColumns: 1, hasMore: false, refFilter: null });
  const pane = document.querySelector("gitstudio-commit-details");
  await host({ type: "commitDetails", details: {
    kind: "commit", sha: sha(0), shortSha: sha(0).slice(0, 7), parents: [sha(1)],
    author: "Ada", authorEmail: "ada@example.com", authorDate: 1700000000,
    committer: "Ada", committerEmail: "ada@example.com", committerDate: 1700000000,
    subject: "a commit", body: "", refs: [], hasRemote: false, files: FILES,
  } });
  await pane.updateComplete;
  const settle = async () => { await pane.updateComplete; await tick(); };
  const $ = (sel) => pane.shadowRoot.querySelector(sel);
  const $$ = (sel) => [...pane.shadowRoot.querySelectorAll(sel)];
  const items = () => $$('.ftree [role="treeitem"]');
  const label = (r) => (r.querySelector(".fname")?.textContent ?? "").trim();
  const rowNamed = (name) => items().find((r) => label(r) === name);
  const menu = () => $(".fmenu");
  const menuLabels = () => $$(".fmenu .fmenu-item").map((b) => b.textContent.trim());
  const menuItem = (text) => $$(".fmenu .fmenu-item").find((b) => b.textContent.trim() === text);
  const posted = (type) => window.__posted.filter((m) => m.type === type);
  // How "show it in the file manager" reads on the machine running the check.
  const platform = navigator.platform.toLowerCase();
  const OS = platform.includes("mac") ? "Reveal in Finder" : platform.startsWith("win") ? "Reveal in File Explorer" : "Reveal in File Manager";
  /** A right-click on el, as the browser sends it; true when the browser's own menu would show. */
  const rightClick = async (el) => {
    const r = el.getBoundingClientRect();
    const shown = el.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, composed: true, cancelable: true, button: 2, clientX: r.left + 20, clientY: r.top + r.height / 2,
    }));
    await settle();
    return shown;
  };
  const key = async (k, opts = {}, at = pane.shadowRoot.activeElement) => {
    (at || pane).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, composed: true, cancelable: true, ...opts }));
    await settle();
  };
  const pick = async (text) => {
    const b = menuItem(text);
    expect(!!b, "the menu has " + text + " (" + JSON.stringify(menuLabels()) + ")");
    b && b.click();
    await settle();
  };
`;

const OPTS = { css: "#root{height:720px;width:1280px}", prelude: PRELUDE, rootAttrs: 'data-layout="side"', width: 1280, height: 720 };

test("a file row's right-click opens the pane's menu, each item asking the host for that file", { skip }, async () => {
  const v = await runInChrome(CHROME!, ENTRY, MOUNT + `
    const main = rowNamed("main.ts");
    expect(!menu(), "no menu at rest");
    const native = await rightClick(main);
    expect(!native, "the browser's own menu is not shown over a row");
    expect(!!menu() && menu().getAttribute("role") === "menu", "the pane's menu is up");
    expect(menu()?.getAttribute("aria-label") === "Actions for main.ts", "named for its row (" + menu()?.getAttribute("aria-label") + ")");
    const all = ["Open Changes", "Open File", "Reveal in Explorer View", OS, "Copy Path", "Copy Relative Path", "Show File History"];
    expect(JSON.stringify(menuLabels()) === JSON.stringify(all), "a file's items, in order: " + JSON.stringify(menuLabels()));
    expect($$(".fmenu .fmenu-sep").length === 3, "in four groups");
    expect(main.classList.contains("has-menu"), "its row says the menu is its");
    expect(pane.shadowRoot.activeElement === menuItem("Open Changes"), "the first item has the keyboard");
    // Inside the view, at the pointer.
    const m = menu().getBoundingClientRect();
    expect(m.top >= 0 && m.bottom <= innerHeight && m.left >= 0 && m.right <= innerWidth, "the menu is in the view");

    // Every host item, on this file, by its repository path.
    const want = { "Open File": "openFile", "Reveal in Explorer View": "reveal", [OS]: "revealInOS",
      "Copy Path": "copyPath", "Copy Relative Path": "copyRelativePath", "Show File History": "history" };
    for (const [text, action] of Object.entries(want)) {
      window.__posted.length = 0;
      await rightClick(rowNamed("main.ts"));
      await pick(text);
      const a = posted("fileAction");
      expect(a.length === 1 && a[0].action === action && a[0].path === "src/app/main.ts" && a[0].dir === false,
        text + " posts " + action + " for the file (" + JSON.stringify(a) + ")");
      expect(!menu(), text + " closes the menu");
      expect(pane.shadowRoot.activeElement === rowNamed("main.ts"), text + " hands the keyboard back to the row");
    }

    // Open Changes is the row's own open: its diff.
    window.__posted.length = 0;
    await rightClick(rowNamed("main.ts"));
    await pick("Open Changes");
    const o = posted("openFile");
    expect(o.length === 1 && o[0].path === "src/app/main.ts" && o[0].sha === sha(0), "Open Changes opens the file's diff (" + JSON.stringify(o) + ")");
    expect(posted("fileAction").length === 0, "and asks nothing else");
    expect(rowNamed("main.ts").classList.contains("active"), "and lights it, as a click does");

    // A deleted file has no working-tree copy to open or reveal.
    await rightClick(rowNamed("old.ts"));
    const gone = menuLabels();
    expect(JSON.stringify(gone) === JSON.stringify(["Open Changes", "Copy Path", "Copy Relative Path", "Show File History"]),
      "a deleted file: no Open File, no reveal (" + JSON.stringify(gone) + ")");

    // A pointer anywhere else closes it; the browser's menu stays everywhere but the rows.
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
    await settle();
    expect(!menu(), "a pointer down outside closes the menu");
    const elsewhere = [$(".files-head"), $(".subject") || $(".msg") || $(".col-main")].filter(Boolean);
    expect(elsewhere.length > 0, "there is somewhere else to right-click");
    for (const el of elsewhere) {
      expect(await rightClick(el), "the browser's own menu off the rows (" + el.className + ")");
      expect(!menu(), "and no file menu there");
    }
  `, OPTS);
  assert.deepEqual(v.fails, [], v.fails.join("\n"));
});

test("a folder's menu: Expand and Collapse All Folders for its subtree, its path, never a file's items", { skip }, async () => {
  const v = await runInChrome(CHROME!, ENTRY, MOUNT + `
    $(".files-layout").click();
    await settle();
    const open = (name) => rowNamed(name)?.getAttribute("aria-expanded");
    expect(open("src") === "true" && open("app") === "true" && open("deep") === "true", "every folder starts open");
    await rightClick(rowNamed("app"));
    const all = ["Expand All Folders", "Collapse All Folders", "Reveal in Explorer View", OS, "Copy Path", "Copy Relative Path", "Show Folder History"];
    expect(JSON.stringify(menuLabels()) === JSON.stringify(all), "a folder's items: " + JSON.stringify(menuLabels()));

    await pick("Collapse All Folders");
    expect(open("app") === "false", "the folder closes (" + open("app") + ")");
    expect(open("src") === "true" && open("lib") === "true", "the folders around it stay as they were");
    expect(pane.shadowRoot.activeElement === rowNamed("app"), "the keyboard is back on the folder");
    rowNamed("app").click();
    await settle();
    expect(open("app") === "true" && open("deep") === "false", "a folder under it was closed too (" + open("deep") + ")");

    await rightClick(rowNamed("src"));
    await pick("Collapse All Folders");
    expect(open("src") === "false" && !rowNamed("app"), "src closes over all of it");
    await rightClick(rowNamed("src"));
    await pick("Expand All Folders");
    expect(open("src") === "true" && open("app") === "true" && open("deep") === "true" && open("lib") === "true",
      "Expand All Folders opens it and every folder under it");

    window.__posted.length = 0;
    await rightClick(rowNamed("app"));
    await pick("Copy Relative Path");
    const a = posted("fileAction");
    expect(a.length === 1 && a[0].action === "copyRelativePath" && a[0].path === "src/app" && a[0].dir === true,
      "a folder's item names the folder, as a folder (" + JSON.stringify(a) + ")");
    expect(posted("openFile").length === 0, "and opens nothing");
  `, OPTS);
  assert.deepEqual(v.fails, [], v.fails.join("\n"));
});

test("Shift+F10 and the menu key open the focused row's menu; Escape closes it, the keyboard back on the row", { skip }, async () => {
  const v = await runInChrome(CHROME!, ENTRY, MOUNT + `
    const shell = document.querySelector(".gs-shell");
    const dock = shell.dataset.detailsOpen;
    const main = rowNamed("main.ts");
    main.focus();
    await key("F10", { shiftKey: true });
    expect(!!menu(), "Shift+F10 opens the menu");
    expect(menuLabels()[0] === "Open Changes", "for the focused row (" + JSON.stringify(menuLabels()) + ")");
    expect(pane.shadowRoot.activeElement === menuItem("Open Changes"), "its first item has the keyboard");
    await key("ArrowDown");
    expect(pane.shadowRoot.activeElement === menuItem("Open File"), "↓ walks the items");
    await key("ArrowUp");
    await key("ArrowUp");
    expect(pane.shadowRoot.activeElement === menuItem("Show File History"), "↑ wraps to the last");
    // The key's own contextmenu event, which the browser sends after it, opens no second menu.
    const native = await rightClick(main);
    expect(!native && $$(".fmenu").length === 1, "one menu, and no browser menu");
    await key("Escape");
    expect(!menu(), "Escape closes it");
    expect(pane.shadowRoot.activeElement === main, "the keyboard is back on the row");
    expect(shell.dataset.detailsOpen === dock, "Escape in the menu leaves the details dock as it was");

    const readme = rowNamed("README.md");
    readme.focus();
    await key("ContextMenu");
    expect(!!menu() && menu().getAttribute("aria-label") === "Actions for README.md", "the menu key opens the focused row's menu");
    await key("Tab");
    expect(!menu() && pane.shadowRoot.activeElement === readme, "Tab closes it too, back on the row");
  `, OPTS);
  assert.deepEqual(v.fails, [], v.fails.join("\n"));
});

test("the N commits selected summary's files have the menu too", { skip }, async () => {
  const v = await runInChrome(CHROME!, ENTRY, `
    const sha = (i) => i.toString(16).padStart(4, "0").repeat(10);
    const rows = Array.from({ length: 6 }, (_, i) => ({
      sha: sha(i + 1), shortSha: sha(i + 1).slice(0, 7), column: 0, color: 0, isMerge: false,
      segments: [{ fromColumn: 0, toColumn: 0, color: 0 }],
      subject: "commit " + (i + 1), author: "Ada", authorEmail: "a@example.com",
      authorDate: 1700000000 - i * 3600, refs: [],
    }));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const host = (m) => window.dispatchEvent(new MessageEvent("message", { data: m }));
    host({ type: "graphInit", rows, head: sha(1), totalColumns: 1, hasMore: false, refFilter: null, refList: [] });
    await wait(300);
    const graph = document.querySelector("gitstudio-graph");
    const details = document.querySelector("gitstudio-commit-details");
    const R = (i) => graph.shadowRoot.querySelector('.row[data-sha="' + sha(i) + '"]');
    const click = async (i, mods = {}) => { R(i).dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, cancelable: true, ...mods })); await wait(200); };
    const settle = async () => { await details.updateComplete; await wait(40); };
    await click(2);
    await click(4, { shiftKey: true });
    host({ type: "commitsFiles", shas: [sha(2), sha(3), sha(4)], files: { kind: "stack", files: [
      { path: "src/app/main.ts", status: "M", additions: 7, deletions: 2, from: sha(5), to: sha(2) },
      { path: "gone.txt", status: "D", additions: 0, deletions: 2, from: sha(5), to: sha(2) },
    ] } });
    await settle();
    const dsr = details.shadowRoot;
    expect((dsr.querySelector(".sum-title")?.textContent || "").trim() === "3 commits selected", "the summary is up");
    const row = [...dsr.querySelectorAll('.ftree [role="treeitem"]')].find((r) => r.textContent.includes("main.ts"));
    expect(!!row, "its file row is there");
    const native = row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, composed: true, cancelable: true, clientX: 300, clientY: 300 }));
    await settle();
    expect(!native, "no browser menu over it");
    const labels = [...dsr.querySelectorAll(".fmenu .fmenu-item")].map((b) => b.textContent.trim());
    expect(labels.includes("Open Changes") && labels.includes("Copy Path") && labels.includes("Show File History"), "the menu is up (" + JSON.stringify(labels) + ")");
    window.__posted.length = 0;
    [...dsr.querySelectorAll(".fmenu .fmenu-item")].find((b) => b.textContent.trim() === "Copy Path").click();
    await settle();
    const a = window.__posted.filter((m) => m.type === "fileAction");
    expect(a.length === 1 && a[0].action === "copyPath" && a[0].path === "src/app/main.ts" && a[0].dir === false, "Copy Path asks for it (" + JSON.stringify(a) + ")");
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, composed: true, cancelable: true, clientX: 300, clientY: 300 }));
    await settle();
    window.__posted.length = 0;
    [...dsr.querySelectorAll(".fmenu .fmenu-item")].find((b) => b.textContent.trim() === "Open Changes").click();
    await settle();
    const o = window.__posted.filter((m) => m.type === "openCombinedFile");
    expect(o.length === 1 && o[0].path === "src/app/main.ts" && o[0].from === sha(5), "Open Changes opens its diff across them (" + JSON.stringify(o) + ")");
  `, OPTS);
  assert.deepEqual(v.fails, [], v.fails.join("\n"));
});

test("a refresh under the menu: the same file keeps it, a changed status or another commit closes it, and the keyboard stays in the list", { skip }, async () => {
  const v = await runInChrome(CHROME!, ENTRY, MOUNT + `
    const again = (files, s = sha(0)) => host({ type: "commitDetails", details: {
      kind: "commit", sha: s, shortSha: s.slice(0, 7), parents: [sha(1)],
      author: "Ada", authorEmail: "ada@example.com", authorDate: 1700000000,
      committer: "Ada", committerEmail: "ada@example.com", committerDate: 1700000000,
      subject: "a commit", body: "", refs: [], hasRemote: false, files,
    } });
    const openByKey = async (name) => {
      const r = rowNamed(name);
      r.focus();
      await key("F10", { shiftKey: true }, r);
      expect(!!menu() && pane.shadowRoot.activeElement?.classList.contains("fmenu-item"), "the menu is open and has the keyboard");
    };
    const inList = () => pane.shadowRoot.activeElement?.getAttribute("role") === "treeitem";

    // The same commit re-sent with the file unchanged: the menu stays.
    await openByKey("main.ts");
    await again(FILES.map((f) => ({ ...f })));
    await settle();
    expect(!!menu(), "an unchanged refresh keeps the menu");

    // Its file now deleted: Open File and Reveal no longer apply — the menu closes,
    // and the keyboard goes back to the list, not the page.
    await again(FILES.map((f) => (f.path === "src/app/main.ts" ? { ...f, status: "D" } : f)));
    await settle();
    expect(!menu(), "a status change under the menu closes it");
    expect(inList(), "…and the keyboard is back in the list (" + (pane.shadowRoot.activeElement?.tagName ?? document.activeElement?.tagName) + ")");

    // Another commit arriving while the menu has the keyboard: same.
    await openByKey("README.md");
    await again(FILES, sha(1));
    await settle();
    expect(!menu(), "another commit closes the menu");
    expect(inList(), "…and the keyboard lands on that commit's list (" + (pane.shadowRoot.activeElement?.tagName ?? document.activeElement?.tagName) + ")");
  `, OPTS);
  assert.deepEqual(v.fails, [], v.fails.join("\n"));
});
