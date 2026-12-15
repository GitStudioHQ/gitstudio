import { electron } from "./desktopMainFakeElectron";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { revealWorkingFile, workingTreePath } from "../src/main/editors";
import { removeTempRepo } from "./tmpRepo";

// `editors:revealFile` (#172): a changed file's or folder's "Reveal in Finder"
// in the commit details. The path comes from the renderer, relative to the
// repository, and must never walk out of it — the guard `editors:openFile`
// has, now one function both handlers call (main.ts). Electron is the stub in
// desktopMainFakeElectron.ts, which records shell.showItemInFolder.

const root = realpathSync(mkdtempSync(join(tmpdir(), "gitstudio-reveal-")));
const outside = realpathSync(mkdtempSync(join(tmpdir(), "gitstudio-reveal-outside-")));
after(() => {
  removeTempRepo(root);
  removeTempRepo(outside);
});
mkdirSync(join(root, "src", "app"), { recursive: true });
writeFileSync(join(root, "src", "app", "main.ts"), "x\n");
writeFileSync(join(outside, "secret.txt"), "s\n");
beforeEach(() => {
  electron.shown.length = 0;
});

test("a path inside the repository is its file; anything else is no path at all", () => {
  assert.equal(workingTreePath(root, "src/app/main.ts"), join(root, "src", "app", "main.ts"));
  assert.equal(workingTreePath(root, "src/app"), join(root, "src", "app"), "a folder too");
  assert.equal(workingTreePath(root, "src/../README.md"), join(root, "README.md"), "a `..` that stays inside is inside");
  for (const bad of ["", ".", "..", "../x", "src/../../x", join(outside, "secret.txt"), `..${sep}${outside.split(sep).pop()}${sep}secret.txt`]) {
    assert.equal(workingTreePath(root, bad), undefined, `refused: ${JSON.stringify(bad)}`);
  }
  // A sibling whose name starts with the root's is not inside it.
  assert.equal(workingTreePath(root, `../${root.split(sep).pop()}-evil/x`), undefined);
});

test("Reveal shows a file or folder of the working tree in the file manager", async () => {
  assert.deepEqual(await revealWorkingFile(root, "src/app/main.ts"), { ok: true });
  assert.deepEqual(await revealWorkingFile(root, "src/app"), { ok: true });
  assert.deepEqual(electron.shown, [join(root, "src", "app", "main.ts"), join(root, "src", "app")]);
});

test("Reveal refuses a path outside the repository, one gone from it, and no repository — as notes, showing nothing", async () => {
  const rel = `..${sep}${outside.split(sep).pop()}${sep}secret.txt`;
  const refused = await revealWorkingFile(root, rel);
  assert.equal(refused.ok, false);
  assert.equal(refused.expected, true, "a note, not a defect to report");
  assert.equal(refused.message, `${rel} is not in the working tree any more.`);
  assert.equal((await revealWorkingFile(root, join(outside, "secret.txt"))).ok, false, "an absolute path is refused");
  assert.equal((await revealWorkingFile(root, "")).ok, false);

  const gone = await revealWorkingFile(root, "src/app/deleted.ts");
  assert.deepEqual(gone, { ok: false, expected: true, message: "src/app/deleted.ts is not in the working tree any more." });

  const none = await revealWorkingFile(undefined, "src/app/main.ts");
  assert.deepEqual(none, { ok: false, expected: true, message: "Open a repository first." });
  assert.deepEqual(electron.shown, [], "nothing was shown");
});
