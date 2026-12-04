# GitStudio 2.12.0

### Fixed
- An email address link on a computer with no email app says so and offers to
  copy the address; it used to do nothing (Windows).
- Pull on a branch set to pull from several branches at once says so, instead
  of git's "Cannot fast-forward to multiple branches", and setting the branch
  it tracks now leaves only the one chosen (git added it to the list).
- DOMPurify, which cleans the HTML the app renders, is updated to
  3.5.1 for its security fixes.
- Opening a file when no editor is set up, for a file type no app on the
  computer opens, says so and points to Settings ▸ Editors.
