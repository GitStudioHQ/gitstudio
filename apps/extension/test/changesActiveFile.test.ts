// Issue #165: the Changes list lights the row whose diff is open, as the
// Commit Graph's Files changed panel does (#158) — and the HOST keeps that
// true, since it alone sees the editor's tabs. This is the host half
// (CommitViewProvider) over a scripted tab strip: what it tells the page as
// rows are opened, as their diffs' tabs are switched between, routed to the
// comparison and closed. The page half (how the row is lit) is
// changesActiveFilePage.test.ts.

import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  answerWith,
  change,
  commandsRun,
  committedRepo,
  covHost,
  installUris,
  resetRecorders,
  settings,
  Status,
  vs,
  type FakeGitRepoState,
  type Host,
} from "./commitViewCovKit";

installUris();

// The kit's Uris name nothing when printed; a tab is matched to its row by
// its sides' printed form (Uri.toString), so these print as VS Code's do.
type U = { scheme: string; path: string; query: string; fsPath: string };
const printable = (u: U): U =>
  Object.defineProperty(u, "toString", { value: () => `${u.scheme}:${u.path}${u.query ? `?${u.query}` : ""}` });
const uris = vs.Uri as Record<string, (...a: never[]) => U>;
for (const k of ["from", "file", "joinPath"]) {
  const made = uris[k];
  uris[k] = ((...a: never[]) => printable(made(...a))) as never;
}

// ── The editor's tabs, scripted ──────────────────────────────────────────────

interface Tab {
  label: string;
  input: unknown;
}
class Listeners {
  readonly fns = new Set<(v: unknown) => void>();
  readonly event = (fn: (v: unknown) => void) => {
    this.fns.add(fn);
    return { dispose: () => this.fns.delete(fn) };
  };
  fire(): void {
    for (const f of [...this.fns]) f({});
  }
}
const tabsChanged = new Listeners();
const groupsChanged = new Listeners();
const group = { tabs: [] as Tab[], activeTab: undefined as Tab | undefined };
vs.window.tabGroups = {
  get all() {
    return [group];
  },
  get activeTabGroup() {
    return group;
  },
  onDidChangeTabs: tabsChanged.event,
  onDidChangeTabGroups: groupsChanged.event,
};
/** The editor shows `tab` in front (added, or replacing `replace`, as a preview does). */
function show(tab: Tab, replace?: Tab): void {
  const i = replace ? group.tabs.indexOf(replace) : -1;
  if (i >= 0) group.tabs[i] = tab;
  else if (!group.tabs.includes(tab)) group.tabs.push(tab);
  group.activeTab = tab;
  tabsChanged.fire();
}
function close(tab: Tab, front?: Tab): void {
  group.tabs = group.tabs.filter((t) => t !== tab);
  group.activeTab = front ?? group.tabs.at(-1);
  tabsChanged.fire();
}
const diffs = () => commandsRun.filter((c) => c.id === "vscode.diff");
/** The tab VS Code makes for the n-th vscode.diff the host ran (a fresh object, as VS Code's is). */
const tabFor = (n: number): Tab => {
  const [original, modified, title] = diffs()[n - 1].args as [U, U, string];
  return { label: title, input: { original: { ...original, toString: original.toString }, modified: { ...modified, toString: modified.toString } } };
};

// ── Hosts ────────────────────────────────────────────────────────────────────

const cleanups: (() => void)[] = [];
after(() => cleanups.forEach((f) => f()));
beforeEach(() => {
  resetRecorders();
  settings.clear();
  answerWith(() => "ok");
  group.tabs = [];
  group.activeTab = undefined;
});

/**
 * A repository where a.txt is changed in the working tree, and b.txt is
 * staged AND changed again since — a row in Staged and one in Unstaged.
 */
function dirtyRepo(prefix: string) {
  const r = committedRepo(prefix);
  cleanups.push(r.done);
  r.write("a.txt", "a changed\n");
  r.write("b.txt", "b staged\n");
  r.git("add", "b.txt");
  r.write("b.txt", "b staged, then changed again\n");
  return r;
}
function host(root: string, opts?: Parameters<typeof covHost>[1]): Host {
  const h = covHost(root, opts);
  cleanups.push(h.dispose);
  return h;
}
const marks = (h: Host) => h.all("activeFile");
const lastMark = (h: Host) => h.last("activeFile");
async function until(check: () => unknown, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
/** Open a row's diff as the page asks for it, and wait for the editor to be told. */
async function openRow(h: Host, path: string, staged: boolean): Promise<Tab> {
  const before = diffs().length;
  await h.send({ type: "openDiff", path, staged });
  await until(() => diffs().length > before, `the diff of ${path}`);
  return tabFor(diffs().length);
}

test("the row whose diff is open is lit, follows its tab, and goes out when the tab closes", async () => {
  const r = dirtyRepo("active-165-follow");
  const h = host(r.dir);
  await h.idle();

  // A row opened: it is the open one at once, before its tab is even there.
  const a = await openRow(h, "a.txt", false);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "unstaged", path: "a.txt" });
  show(a);
  const settled = marks(h).length;

  // b's staged row: its preview replaces a's.
  const bStaged = await openRow(h, "b.txt", true);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "staged", path: "b.txt" });
  show(bStaged, a);
  assert.equal(marks(h).length, settled + 1, "its tab arriving moves nothing: no word sent");

  // b's unstaged row, kept beside it: the same file, the other group.
  const bUnstaged = await openRow(h, "b.txt", false);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "unstaged", path: "b.txt" });
  show(bUnstaged);

  // Switching between the two diffs of one file moves the light between its two rows.
  show(bStaged);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "staged", path: "b.txt" }, "the staged diff in front: its Staged row");
  show(bUnstaged);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "unstaged", path: "b.txt" }, "the unstaged one: its Unstaged row");

  // An editor of something else in front, the list's diffs still open behind it: the light stays.
  const notes: Tab = { label: "notes.md", input: { uri: uris.file("/notes.md" as never) } };
  show(notes);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "unstaged", path: "b.txt" });

  // Closing the open one hands the light to the list's diff still open; the last closed puts it out.
  close(bUnstaged, notes);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "staged", path: "b.txt" }, "the other diff still open has it");
  close(bStaged, notes);
  assert.deepEqual(lastMark(h), { type: "activeFile" }, "none of the list's diffs open: no light");
  const out = marks(h).length;
  close(notes);
  assert.equal(marks(h).length, out, "nothing to follow: a tab change sends nothing");
});

