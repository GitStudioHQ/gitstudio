// Issue #166, on the page: the Compare panel's Commits tab has a filter box
// like the Files tab's, and typing in it narrows the list to the commits that
// match, a ticket id in a body included. When nothing matches, the list says
// so in words that cannot be read as "this comparison has no commits".
//
// The webview's program lives in a template literal tsc cannot see into, so
// this runs the REAL page render() serves in a windowless Chrome, types with
// real key input, and reads the rows back.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findChrome } from "../../../packages/webview-ui/test/headless";
import { Browser, type Page } from "../../../scripts/merge-e2e/cdp";

type Resolver = { _resolveFilename: (request: unknown, ...rest: unknown[]) => string };
const resolver = Module as unknown as Resolver;
const resolve = resolver._resolveFilename;
resolver._resolveFilename = function (request: unknown, ...rest: unknown[]) {
  return request === "vscode" ? join(__dirname, "vscodeStub.cjs") : resolve.call(this, request, ...rest);
};
// comparePanel.ts imports the shared tokens.css as text (esbuild's "text" loader).
const loaders = (Module as unknown as { _extensions: Record<string, (m: { exports: unknown }, f: string) => void> })._extensions;
loaders[".css"] = (m, f) => {
  m.exports = readFileSync(f, "utf8");
};
/* eslint-disable @typescript-eslint/no-require-imports -- loaded after the stand-in is in place */
const { ComparePanel } = require("../src/compare/comparePanel") as typeof import("../src/compare/comparePanel");
/* eslint-enable @typescript-eslint/no-require-imports */
import type { CompareResult } from "../src/compare/refCompare";
import { jsLiteral } from "../../../scripts/test/js-literal.mjs";

const skip = findChrome() ? false : "no windowless Chrome on this machine (set GS_CHROME)";
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups) await c();
});

const now = Math.floor(Date.now() / 1000);
const commit = (sha: string, subject: string, body: string, author: string, email: string, ago: number) => ({
  sha: sha.padEnd(40, "0"),
  subject,
  body,
  author,
  authorEmail: email,
  authorDate: now - ago,
});
const COMMITS = [
  commit("9e1f0c2", "fix(login): keep the session when the token refreshes", "The refresh raced the logout.\n\nRefs: ABC-123\n", "Maya Chen", "maya@example.com", 3600),
  commit("4b7a9d1", "feat(checkout): validate the card before posting it", "Closes ABC-130\n", "Sam Ortiz", "sam@example.com", 7200),
  commit("c0ffee1", "chore: bump the lockfile", "", "Release Bot", "bot@example.com", 86400),
  commit("1d2e3f4", "docs: the login flow", "Mentions abc-123 in lower case.\n", "Maya Chen", "maya@example.com", 86400 * 2),
];

function result(commits: typeof COMMITS, ahead: number): CompareResult {
  return {
    commits,
    files: [{ path: "src/login.ts", status: "M", additions: 3, deletions: 1 }],
    additions: 3,
    deletions: 1,
    ahead,
    behind: 0,
    filesLeftRef: "b".repeat(40),
    baseKind: "branch",
    headKind: "branch",
  } as unknown as CompareResult;
}

const CODICONS = join(__dirname, "../../../node_modules/@vscode/codicons/dist/codicon.css");

/** The panel's real page, with a vscode API that records what it posts. */
function pageHtml(r: CompareResult): string {
  const self = {
    base: "refs/heads/main",
    head: "refs/heads/release/2.4",
    threeDot: true,
    extensionUri: {},
    panel: { webview: { asWebviewUri: () => pathToFileURL(CODICONS).href, cspSource: "file:" } },
  };
  const html = (ComparePanel.prototype as unknown as { render: (r: CompareResult) => string }).render.call(self, r);
  const stub =
    "window.__posted = []; window.acquireVsCodeApi = function () { return { postMessage: function (m) { window.__posted.push(m); }, getState: function () { return undefined; }, setState: function () {} }; };";
  const out = html
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "")
    .replace('<!DOCTYPE html><html lang="en"><head>', `<!DOCTYPE html><html lang="en"><head><script>${stub}</script>`)
    .replace("</head>\n<body>", '</head>\n<body class="vscode-dark">');
  if (out === html) throw new Error("comparePanel render(): the page's head moved; update the swap");
  return out;
}

