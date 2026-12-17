# GitStudio 1.28.0 — merge into any branch, and a menu for changed files

## Merge a branch into any branch

"Merge 'feature' into…" asks which local branch to merge into, the
checked-out one first. Find it in the Changes view's branch menu (on every
branch, remote branch and tag), on a Commit Graph label, and as **GitStudio:
Merge Branch into…** in the Command Palette. Pull main into a feature branch,
or bring a release into an environment's branch, without switching first:

- A branch with nothing of its own is fast-forwarded where it stands. There
  is no checkout and your working tree is untouched. It is refused if the
  branch moved while you were being asked, and Undo puts it back.
- A branch that needs a merge commit is checked out first, with Stash & Retry
  if your changes are in the way. It is merged with the usual conflict
  handling and Undo, then offers to switch you back.

(#173)

## A menu for changed files and folders

Right-click a file or folder under **Files changed** in the Commit Graph's
details, or press Shift+F10. This works for one commit, for several selected,
and in the working-tree lists.

- Files: Open Changes, Open File, Reveal in Explorer View, Reveal in Finder /
  File Explorer / File Manager, Copy Path, Copy Relative Path and Show File
  History.
- Folders: Expand All Folders and Collapse All Folders.

Remote, WSL and container windows leave out the operating system's reveal,
because those files aren't on your machine. (#172)

## Fixed

- Show File History run on a file, from the Explorer or an editor's title,
  shows that file's history, not the active editor's.
- Next Change in a diff now reaches a deletion at the very end of a file.
  Thanks to @billdwhite (#175).
