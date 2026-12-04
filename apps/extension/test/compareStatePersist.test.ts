import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import "./webviewL10n";

// Issue #24's second half: surviving the repaints that MUST happen. When the
// comparison really changed, the webview's html is replaced and every module
// variable resets — so the open diffs, the filter, the layout all ride
// `vscode.setState`/`getState`, which also survives the panel being hidden
// and restored across an editor restart.
//
// The state block lives inside the webview's template-literal script, where
// tsc cannot see it. These tests extract the REAL block (from `const SAVED`
// through the last `SAVED.`-seeded declaration) and execute it against a
// stubbed `vscode`, pinning both directions: a saved shape is adopted, and
// interacting writes back exactly the shape a later boot expects.

const src = readFileSync(join(__dirname, "../src/compare/comparePanel.ts"), "utf8");

interface Bag {
  openPaths: Set<string>;
  diffMode: string;
  showTree: boolean;
  filter: string;
  commitFilter: string;
  saveViewState: () => void;
}

function boot(state: unknown): { bag: Bag; written: unknown[] } {
  const start = src.indexOf("const SAVED = (function ()");
  assert.ok(start > 0, "the SAVED block exists");
  const endAnchor = 'let filter = typeof SAVED.filter === "string" ? SAVED.filter : "";';
  const end = src.indexOf(endAnchor);
  assert.ok(end > start, "and ends where it always has");
  const body =
    src.slice(start, end + endAnchor.length) +
    "\nreturn { openPaths, diffMode, showTree, filter, commitFilter, saveViewState };";
  const written: unknown[] = [];
  const vscode = {
    getState: () => state,
    setState: (s: unknown) => written.push(s),
  };
  const bag = new Function("vscode", body)(vscode) as Bag;
  return { bag, written };
}

test("a saved state is adopted wholesale on boot", () => {
  const { bag } = boot({
    open: ["src/a.ts", "src/b.ts"],
    filter: "render",
    commitFilter: "ABC-123",
    diffMode: "split",
    showTree: false,
  });
  assert.deepEqual([...bag.openPaths], ["src/a.ts", "src/b.ts"], "the expanded diffs come back");
  assert.equal(bag.filter, "render", "the filter comes back");
  assert.equal(bag.commitFilter, "ABC-123", "and so does the Commits filter (issue #166)");
  assert.equal(bag.diffMode, "split");
  assert.equal(bag.showTree, false);
});

test("a first boot (no state) starts clean without throwing", () => {
  const { bag } = boot(undefined);
  assert.equal(bag.openPaths.size, 0);
  assert.equal(bag.diffMode, "unified", "unified is the default");
  assert.equal(bag.showTree, true, "the tree starts visible");
  assert.equal(bag.filter, "");
  assert.equal(bag.commitFilter, "");
});

test("garbage state degrades to defaults rather than a broken panel", () => {
  const { bag } = boot({ open: "not-an-array", diffMode: 7, showTree: "maybe", filter: null, commitFilter: 42 });
  assert.equal(bag.openPaths.size, 0);
  assert.equal(bag.diffMode, "unified");
  assert.equal(bag.filter, "");
  assert.equal(bag.commitFilter, "");
});

test("saveViewState writes exactly the shape the next boot reads", () => {
  const { bag, written } = boot({ open: ["x.ts"], filter: "q", commitFilter: "Maya", diffMode: "split", showTree: true });
  bag.saveViewState();
  assert.equal(written.length, 1);
  // Round-trip: feed the written state to a fresh boot and get the same bag.
  const again = boot(written[0]).bag;
  assert.deepEqual([...again.openPaths], [...bag.openPaths]);
  assert.equal(again.filter, bag.filter);
  assert.equal(again.commitFilter, "Maya");
  assert.equal(again.diffMode, bag.diffMode);
  assert.equal(again.showTree, bag.showTree);
});

test("Collapse all saves the empty set, so the next real repaint does not re-expand", () => {
  // The one open-set mutation that did not save. Every toggle wrote the set
  // back; Collapse all cleared the live set and left the saved one holding
  // every path — so the next repaint that had to happen (a new commit on the
  // compared branch) reopened everything just collapsed. The REAL handler is
  // extracted and run against the real boot's set + saver.
  const { bag, written } = boot({ open: ["src/a.ts", "src/b.ts"] });
  const start = src.indexOf('$("collapse-all").onclick = () => {');
  assert.ok(start > 0, "the Collapse all handler exists");
  const end = src.indexOf("\n};", start);
  const body = src.slice(start, end + 3);
  const target: { onclick?: () => void } = {};
  new Function("$", "document", "openPaths", "saveViewState", body)(
    () => target,
    { querySelectorAll: () => [] },
    bag.openPaths,
    bag.saveViewState,
  );
  assert.ok(target.onclick, "the handler was installed");
  target.onclick!();
  assert.equal(bag.openPaths.size, 0, "the live set is empty");
  assert.deepEqual(
    (written.at(-1) as { open: string[] } | undefined)?.open,
    [],
    "and the SAVED set is too — a later boot starts with nothing open",
  );
});

test("a getState that THROWS (restored serialized panel) still boots", () => {
  const start = src.indexOf("const SAVED = (function ()");
  const endAnchor = 'let filter = typeof SAVED.filter === "string" ? SAVED.filter : "";';
  const end = src.indexOf(endAnchor);
  const body =
    src.slice(start, end + endAnchor.length) +
    "\nreturn { openPaths, diffMode, showTree, filter };";
  const vscode = {
    getState: () => {
      throw new Error("acquireVsCodeApi state unavailable");
    },
    setState: () => {},
  };
  const bag = new Function("vscode", body)(vscode) as Bag;
  assert.equal(bag.diffMode, "unified", "the try/catch seed holds");
});
