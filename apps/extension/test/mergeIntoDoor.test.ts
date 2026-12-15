// "Merge 'x' into…" (issue #173) through the REAL extension door — the
// command the Changes view's branch menu, the Commit Graph's chips and the
// palette run — and the REAL Undo ledger, against real git.
//
// The plans are pinned kind by kind in packages/git-service/test/
// mergeInto.test.ts. This is what the person sees and gets: which branch the
// picker offers (the checked-out one first, and said to be), which question
// is asked for each kind, what each answer does to the repository, what the
// envelope records, and that Undo puts it back — the fast-forwarded branch
// alone, never HEAD or the working tree.
//
// The runner cannot load VS Code: vscodeStub.cjs stands in and records every
// message; the dialog host answers each question from the test's script.

import Module from "node:module";
import { join } from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

type Resolver = { _resolveFilename: (request: unknown, ...rest: unknown[]) => string };
const resolver = Module as unknown as Resolver;
const resolve = resolver._resolveFilename;
resolver._resolveFilename = function (request: unknown, ...rest: unknown[]) {
  return request === "vscode" ? join(__dirname, "vscodeStub.cjs") : resolve.call(this, request, ...rest);
};

/* eslint-disable @typescript-eslint/no-require-imports -- loaded after the stand-in is in place */
const vscode = require("vscode") as {
  __said: { kind: string; message: string }[];
  window: { showInformationMessage: (message: string, ...items: string[]) => Promise<string | undefined> };
};
const { registerDialogHost } = require("../src/ui/dialogs") as typeof import("../src/ui/dialogs");
const branchActions = require("../src/views/branchActions") as typeof import("../src/views/branchActions");
const { UndoLedger } = require("../src/undo/undoLedger") as typeof import("../src/undo/undoLedger");
const { GitContext } = require("@gitstudio/git-service/GitContext") as typeof import("@gitstudio/git-service/GitContext");
/* eslint-enable @typescript-eslint/no-require-imports */
import type { DialogSpec } from "../src/ui/dialogs";

const cfg = join(mkdtempSync(join(tmpdir(), "gs-ext-merge-into-cfg-")), "config");
writeFileSync(cfg, "");
process.env.GIT_CONFIG_GLOBAL = cfg;
process.env.GIT_CONFIG_SYSTEM = cfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_OPTIONAL_LOCKS = "0";

const scratch = mkdtempSync(join(tmpdir(), "gs-ext-merge-into-"));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
let seq = 0;

// ── The dialog host: every question is recorded and answered by `answer`. ──
let asked: DialogSpec[] = [];
let answer: (spec: DialogSpec) => string | undefined = () => undefined;
registerDialogHost({
  show: async (spec) => {
    asked.push(spec);
    const v = answer(spec);
    return v === undefined ? undefined : { value: v };
  },
});

// A toast's buttons: what the person presses on an information message that
// offers some — none, unless a test says.
const plainInfo = vscode.window.showInformationMessage;
let pressOnInfo: (message: string, items: string[]) => string | undefined = () => undefined;
vscode.window.showInformationMessage = (message: string, ...items: string[]) => {
  void plainInfo(message, ...items);
  return Promise.resolve(items.length ? pressOnInfo(message, items) : undefined);
};

