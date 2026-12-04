# GitStudio 1.27.0 — filter the Compare view's commits

### Added
- **Filter the Compare view's commits.** The Commits tab has a filter box like
  the Files tab's: it matches a commit's whole message (so a ticket number in
  the body finds it), the start of its SHA, and its author's name or email,
  and says how many match. When nothing matches it says so. A comparison of
  more than 400 commits is searched past the 400 shown, up to its newest
  20,000, and says so when it stops there. Escape clears either box.
  (#166)

### Changed
- **The file whose diff is open stays highlighted in the Changes list,** as in
  the Commit Graph's Files changed: switching between its diff tabs moves the
  highlight, closing the diff clears it, and the keyboard follows it.
  (#165)

### Fixed
- Pull on a branch set to pull from several branches at once says so, instead
  of git's "Cannot fast-forward to multiple branches", and setting the branch
  it tracks now leaves only the one chosen (git added it to the list).
- DOMPurify, which cleans the HTML the editor views render, is updated to
  3.5.1 for its security fixes.