test("the state the page paints from says which row's diff is open, and only in its own repository", async () => {
  const r = dirtyRepo("active-165-state");
  const h = host(r.dir);
  await h.idle();
  assert.equal(h.last("state")?.activeFile, undefined, "nothing opened: no row lit");

  const a = await openRow(h, "a.txt", false);
  show(a);
  const from = h.posted.length;
  h.provider.requestState();
  await h.idle();
  // Every state the refresh posts says so: the first (the instant paint) and the slow re-post.
  const states = h.posted.slice(from).filter((m) => m.type === "state");
  assert.ok(states.length >= 1, "the refresh posted its state");
  for (const st of states) {
    assert.deepEqual(st.activeFile, { kind: "unstaged", path: "a.txt" }, "a refresh (or a reload of the page) keeps it lit");
  }

  // The same tracker, asked for another repository's open file, has none.
  const tracker = (h.provider as unknown as { openDiffs: { active(root: string): unknown } }).openDiffs;
  assert.equal(tracker.active(`${r.dir}-elsewhere`), undefined);

  close(a);
  h.provider.requestState();
  await h.idle();
  assert.equal(h.last("state")?.activeFile, undefined, "closed: the state lights nothing");
});

test("a diff routed to the comparison keeps its row lit until the comparison closes", async () => {
  const r = dirtyRepo("active-165-comparison");
  const h = host(r.dir);
  await h.idle();
  const native = await openRow(h, "a.txt", false);
  show(native);
  // The default diff viewer routes it: the comparison opens in front, VS Code's tab closes.
  const comparison: Tab = { label: native.label, input: { viewType: "mainThreadWebview-gitstudio.diffView" } };
  show(comparison);
  close(native, comparison);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "unstaged", path: "a.txt" }, "the comparison is its diff");
  close(comparison);
  assert.deepEqual(lastMark(h), { type: "activeFile" });
});

test("with vscode.git attached the row's diff opens on its URIs, and that tab is matched too", async () => {
  const r = dirtyRepo("active-165-native");
  const gitUri = (uri: unknown, ref: string) => {
    const p = (uri as U).fsPath;
    return printable({ scheme: "git", path: p, query: JSON.stringify({ path: p, ref }), fsPath: p });
  };
  const state: FakeGitRepoState = {
    HEAD: { name: "main" },
    indexChanges: [change(r.dir, "b.txt", Status.INDEX_MODIFIED)],
    workingTreeChanges: [change(r.dir, "a.txt", Status.MODIFIED), change(r.dir, "b.txt", Status.MODIFIED)],
    mergeChanges: [],
  };
  // The kit's change() Uris print too, as the host hands them to vscode.diff.
  for (const c of [...state.indexChanges, ...state.workingTreeChanges] as { uri: U }[]) {
    c.uri = printable({ ...c.uri, path: c.uri.fsPath, query: "" });
  }
  const h = host(r.dir, { gitRepo: { state }, gitUri });
  await h.idle();

  const bStaged = await openRow(h, "b.txt", true);
  const bUnstaged = await openRow(h, "b.txt", false);
  assert.equal((bStaged.input as { original: U }).original.scheme, "git", "vscode.git's own URIs");
  show(bStaged);
  show(bUnstaged);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "unstaged", path: "b.txt" });
  show(bStaged);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "staged", path: "b.txt" }, "told apart by their sides");
  close(bStaged, bUnstaged);
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "unstaged", path: "b.txt" });
});

test("a conflicted row opens in the resolver, not a diff: the light is left where it was", async () => {
  const r = dirtyRepo("active-165-conflict");
  const state: FakeGitRepoState = {
    HEAD: { name: "main" },
    indexChanges: [],
    workingTreeChanges: [change(r.dir, "a.txt", Status.MODIFIED)],
    mergeChanges: [change(r.dir, "b.txt", Status.BOTH_MODIFIED)],
  };
  for (const c of [...state.workingTreeChanges, ...state.mergeChanges] as { uri: U }[]) {
    c.uri = printable({ ...c.uri, path: c.uri.fsPath, query: "" });
  }
  const resolved: string[] = [];
  const h = host(r.dir, {
    gitRepo: { state },
    merge: {
      openConflict: async (uri) => {
        resolved.push((uri as U).fsPath);
      },
      showConflicts: async () => {},
      operationVerb: async () => {},
    },
  });
  await h.idle();
  const a = await openRow(h, "a.txt", false);
  show(a);
  const before = marks(h).length;
  await h.send({ type: "openDiff", path: "b.txt", staged: false });
  assert.equal(resolved.length, 1, "the resolver opened");
  assert.equal(marks(h).length, before, "and the list was told nothing new");
  assert.deepEqual(lastMark(h), { type: "activeFile", kind: "unstaged", path: "a.txt" });
});