const at =
  (cwd: string) =>
  (...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

interface Cell {
  dir: string;
  git: (...a: string[]) => string;
  ctx: InstanceType<typeof GitContext>;
  repos: never;
  ledger: InstanceType<typeof UndoLedger>;
}

const opened: InstanceType<typeof GitContext>[] = [];
after(() => {
  for (const c of opened) c.dispose();
});

/**
 * main (f.txt = "base"); feature off main with two commits of its own; HEAD
 * on feature. `env/staging` sits at main — an environment's branch, not
 * checked out.
 */
function cell(): Cell {
  const dir = join(scratch, `c${++seq}`);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  const git = at(dir);
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"], ["gc.auto", "0"]]) {
    git("config", k, v);
  }
  writeFileSync(join(dir, "f.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("branch", "-q", "env/staging");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "g.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "feature one");
  writeFileSync(join(dir, "g.txt"), "two\n");
  git("commit", "-qam", "feature two");
  const ctx = new GitContext({ root: dir });
  opened.push(ctx);
  const entry = { ctx, root: dir };
  const state = new Map<string, unknown>();
  const context = {
    workspaceState: {
      get: (k: string) => state.get(k),
      update: async (k: string, v: unknown) => void state.set(k, v),
    },
  };
  let ledger: InstanceType<typeof UndoLedger> | undefined;
  const repos = { getActive: () => entry, getAll: () => [entry], getUndoLedger: () => ledger } as never;
  ledger = new UndoLedger(repos, context as never);
  return { dir, git, ctx, repos, ledger };
}

/** main moves on by a commit of its own, without being checked out. */
function mainMovesOn(c: Cell, file = "h.txt", text = "main's own\n"): void {
  c.git("checkout", "-q", "main");
  writeFileSync(join(c.dir, file), text);
  c.git("add", ".");
  c.git("commit", "-qm", "main's own");
  c.git("checkout", "-q", "feature");
}

function reset(): void {
  asked = [];
  vscode.__said.length = 0;
  pressOnInfo = () => undefined;
}
const node = (name: string, type = "head") => ({ ref: { name, type, sha: "" } });
const said = (kind: string): string[] => vscode.__said.filter((m) => m.kind === kind).map((m) => m.message);
const titles = (): string[] => asked.map((s) => s.title);
/** Pick `target` at the picker; answer every confirm with OK. */
const into = (target: string) => (spec: DialogSpec): string | undefined =>
  spec.kind === "pick" ? target : spec.kind === "confirm" ? "ok" : undefined;
async function until(ok: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), what);
}

test("the picker: local branches only, the checked-out one first and said to be, never the source itself", async () => {
  const c = cell();
  c.git("tag", "v1", "main");
  reset();
  answer = () => undefined; // dismissed
  await branchActions.mergeBranchInto(c.repos, node("main"), () => assert.fail("nothing ran"));
  const pick = asked[0] as DialogSpec & { kind: "pick" };
  assert.equal(pick.kind, "pick");
  assert.equal(pick.title, "Merge 'main' into…");
  assert.deepEqual(pick.choices.map((ch) => ch.id), ["refs/heads/feature", "refs/heads/env/staging"]);
  assert.equal(pick.choices[0].detail, "current");
  assert.deepEqual(vscode.__said, [], "dismissed: nothing said");

  // A tag is merged too, and every branch is a target for it.
  reset();
  await branchActions.mergeBranchInto(c.repos, node("v1", "tag"), () => {});
  assert.equal(asked[0].title, "Merge 'v1' into…");
  assert.deepEqual((asked[0] as DialogSpec & { kind: "pick" }).choices.map((ch) => ch.id), [
    "refs/heads/feature",
    "refs/heads/env/staging",
    "refs/heads/main",
  ]);
});

test("fast-forward: asked, the branch moves alone — no checkout, the working tree untouched — and Undo puts it back", async () => {
  const c = cell();
  writeFileSync(join(c.dir, "g.txt"), "my uncommitted edit\n");
  const before = c.git("rev-parse", "refs/heads/env/staging");
  reset();
  answer = into("refs/heads/env/staging");
  let refreshed = 0;
  await branchActions.mergeBranchInto(c.repos, node("feature"), () => void refreshed++);
  assert.deepEqual(titles(), ["Merge 'feature' into…", "Fast-forward 'env/staging' to 'feature'?"]);
  const q = asked[1] as DialogSpec & { kind: "confirm" };
  assert.equal(q.confirmLabel, "Fast-forward");
  assert.match(q.message, /moves forward 2 commits to 'feature' — no merge commit/);
  assert.equal(c.git("rev-parse", "refs/heads/env/staging"), c.git("rev-parse", "refs/heads/feature"));
  assert.equal(c.git("symbolic-ref", "HEAD"), "refs/heads/feature", "nothing was checked out");
  assert.equal(readFileSync(join(c.dir, "g.txt"), "utf8"), "my uncommitted edit\n");
  assert.deepEqual(said("status"), ["$(check) Fast-forwarded env/staging to feature"]);
  assert.ok(said("info").includes("GitStudio: Merge 'feature' into env/staging — done."), said("info").join(" | "));
  assert.deepEqual(said("error"), []);
  assert.equal(refreshed, 1);

  reset();
  answer = (spec) => (spec.kind === "confirm" && /^Undo "Merge 'feature' into env\/staging"\?$/.test(spec.title) ? "ok" : undefined);
  await c.ledger.undoLast();
  assert.deepEqual(titles(), ["Undo \"Merge 'feature' into env/staging\"?"]);
  assert.equal(c.git("rev-parse", "refs/heads/env/staging"), before, "Undo put the branch back");
  assert.equal(c.git("symbolic-ref", "HEAD"), "refs/heads/feature");
  assert.equal(readFileSync(join(c.dir, "g.txt"), "utf8"), "my uncommitted edit\n", "and never touched the working tree");
  assert.deepEqual(said("error"), []);
});

