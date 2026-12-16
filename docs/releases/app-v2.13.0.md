# GitStudio 2.13.0

Thanks to @billdwhite for six of the changes in this release (#170, #171,
#174, #175, #176, #177).

### Added
- **Merge a branch into any branch, not only the one you are on.** "Merge
  feature into…" is in a branch's, a remote branch's and a tag's ⋯ menu, and
  on a graph label. It asks which local branch to merge into.
  - A branch with nothing of its own is fast-forwarded where it stands,
    without a checkout, and Undo puts it back.
  - A branch that needs a merge commit is checked out and merged, then offers
    to switch you back.

  (#173)
- **A menu for a changed file or folder in a commit's details.** It offers
  Open Changes, Open File, Reveal in Finder (Show in Explorer, Show in file
  manager), Copy Path and Copy Relative Path; folders also get Expand and
  Collapse All Folders. Shift+F10 opens it from the keyboard. (#172)
- **Fetch, Pull, Push and Publish as separate buttons**, each with its count,
  under Settings ▸ Appearance. (#170)
- **Previous and next change in the split diff** (Shift+F7 / F7). A diff now
  opens on its first change. (#175)
- **Pop stash from the Changes toolbar.** Stash is disabled while there is
  nothing to stash, and Pop while there is no stash. (#176)
- **The Branches list shows where you are.**
  - The current branch's row is bold and lit.
  - Right-click opens a row's menu at the pointer.
  - ⌘-click (Ctrl-click on Windows and Linux) checks a branch out.

  (#174)

### Fixed
- With the bottom panel open, the view above it can scroll to its end again;
  it resizes with the panel. (#177)
- A repository tab's change count clears as soon as you commit, and so do
  Home's and the Repositories screen's. (#171)