async function open(r: CompareResult): Promise<Page> {
  process.env.GS_CHROME = findChrome();
  const browser = await Browser.launch({ width: 900, height: 640 });
  const dir = mkdtempSync(join(tmpdir(), "gs-compare-commit-filter-"));
  cleanups.push(async () => {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const page = await browser.newPage(900, 640, 1);
  const file = join(dir, "compare.html");
  writeFileSync(file, pageHtml(r));
  await browser.goto(page, pathToFileURL(file).href);
  await page.eval(`document.getElementById("seg-commits").click()`);
  return page;
}

/** Focus the filter and type into it with real key input, replacing what is there. */
async function typeFilter(page: Page, text: string): Promise<void> {
  await page.eval(`(function () { var i = document.getElementById("commit-filter"); i.focus(); i.select(); })()`);
  await page.send("Input.insertText", { text });
}

async function key(page: Page, k: string): Promise<void> {
  const base = { key: k, code: k, windowsVirtualKeyCode: k === "Escape" ? 27 : 0 };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

const subjects = (page: Page) =>
  page.eval<string[]>(`Array.from(document.querySelectorAll("#commits-list .cmp-commit .subject")).map(function (n) { return n.textContent; })`);
const shown = (page: Page, id: string) =>
  page.eval<string>(`(function () { var n = document.getElementById(${jsLiteral(id)}); return n && !n.hidden && n.offsetParent !== null ? n.textContent.trim() : ""; })()`);
const visible = (page: Page, id: string) =>
  page.eval<boolean>(`(function () { var n = document.getElementById(${jsLiteral(id)}); return !!n && n.getBoundingClientRect().height > 0; })()`);

test("typing a ticket id narrows the commits to those whose message holds it; Escape brings them all back", { skip }, async () => {
  const page = await open(result(COMMITS, COMMITS.length));
  assert.equal((await subjects(page)).length, 4, "every commit, before any filter");
  assert.equal(await visible(page, "commit-filter"), true, "the filter box is on the Commits tab");
  assert.equal(
    await page.eval<string>(`document.getElementById("commit-filter").placeholder`),
    "Filter commits by message, SHA or author…",
  );

  await typeFilter(page, "ABC-123");
  assert.deepEqual(await subjects(page), [COMMITS[0].subject, COMMITS[3].subject], "a body match, in either case");
  assert.equal(await shown(page, "commit-count"), "2 of 4 commits match");
  assert.equal(
    await page.eval<string>(`document.querySelector("#commits-list .cmp-commit .hit").textContent`),
    "Refs: ABC-123",
    "a row found by its body shows the line that matched",
  );
  assert.equal(await shown(page, "commits-nomatch"), "");

  await typeFilter(page, "c0ffee");
  assert.deepEqual(await subjects(page), [COMMITS[2].subject], "an abbreviated sha");
  assert.deepEqual(
    await page.eval<string[]>(`Array.from(document.querySelectorAll("#commits-list .csha .hl")).map(function (n) { return n.textContent; })`),
    ["c0ffee"],
    "only the sha's matching start is lit",
  );
  await typeFilter(page, "1");
  assert.deepEqual(
    await page.eval<string[]>(`Array.from(document.querySelectorAll("#commits-list .csha")).filter(function (n) { return n.querySelector(".hl"); }).map(function (n) { return n.innerHTML; })`),
    ['<span class="hl">1</span>d2e3f4'],
    "a sha that merely holds the text elsewhere is not lit (9e1f0c2, c0ffee1)",
  );
  await typeFilter(page, "sam@example");
  assert.deepEqual(await subjects(page), [COMMITS[1].subject], "an author's email");

  await typeFilter(page, "ZZZ-999");
  assert.deepEqual(await subjects(page), []);
  assert.equal(await shown(page, "commits-nomatch"), "No commit in this comparison matches “ZZZ-999”.");
  assert.equal(await shown(page, "commits-empty"), "", "not the words for a comparison without commits");
  assert.equal(await shown(page, "commit-count"), "0 of 4 commits match");

  await key(page, "Escape");
  assert.equal(await page.eval<string>(`document.getElementById("commit-filter").value`), "");
  assert.equal((await subjects(page)).length, 4, "Escape clears the filter");
  assert.equal(await shown(page, "commits-nomatch"), "");
  assert.equal(await shown(page, "commit-count"), "");
  assert.deepEqual(page.errors, []);
});

test("Escape clears the Files tab's filter too", { skip }, async () => {
  const page = await open(result(COMMITS, COMMITS.length));
  await page.eval(`document.getElementById("seg-files").click()`);
  await page.eval(`(function () { var i = document.getElementById("file-filter"); i.focus(); })()`);
  await page.send("Input.insertText", { text: "nothing-like-it" });
  assert.ok(await shown(page, "files-nomatch"));
  await key(page, "Escape");
  assert.equal(await page.eval<string>(`document.getElementById("file-filter").value`), "");
  assert.equal(await shown(page, "files-nomatch"), "");
});

test("a comparison with no commits says so, with no filter box over nothing", { skip }, async () => {
  const page = await open(result([], 0));
  assert.equal(await visible(page, "commit-filter"), false);
  assert.match(await shown(page, "commits-empty"), /^No commits/);
});

test("a capped list asks the host to search the whole range, and shows its answer", { skip }, async () => {
  // The page holds 4 of 900 commits: what it can filter is not the answer.
  const page = await open(result(COMMITS, 900));
  assert.equal(await shown(page, "commits-note"), "Showing the 4 most recent of 900 commits.");
  await typeFilter(page, "ABC-777");
  assert.equal(await shown(page, "commit-count"), "Searching all 900 commits…");
  assert.equal(await shown(page, "commits-nomatch"), "", "no verdict before the whole range is read");
  await page.waitFor(`window.__posted.some(function (m) { return m.type === "searchCommits"; })`, 3000);
  const asked = await page.eval<{ query: string; seq: number; token: string }>(
    `window.__posted.filter(function (m) { return m.type === "searchCommits"; }).pop()`,
  );
  assert.equal(asked.query, "ABC-777");
  const old = commit("5a5a5a5", "fix: the old one", "Refs: ABC-777\n", "Maya Chen", "maya@example.com", 86400 * 90);
  const row = { sha: old.sha, subject: old.subject, body: "Refs: ABC-777", author: old.author, authorEmail: old.authorEmail, rel: "3 months ago" };
  // An answer about another page (the html was replaced meanwhile) is not this page's.
  await page.eval(
    `window.postMessage(${jsLiteral({ type: "commitSearch", seq: asked.seq, token: "another-page", query: asked.query, failed: false, commits: [], total: 0 })}, "*")`,
  );
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await shown(page, "commit-count"), "Searching all 900 commits…", "a stale answer is ignored");
  await page.eval(
    `window.postMessage(${jsLiteral({ type: "commitSearch", seq: asked.seq, token: asked.token, query: asked.query, failed: false, commits: [row], total: 1, searched: 900 })}, "*")`,
  );
  await page.waitFor(`document.querySelectorAll("#commits-list .cmp-commit").length === 1`, 3000);
  assert.deepEqual(await subjects(page), ["fix: the old one"]);
  assert.equal(await shown(page, "commit-count"), "1 of 900 commits match");

  // The whole range searched and nothing found: now the verdict.
  await typeFilter(page, "ZZZ-999");
  await page.waitFor(`window.__posted.filter(function (m) { return m.type === "searchCommits"; }).length >= 2`, 3000);
  const again = await page.eval<{ seq: number; token: string }>(`window.__posted.filter(function (m) { return m.type === "searchCommits"; }).pop()`);
  await page.eval(
    `window.postMessage(${jsLiteral({ type: "commitSearch", seq: again.seq, token: again.token, query: "ZZZ-999", failed: false, commits: [], total: 0, searched: 900 })}, "*")`,
  );
  await page.waitFor(`!document.getElementById("commits-nomatch").hidden`, 3000);
  assert.equal(await shown(page, "commits-nomatch"), "No commit in this comparison matches “ZZZ-999”.");

  // A search the host could not run: the page says how far it looked.
  await typeFilter(page, "QQQ-1");
  await page.waitFor(`window.__posted.filter(function (m) { return m.type === "searchCommits"; }).length >= 3`, 3000);
  const third = await page.eval<{ seq: number; token: string }>(`window.__posted.filter(function (m) { return m.type === "searchCommits"; }).pop()`);
  await page.eval(
    `window.postMessage(${jsLiteral({ type: "commitSearch", seq: third.seq, token: third.token, query: "QQQ-1", failed: true, commits: [], total: 0 })}, "*")`,
  );
  await page.waitFor(`!document.getElementById("commits-nomatch").hidden`, 3000);
  assert.equal(await shown(page, "commits-nomatch"), "None of the 4 most recent commits matches “QQQ-1”.");
  // A search the host bounded (the newest COMPARE_SEARCH_LIMIT commits): the
  // verdict is about the commits it read, and says how many.
  await typeFilter(page, "WWW-2");
  await page.waitFor(`window.__posted.filter(function (m) { return m.type === "searchCommits"; }).length >= 4`, 3000);
  const fourth = await page.eval<{ seq: number; token: string }>(`window.__posted.filter(function (m) { return m.type === "searchCommits"; }).pop()`);
  await page.eval(
    `window.postMessage(${jsLiteral({ type: "commitSearch", seq: fourth.seq, token: fourth.token, query: "WWW-2", failed: false, commits: [], total: 0, searched: 300 })}, "*")`,
  );
  await page.waitFor(`document.getElementById("commits-nomatch").textContent.indexOf("300") >= 0`, 3000);
  assert.equal(await shown(page, "commits-nomatch"), "None of the 300 most recent commits matches “WWW-2”.");
  assert.deepEqual(page.errors, []);
});

test("past the host's bound the count is about what it reads, and Escape mid-composition keeps the text", { skip }, async () => {
  const page = await open(result(COMMITS, 30000));
  await typeFilter(page, "ABC-123");
  assert.equal(await shown(page, "commit-count"), "Searching the 20000 most recent commits…");
  await page.waitFor(`window.__posted.some(function (m) { return m.type === "searchCommits"; })`, 3000);
  const row = { sha: COMMITS[0].sha, subject: COMMITS[0].subject, body: "Refs: ABC-123", author: "Maya Chen", authorEmail: "maya@example.com", rel: "1 hour ago" };
  await page.eval(
    `(function (a) { var m = ${jsLiteral({ type: "commitSearch", query: "ABC-123", failed: false, commits: [row], total: 1, searched: 20000 })}; m.seq = a.seq; m.token = a.token; window.postMessage(m, "*"); })(window.__posted.filter(function (m) { return m.type === "searchCommits"; }).pop())`,
  );
  await page.waitFor(`document.getElementById("commit-count").textContent.indexOf("1 of") === 0`, 3000);
  assert.equal(await shown(page, "commit-count"), "1 of 20000 commits match");
  // An IME composition: Escape cancels the composition, not the filter.
  await page.eval(`(function () { var i = document.getElementById("commit-filter"); i.focus(); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true })); })()`);
  assert.equal(await page.eval<string>(`document.getElementById("commit-filter").value`), "ABC-123");
  assert.deepEqual(page.errors, []);
});

test("a file's patch is taken only from the page that asked for it", { skip }, async () => {
  const page = await open(result(COMMITS, 4));
  await page.eval(`(function () {
    var f = document.querySelector('.file[data-path="src/login.ts"]');
    if (!f.classList.contains("open")) toggleFile(f); else loadDiffInto(f);
  })()`);
  await page.waitFor(`window.__posted.some(function (m) { return m.type === "loadFileDiff"; })`, 3000);
  const patch = "diff --git a/src/login.ts b/src/login.ts\n--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1 @@\n-old line\n+new line\n";
  // A patch asked for by a page a swap has since replaced: not this page's.
  await page.eval(`window.postMessage(${jsLiteral({ type: "fileDiff", path: "src/login.ts", patch: patch.replace("new line", "REVERSED"), token: "another-page" })}, "*")`);
  await new Promise((r) => setTimeout(r, 100));
  const body = () => page.eval<string>(`document.querySelector('.file[data-path="src/login.ts"] .file-body').textContent`);
  assert.doesNotMatch(await body(), /REVERSED/);
  await page.eval(`(function (a) { window.postMessage({ type: "fileDiff", path: "src/login.ts", patch: ${jsLiteral(patch)}, token: a.token }, "*"); })(window.__posted.filter(function (m) { return m.type === "loadFileDiff"; }).pop())`);
  await page.waitFor(`document.querySelector('.file[data-path="src/login.ts"] .file-body').textContent.indexOf("new line") >= 0`, 3000);
  assert.deepEqual(page.errors, []);
});
