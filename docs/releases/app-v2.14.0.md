# GitStudio 2.14.0

Thanks to @billdwhite for ten of the changes in this release (#170, #171,
#174, #175, #176, #177, #183, #184, #185, #186).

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
- **Show Folder History and Show File History** in the changed-file menu narrow the
  Commit Graph to the commits that changed the folder or file. Press the path
  in the graph's header to show all commits again. (#172)
- **Force push with lease** for a branch that has diverged from its remote. It
  replaces the remote branch only if nobody has pushed since you last fetched.
  (#183)
- **Pick an upstream from a searchable list,** grouped by remote. **Remove
  tracking** clears it and keeps both branches. (#186)

### Changed
- The Commit Graph labels every commit it shows, whatever "Show branches" is
  set to. (#187)
- The list of files in a commit's details can be resized. (#185)

### Fixed
- Stash in the Changes view stashes the files you have ticked, and everything
  only when none is. (#184)
- Adding a new Actions variable works. It failed with "Not Found".
- Closing the window during a clone on Windows always ends the clone.
- Stashing a file that differs only in its line endings no longer fails with
  "No valid patches in input".
- Stashing only the staged changes, when they sit right next to unstaged ones,
  says git can't separate them instead of leaving a stash behind.
- Pulling a branch whose remote branch was deleted says so.
- With the bottom panel open, the view above it can scroll to its end again;
  it resizes with the panel. (#177)
- A repository tab's change count clears as soon as you commit, and so do
  Home's and the Repositories screen's. (#171)