test("fast-forward: a target that moved while the question was open is left alone, and nothing is recorded", async () => {
  const c = cell();
  reset();
  let moved = "";
  answer = (spec) => {
    if (spec.kind === "pick") return "refs/heads/env/staging";
    // Someone else's commit lands on env/staging while the question is open.
    const tip = c.git("rev-parse", "refs/heads/env/staging");
    moved = c.git("commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "someone else's");
    c.git("update-ref", "refs/heads/env/staging", moved);
    return "ok";
  };
  await branchActions.mergeBranchInto(c.repos, node("feature"), () => assert.fail("nothing ran"));
  assert.equal(c.git("rev-parse", "refs/heads/env/staging"), moved, "untouched");
  assert.ok(said("warning").some((m) => /'env\/staging' moved while you were being asked .* Nothing was merged — try again\./.test(m)), said("warning").join(" | "));
  reset();
  await c.ledger.undoLast();
  assert.ok(said("info").includes("GitStudio: Nothing to undo."), said("info").join(" | "));
});

test("the checked-out branch as the target: the ordinary merge door, its question and all", async () => {
  const c = cell();
  c.git("checkout", "-q", "main");
  reset();
  answer = into("refs/heads/main");
  await branchActions.mergeBranchInto(c.repos, node("feature"), () => {});
  assert.deepEqual(titles(), ["Merge 'feature' into…", "Merge feature into the current branch?"]);
  assert.equal(c.git("rev-parse", "HEAD"), c.git("rev-parse", "refs/heads/feature"), "git fast-forwarded it, as a merge does");
  assert.equal(c.git("symbolic-ref", "HEAD"), "refs/heads/main");
});

test("up to date: said, nothing more is asked, and nothing is recorded", async () => {
  const c = cell();
  reset();
  answer = into("refs/heads/main");
  await branchActions.mergeBranchInto(c.repos, node("env/staging"), () => assert.fail("nothing ran"));
  assert.deepEqual(titles(), ["Merge 'env/staging' into…"]);
  assert.deepEqual(said("info"), ["GitStudio: 'main' already has every commit on 'env/staging'. Nothing to merge."]);
  reset();
  await c.ledger.undoLast();
  assert.ok(said("info").includes("GitStudio: Nothing to undo."));
});

test("a target checked out in another worktree: refused, with where, before anything is asked", async () => {
  const c = cell();
  const wt = join(scratch, `wt${++seq}`);
  c.git("worktree", "add", "-q", wt, "env/staging");
  const before = c.git("rev-parse", "refs/heads/env/staging");
  reset();
  answer = into("refs/heads/env/staging");
  await branchActions.mergeBranchInto(c.repos, node("feature"), () => assert.fail("nothing ran"));
  assert.deepEqual(titles(), ["Merge 'feature' into…"]);
  assert.ok(
    said("warning").some((m) => m.includes(`'env/staging' is checked out in the worktree at ${realpathSync.native(wt)}`)),
    said("warning").join(" | "),
  );
  assert.equal(c.git("rev-parse", "refs/heads/env/staging"), before);
});

test("needs a merge commit: asked once, checked out, merged with git's message, and the way back offered — and taken", async () => {
  const c = cell();
  mainMovesOn(c);
  reset();
  answer = into("refs/heads/main");
  pressOnInfo = (message, items) => (/^GitStudio: Merged feature into main\.$/.test(message) ? items[0] : undefined);
  await branchActions.mergeBranchInto(c.repos, node("feature"), () => {});
  assert.deepEqual(titles(), ["Merge 'feature' into…", "Check out 'main' and merge 'feature' into it?"]);
  const q = asked[1] as DialogSpec & { kind: "confirm" };
  assert.equal(q.confirmLabel, "Check Out and Merge");
  assert.match(q.message, /Afterwards you can switch back to 'feature'\.$/);
  // main got a merge commit of both sides, in git's own words.
  assert.equal(c.git("rev-list", "--parents", "-n", "1", "refs/heads/main").split(" ").length, 3, "a merge commit");
  assert.equal(c.git("log", "-1", "--format=%s", "refs/heads/main"), "Merge branch 'feature'");
  assert.ok(said("info").includes("GitStudio: Merged feature into main."), said("info").join(" | "));
  assert.ok(said("info").includes("GitStudio: Merge feature — done."), "under Undo");
  // Switch Back to 'feature' was pressed.
  await until(() => c.git("symbolic-ref", "HEAD") === "refs/heads/feature", "back on feature");
  assert.deepEqual(said("error"), []);
});

test("needs a merge commit, left on the target when the way back is not taken; Undo takes the merge back", async () => {
  const c = cell();
  mainMovesOn(c);
  const before = c.git("rev-parse", "refs/heads/main");
  reset();
  answer = into("refs/heads/main");
  await branchActions.mergeBranchInto(c.repos, node("feature"), () => {});
  assert.equal(c.git("symbolic-ref", "HEAD"), "refs/heads/main", "on the target: the offer is only an offer");
  reset();
  answer = (spec) => (spec.kind === "confirm" && /^Undo "Merge feature"\?$/.test(spec.title) ? "ok" : undefined);
  await c.ledger.undoLast();
  assert.equal(c.git("rev-parse", "refs/heads/main"), before, "the merge is gone");
});

test("needs a merge commit, and it conflicts: paused for the person on the target — no way back offered", async () => {
  const c = cell();
  mainMovesOn(c, "g.txt", "main's own g\n");
  reset();
  answer = into("refs/heads/main");
  pressOnInfo = (_message, items) => {
    assert.ok(!items.some((i) => /Switch back/.test(i)), "nothing to switch back to mid-merge");
    return undefined;
  };
  await branchActions.mergeBranchInto(c.repos, node("feature"), () => {});
  assert.equal(c.git("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.ok(c.git("rev-parse", "-q", "--verify", "MERGE_HEAD"), "stopped in the merge");
  assert.ok(said("warning").some((m) => /Merge hit conflicts\. Resolve them, then continue or abort\./.test(m)), said("warning").join(" | "));
  assert.ok(!said("info").some((m) => /Merged feature into main/.test(m)), said("info").join(" | "));
  assert.deepEqual(said("error"), []);
});

test("needs a merge commit, with work in the checkout's way: Stash & Retry is asked, and Cancel runs nothing", async () => {
  const c = cell();
  mainMovesOn(c);
  writeFileSync(join(c.dir, "h.txt"), "untracked here, tracked on main\n");
  reset();
  answer = (spec) => (spec.kind === "pick" && /^Merge /.test(spec.title) ? "refs/heads/main" : spec.kind === "confirm" ? "ok" : undefined);
  await branchActions.mergeBranchInto(c.repos, node("feature"), () => {});
  assert.deepEqual(titles(), [
    "Merge 'feature' into…",
    "Check out 'main' and merge 'feature' into it?",
    "Your uncommitted changes are in the way",
  ]);
  assert.equal(c.git("symbolic-ref", "HEAD"), "refs/heads/feature", "cancelled: still where it was");
  assert.equal(readFileSync(join(c.dir, "h.txt"), "utf8"), "untracked here, tracked on main\n");
  assert.deepEqual(said("error"), []);
});

test("from the palette, with no node: the source is picked, then the target", async () => {
  const c = cell();
  reset();
  answer = (spec) =>
    spec.kind === "pick"
      ? spec.title === "Merge Branch into…"
        ? "refs/heads/feature"
        : "refs/heads/env/staging"
      : spec.kind === "confirm"
        ? "ok"
        : undefined;
  await branchActions.mergeBranchInto(c.repos, undefined, () => {});
  assert.deepEqual(titles(), ["Merge Branch into…", "Merge 'feature' into…", "Fast-forward 'env/staging' to 'feature'?"]);
  const source = asked[0] as DialogSpec & { kind: "pick" };
  assert.deepEqual(source.choices.map((ch) => ch.id), ["refs/heads/env/staging", "refs/heads/feature", "refs/heads/main"]);
  assert.equal(c.git("rev-parse", "refs/heads/env/staging"), c.git("rev-parse", "refs/heads/feature"));
});

test("with no repository open: said, nothing asked", async () => {
  reset();
  const none = { getActive: () => undefined, getAll: () => [], getUndoLedger: () => undefined } as never;
  await branchActions.mergeBranchInto(none, node("main"), () => assert.fail("nothing ran"));
  assert.deepEqual(asked, []);
  assert.deepEqual(said("info"), ["GitStudio: No repository is open."]);
});
