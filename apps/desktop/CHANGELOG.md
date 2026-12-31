# Changelog

All notable changes to **GitStudio Desktop** are documented here. This project
adheres to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The VS Code / Cursor extension has its own changelog at
[`apps/extension/CHANGELOG.md`](../extension/CHANGELOG.md). The two ship
separately — desktop releases are tagged `app-v*`, extension releases `ext-v*` —
but they share the same engine, so most Git behaviour lands in both at once.

## [Unreleased]

### Added
- **Show Folder History and Show File History** in the menu of a changed folder
  or file narrow the Commit Graph to the commits that changed it, joined up as
  one history. The path sits in the graph's header; press it to show all
  commits again.
  ([#172](https://github.com/GitStudioHQ/gitstudio/issues/172))
- **Force push with lease** for a branch that has diverged from its remote: it
  replaces the remote branch only if nobody has pushed to it since you last
  fetched. Thanks to [@billdwhite](https://github.com/billdwhite)
  ([#183](https://github.com/GitStudioHQ/gitstudio/pull/183)).
- **Pick an upstream from a searchable list,** grouped by remote, when setting
  the branch a local one tracks. **Remove tracking** clears it and keeps both
  branches and their commits. Thanks to
  [@billdwhite](https://github.com/billdwhite)
  ([#186](https://github.com/GitStudioHQ/gitstudio/pull/186)).

### Changed
- The list of files in a commit's details can be resized, so long names can be
  read. Thanks to [@billdwhite](https://github.com/billdwhite)
  ([#185](https://github.com/GitStudioHQ/gitstudio/pull/185)).
- **The Commit Graph labels every commit it shows, whatever "Show branches" is
  set to** (#187). Under Current branch, Current + upstream, Local only or
  branches ticked by hand, a shown commit now has the same branch labels as
  under All, so you can see where main or origin/develop points without
  leaving your branch's history. The commits shown are the same as before.

### Fixed
- Stash in the Changes view stashes the files you have ticked, and everything
  only when none is. Thanks to [@billdwhite](https://github.com/billdwhite)
  ([#184](https://github.com/GitStudioHQ/gitstudio/pull/184)).
- Pulling a branch whose remote branch was deleted says so and what to do,
  instead of git's "couldn't find remote ref".
- Stash & Retry, and stashing chosen files, no longer fail with "No valid
  patches in input" when a file differs only in its line endings.
- Closing the window during a clone on Windows always ends the clone. One caught
  just as it was starting ssh could be left waiting for good.
- Adding a new Actions variable creates it. It failed with "Not Found".
- A branch or tag name git doesn't take is said so before anything runs.
- Stashing only the staged changes, when they sit right next to unstaged ones in
  the same file, no longer reports a git error while leaving a stash behind.
  Git can't separate those lines, so GitStudio says so and changes nothing.

## [2.13.0] - 2026-12-16

### Added
- **Merge a branch into any branch, not only the one you are on.** "Merge
  feature into…" in a branch's, a remote branch's or a tag's ⋯ menu (the
  current branch's too) and on a graph chip asks which local branch to merge
  into, the checked-out one first. Pull main into a feature branch, or bring
  a release into an environment's branch, without switching first. A branch
  with nothing of its own is fast-forwarded where it stands: no checkout,
  your working tree untouched, and refused if it moved while you were being
  asked; Undo puts it back. One that needs a merge commit is checked out
  first (Stash & Retry if your changes are in the way), merged as any merge
  is, and then offers to switch you back. A branch that already has
  everything says so, and one checked out in another worktree says where.
  ([#173](https://github.com/GitStudioHQ/gitstudio/issues/173))
- **A menu for a changed file or folder in a commit's details.** Right-clicking
  a file under Files changed — for one commit or for several selected — offers
  Open Changes, Open File, Reveal in Finder (Show in Explorer, Show in file
  manager), Copy Path and Copy Relative Path; a folder in the tree offers
  Expand All Folders and Collapse All Folders for everything under it, and
  its reveal and copy items. Shift+F10 or the menu key opens it from the
  keyboard. A right-click there used to do nothing.
  ([#172](https://github.com/GitStudioHQ/gitstudio/issues/172))
- **Fetch, Pull, Push and Publish as separate buttons.** Settings ▸
  Appearance ▸ "Show separate Fetch, Pull, Push, and Publish buttons" puts
  each sync action in the top bar on its own, with the commits to pull or
  push counted on its button, instead of one button and a menu. Thanks to
  [@billdwhite](https://github.com/billdwhite)
  ([#170](https://github.com/GitStudioHQ/gitstudio/pull/170)).
- **Previous and next change in the split diff.** The split view's header has
  ↑ and ↓ buttons (Shift+F7 / F7), and a diff opens on its first change.
  Thanks to [@billdwhite](https://github.com/billdwhite)
  ([#175](https://github.com/GitStudioHQ/gitstudio/pull/175)).
- **Pop stash from the Changes toolbar.** A Pop stash button beside Stash
  applies the newest stash and removes it — the way back from a Stash. Stash
  is disabled while there is nothing to stash, and Pop while there is no
  stash. Thanks to [@billdwhite](https://github.com/billdwhite)
  ([#176](https://github.com/GitStudioHQ/gitstudio/pull/176)).
- **The Branches list shows where you are.** The current branch's row is
  bold and lit; right-clicking a row opens its menu at the pointer; and
  ⌘-click (Ctrl-click on Windows and Linux) checks a branch out instead of
  opening its page. Thanks to [@billdwhite](https://github.com/billdwhite)
  ([#174](https://github.com/GitStudioHQ/gitstudio/pull/174)).

### Fixed
- With the bottom panel (terminal, output) open, the view above it could not
  scroll to its end — the last branches, files or lines sat under the panel.
  Views now end above it and resize with it. Thanks to
  [@billdwhite](https://github.com/billdwhite)
  ([#177](https://github.com/GitStudioHQ/gitstudio/pull/177)).
- A repository tab kept counting changes you had just committed until the
  next fetch. It now clears as soon as the files settle, and so do Home's and
  the Repositories screen's counts. Thanks to
  [@billdwhite](https://github.com/billdwhite)
  ([#171](https://github.com/GitStudioHQ/gitstudio/pull/171)).

## [2.12.0] - 2026-12-04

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

## [2.11.0] - 2026-11-28

### Added
- **Files changed for several commits.** With two or more commits selected in
  the graph, the "N commits selected" summary lists the files they
  changed together, as a list or a tree, and a click opens a file's diff
  across them. A run of consecutive commits is shown as one change, the way
  squashing them would make it. For any other selection, each file's diff goes
  from before the first selected commit that changed it to after the last, and
  the summary says it can include commits in between.
  ([#161](https://github.com/GitStudioHQ/gitstudio/issues/161))

### Changed
- **The file whose diff is open stays highlighted in the commit's Files
  changed,** and closing the diff clears it.
  ([#158](https://github.com/GitStudioHQ/gitstudio/issues/158))
- **A Codex or Gemini CLI chat runs that CLI.** It used to start Claude Code,
  and said Claude Code wasn't installed when only Codex or Gemini was.
- **Crash reports send only what helps fix a failure.** For a failed git
  command: its subcommand and options, never its arguments, and git's error
  lines, not the rest of its output. For an error: its call frames without
  folders, and the system's error code. Failures caused by your network,
  credentials or working tree aren't reported at all. See PRIVACY.md.

### Fixed
- **Tags show in every Show branches scope** of the Commit Graph.
  ([#159](https://github.com/GitStudioHQ/gitstudio/issues/159))
- A branch with no commits yet no longer fails with "Couldn't load history";
  the other branches are shown, and a scope that shows nothing keeps its Show
  branches picker so you can widen it.
- **Open in finds its editor.** A custom editor given as a command name (like
  `hx`) or as a path with spaces is found the way your terminal would find it,
  and a macOS app given by path or name opens. An editor moved, updated or
  uninstalled since it was found is looked for again. When one really can't be
  found, it says which program. Windows: an editor's `.cmd` launcher no longer
  breaks on folders with spaces or `&`, and the installed `.exe` is used when
  there is one.
- **Claude Code, Codex and the Gemini CLI are found where they're installed**
  even when GitStudio was opened from the Dock or Start menu, and
  npm-installed CLIs run on Windows. Prompts reach the CLI however long they
  are, Cancel stops the CLI's whole process tree, and a CLI that isn't
  installed says how to install it.
- A clone that ssh refused says ssh's reason (such as "Permission denied
  (publickey)"), not only "Could not read from remote repository."
- Cherry-picking or reverting a commit the branch already has, from the
  graph, refreshes to show the cherry-pick or revert git left stopped, so it
  can be skipped or continued.
- Crash reports no longer carry the names of self-hosted servers, proxies,
  accounts or organisations, and are no longer filed for a clone of an address
  that isn't a repository, proxy and `git://` lookup failures, unrelated
  histories, Publish or tag Push with no remote, a missing CLI, a cancelled AI
  request, or Git disappearing while the app is open.

## [2.10.0] - 2026-11-07

### Added
- **Cherry-pick and revert a merge commit.** The app asks which side, as the
  extension does: for a cherry-pick, the changes that were merged in or those
  of the branch it was merged into; for a revert, which branch to keep. Every
  parent of an octopus merge is offered. It used to refuse and name the git
  command to run instead.

### Changed
- **Change a connection's models from the provider's list.** Each model
  field lists what the provider offers for that connection; a new connection
  still starts on its provider's defaults. Azure OpenAI now starts on
  OpenAI's current models instead of gpt-4o. Adding a Custom connection no
  longer says "Ready to use" before it has a model.

## [2.9.0] - 2026-11-07

### Added
- **Open a changed file in your editor from the commit details.** Each changed
  file's row in the graph's details pane has an Open working tree file button:
  the file as it is on disk now, in your favourite editor from Settings →
  Editors (the app your system opens it with when none is installed). A file
  the commit touched that has since been deleted or renamed is said so.
- **Where every comparison starts.** Settings → Code and comparisons sets the
  whitespace handling (Do not ignore, Trim whitespaces) and the highlight
  (Highlight words, Highlight lines) of every comparison in the app. It
  applies at once; the whitespace button in Changes still flips it for the
  file on screen. Both arrive from the extension, where
  [@Albelt](https://github.com/Albelt) added them
  ([#146](https://github.com/GitStudioHQ/gitstudio/pull/146)).

### Fixed
- **Push, Pull and Set upstream answer before git does.** Push with no branch
  checked out says so and offers New branch…; Pull on a branch that tracks
  nothing offers Publish branch; Set upstream to a remote branch not fetched
  yet fetches it first.
- Stage all, with a conflict held back, no longer fails on a file the merge
  deleted, and a file named like a pattern (`[f].txt`) can no longer stage the
  conflicted file it matches.
- Staging selected lines says what is there: no changes in the selection,
  already staged, or nothing staged to unstage.
- GitHub: creating a pull request or posting a review that GitHub refuses
  shows GitHub's reason ("A pull request already exists…") instead of
  "Validation Failed". My Work says why it couldn't reach GitHub.
- AI: preset defaults moved off models their providers retired (Gemini 2.5,
  Groq's Llama 3, DeepSeek chat/reasoner, Together's Llama 3.3, OpenAI's
  GPT-4o), and connections still on an old default follow; the Test button no
  longer fails reasoning models, and Gemini's key and region refusals say what
  they are.
- Cherry-pick or revert of a single merge commit is refused with how to do it,
  instead of git's error.
- Crash reports no longer file the user's own situation (a refused push,
  credentials, the network, a conflict, an update download the network
  dropped) — only failures GitStudio may have caused.

## [2.8.0] - 2026-11-02

### Added
- **Editor font size.** Settings → Code and comparisons sets the font size of
  every code, diff, commit-changes and merge editor (6–72 px, default 12.5),
  without zooming the rest of the window the way ⌘/Ctrl + Shift + +/− does. It
  applies at once to the editors already open and is remembered across
  restarts. Thanks to [@billdwhite](https://github.com/billdwhite)
  ([#140](https://github.com/GitStudioHQ/gitstudio/pull/140)).
- **Merge a branch or tag from the commit graph.** Right-click a branch, remote
  branch or tag label in Commits for **Merge 'x' into y**. It asks first,
  offers Stash & Retry when uncommitted changes are in the way, and writes the
  merge message itself ("Merge branch 'x' into y"), as `git merge --no-edit`
  would. A tag's ⋯ menu in Branches has **Merge into current** too: tags can
  be merged now, recorded as "Merge tag 'v1'" with an annotated tag's message
  ([#141](https://github.com/GitStudioHQ/gitstudio/issues/141)).

## [2.7.1] - 2026-10-25

### Fixed
- **GitHub sign-in works behind a proxy.** On a network that reaches the
  internet only through a proxy, Sign in with GitHub failed with "Couldn't
  reach GitHub", and so did every other GitHub view, the update check and
  cloud AI providers: those requests connected directly and never used the
  system proxy. They now go out the same way the rest of the app does,
  through the system proxy or PAC script. Local model servers (Ollama, LM
  Studio) are still reached directly. When a request does fail, the message
  now says why and which address, for example "Couldn't reach GitHub
  (ERR_PROXY_CONNECTION_FAILED) — github.com/login/device/code"
  ([#133](https://github.com/GitStudioHQ/gitstudio/issues/133)).

### Security
- Electron 42.11.18 (from 41.10.7, which no longer receives fixes), with the
  security fixes Electron and Chromium shipped since, and DOMPurify 3.4.17
  for the Markdown sanitizer.

## [2.7.0] - 2026-10-19

### Fixed
- **A column you turn on shows when there is room.** Below a fixed width the
  Commit Graph dropped Date and SHA even when they fit, so ticking them in the
  Columns menu could do nothing. The commit message now gives way first, and
  a column that truly can't fit is
  named in the Columns menu ("SHA hidden — panel too narrow")
  ([#124](https://github.com/GitStudioHQ/gitstudio/issues/124)).

## [2.6.2] - 2026-10-14

### Fixed
- **A pull request with no CI says "No checks".** GitHub reports a commit with
  no status checks as pending, so a merged PR with no CI at all read "Pending"
  beside "Checks (0)" and the page kept re-checking it. The Checks state now
  combines the status checks with the check runs (GitHub Actions): blank when
  there are neither, and the page keeps refreshing only while something is
  actually running.

## [2.6.1] - 2026-10-13

### Fixed
- **The commit menu fits the window.** Near the bottom of a short window, the
  graph's commit and branch-chip menus ran past the edge with no way to reach
  their last items. They now open upward when there is no room below, scroll
  when they are taller than the window, and close when you switch to another
  app ([#103](https://github.com/GitStudioHQ/gitstudio/issues/103)).

## [2.6.0] - 2026-10-12

### Added
- **Files changed as a tree.** A commit's details beside the graph have a
  **View as Tree** / **View as List** toggle on Files changed. The tree
  groups the files by folder, folders first, with single-child folders
  compacted into one row (`src/graph`); each folder shows the lines added
  and removed under it, opens and closes with a click or the arrow keys, and
  a file still opens its diff. A renamed file sits under its new path and
  says where it came from. The choice is remembered across commits and
  restarts, and the list can be walked with the keyboard too
  ([#81](https://github.com/GitStudioHQ/gitstudio/issues/81)).

### Fixed
- **A line picked by its line number is one line.** Clicking a line number in
  a diff selects up to the start of the next one, and *Stage lines* took that
  next line — and any change starting on it — too. A deletion right at that
  edge still comes along, and a selection that reaches the end of the file
  keeps its last row, so *Select All* stages lines deleted at the end of the
  file and an added (or removed) final line break.
- **Staging a blank line at the end of a file stages what is on disk.** Adding
  a blank or whitespace-only line at the end of a file whose last line was
  blank — on Windows, any blank line added at the end of a CRLF file — could
  stage the wrong text (a lost final newline, a lone carriage return).
- **Pull says when another worktree has the branch.** Pulling a branch that
  is checked out in another worktree failed with git's refusal; it now says
  which worktree has it.
- **Typing ? in the merge editor's Result types it.** It opened the keyboard
  shortcuts instead.
- **Fewer crash reports for git's ordinary answers.** A rejected push, a
  missing credential, an unreachable remote or a provider's answer to *Test
  connection* is no longer sent as a crash report.
- **Keys typed in a diff or the code viewer stay in it.** In the Unified
  diff, ← and Esc left the pull request page and ? opened the keyboard
  shortcuts, while the Split diff kept them; every editor now keeps the keys
  typed in it. Tab out of it first to go back with Esc or ←.
- **A terminal that went away no longer spins the app.** Started from a
  terminal that was then closed, the app spun a CPU core trying to log to it
  and filed crash reports about it.
- **A folder or a Git GitStudio may not use is named as such.** A repository
  folder GitStudio isn't allowed to open, or a Git it isn't allowed to run,
  said "spawn git EACCES".
- **An Actions job without a log says so.** A job whose log isn't there yet,
  or any more, said "Not found on GitHub."
- **Deleting a branch with unmerged commits asks whether to force it, in any
  language.** The question only came when Git spoke English.

## [2.5.0] - 2026-10-01

### Added
- **GitStudio in 14 languages.** Settings ▸ Appearance ▸ Language picks one,
  or follows your OS: Simplified and Traditional Chinese, Japanese, Korean, German, French, Spanish, Italian, Portuguese (Brazil), Russian, Turkish, Polish and Czech, besides English. A change applies after a
  restart. Translations other than English are machine drafts — corrections
  are welcome on GitHub.
- **Edit message… on a commit.** Right-click a commit in the graph to rewrite
  its message: the whole message opens in an editor, the commits after it are
  replayed, branches on them can come along, and Undo puts it back.

## [2.4.0] - 2026-09-29

### Added
- **Dark style: Graphite or Neon.** Settings ▸ Appearance has a new *Dark
  style* choice, shown as each style's Dock icon beside a swatch of its
  window, and it sets both at once. **Graphite** (the default) is the grey
  icon macOS shows while GitStudio is closed, with the familiar dark theme, so
  opening the app no longer changes the Dock icon. **Neon** is the
  near-black icon with a deeper, more violet dark theme; its Dock icon applies
  while GitStudio runs, and macOS still shows the Graphite icon while it is
  closed. The launch screen opens in the chosen style from its first frame.
- **A launch screen.** GitStudio's window now opens straight onto the
  whole GitStudio mark — the app icon's cube, its commit graph and the name,
  settling gently into place — instead of appearing late and painting itself
  in pieces. It is in your chosen theme from the very first frame (light,
  dark, or the system's), fades into the app the moment the app is ready, and
  you can drag the window by it. On a quick start you'll barely see it; with
  **Reduce motion** turned on, nothing on it moves. The window also appears
  sooner than before.
- **Ways to support GitStudio.** GitStudio is free and open source, and if it
  saves you time you can now support it: **Help ▸ Sponsor GitStudio on
  GitHub…** (recurring support) and **Help ▸ Buy Me a Coffee…** (a one-off
  tip) open the page in your browser, and so do the two buttons in **Settings
  ▸ About**, the two entries in the **⌘K** palette, and one small line at the
  foot of Home. Nothing pops up and nothing ever asks.
- **A switch for commit authors' pictures.** To show an author's picture in
  the graph, commit details and the Branches list, GitStudio sends an MD5 hash
  of their email address to Gravatar (`www.gravatar.com`), or, for a GitHub
  noreply address, asks GitHub (`avatars.githubusercontent.com`) for that
  account's picture. **Settings ▸ Appearance ▸ Load author pictures from
  Gravatar** (on by default, as before) turns that off: every author is drawn
  as coloured initials, and neither request is sent.
- **The updater knows which macOS a release needs.** When a future release
  needs a newer macOS than your Mac runs, it isn't offered to you, and
  **Check for updates** says why instead of saying you're up to date with
  nothing more.

### Changed
- **PRIVACY.md now lists everything the app sends.** It used to say crash
  reports were the one thing; the update check, authors' pictures, GitHub
  while you're signed in, images inside Markdown, and AI once you connect a
  provider are there too now, each with when it happens, what it carries, and
  how to turn it off where it can be. It also corrects one detail about crash
  reports (a remote's host name is kept), and lists the times reports carried
  more than it says they may, with the release that fixed each.

### Fixed
- **Your tabs come back after you quit.** Quitting GitStudio saved an empty
  list of open tabs, so the next launch opened on Home instead of the
  repositories you had open. The tabs are now saved before anything shuts
  down, and they come back as they were.
- **Installing on macOS 11 is refused before anything downloads.** GitStudio
  2.3.0 and later need macOS 12 Monterey. The Homebrew cask now tells
  Homebrew so, and the one-line installer stops on macOS 11 and points you to
  2.2.1, the last version for it (`GITSTUDIO_VERSION=2.2.1` installs that).
- **Releases no longer carry a stray `builder-debug.yml`**, an electron-builder
  debug file that was uploaded with the Windows installer.
- **A computer without Git is told so, and how to get it.** GitStudio uses
  the Git installed on your computer. Without one, every view failed with
  "spawn git ENOENT", a folder you opened was said to have a damaged `.git`
  folder, and the tabs from your last session were dropped as gone. Now the
  window says Git isn't installed (on a Mac, that Apple's Command Line Tools
  are missing), shows the command that installs it on your system, and
  carries on, tabs and all, when you click **Check again**. Your tabs are
  kept until then.
- **Git installed by Homebrew or the Windows installer is found** even when
  it isn't on the PATH GitStudio was started with: an app opened from the
  Dock doesn't get your shell's PATH, and a Windows app keeps the PATH it
  started with.

- **Push no longer re-creates a branch someone deleted on the remote.** When a
  branch's remote copy was deleted but it still tracked it, Push published it
  again. It now stops and says the branch it tracks is gone.
- **A repository with no commits yet shows "No commits yet"** in the graph,
  not "Couldn't load history".
- **A failed clone says why.** The clone sheet showed git's last line — often
  a fragment like "and the repository exists." — instead of the reason.
- **On Windows, repositories are grouped inside the folders they sit in.**
  The folders you track came from the folder picker with backslashes, and
  every repository landed outside them.
- **Release tags show their date.** Annotated tags — most releases — came
  back with no date.
- **A reword keeps its `#` lines after the rebase pauses**, a rebase git
  refuses up front is no longer shown as stopped on conflicts, and Stash &
  Retry is not offered for a branch or commit git doesn't know.
- **Merge editor: a conflict is written where it happened**, and an add/add
  conflict no longer carries an extra blank line on each side.
- **The Assistant:** cancelling a chat just as its message was sent could
  crash the app's main process; an Azure OpenAI address ending in `/` before
  its `?api-version=` produced a broken URL; and the first connection added on
  a fresh install could leak into later ones.

### Security
- **Crash reports no longer carry a commit's subject, or a branch name git
  prints without quotes.** When a rebase, cherry-pick, revert or `git am`
  stopped, git's message named the commit by its subject line, and the
  scrubber let those words through. It let a branch name through too, in the
  failures where git doesn't quote one, such as pulling a branch the remote
  doesn't have or pushing one with no upstream. It now takes both out.
- **The Assistant's replies no longer load images from the web.** A reply is
  Markdown, and text hidden in a file, commit or pull request the Assistant
  read could make it write an image whose address carries what it read to
  someone else, fetched the moment the reply appeared. An image in a reply now
  shows its description instead.
- **An image in Markdown could make Windows connect to a file share.** An
  image written as `//server/share/a.png` (or with backslashes) in a pull
  request, an issue or a README took the scheme of the app's own page, which
  is a local file, and on Windows that is a network share: viewing the page
  made Windows connect to the server and offer it your sign-in credentials.
  Such an address now means https, as it does on the web.

## [2.3.0] - 2026-09-28

### Changed
- **Built on Electron 41** (from 33), with its security fixes. GitStudio now
  needs **macOS 12 Monterey or later**; macOS 11 is no longer supported by
  Electron.

### Removed
- **Handing merges and diffs to a JetBrains IDE is gone.** Settings ▸ Merge
  no longer offers a JetBrains IDE for **Resolve conflicts with** or **Show
  diffs with**, nor an IDE picker or a launcher path, and the merge editor has
  no **Open in** button for an IDE. Conflicts always open in GitStudio's own
  merge editor, and diffs in its own diff. If you had chosen a JetBrains IDE
  there, that choice is ignored. **Open in** no longer lists JetBrains IDEs
  either; VS Code, Cursor and the other editors are still there, and you can
  still add any editor yourself in Settings ▸ Editors.

### Security
- **Hardened against hostile data from GitHub and from files.** A pull
  request's avatar image is rebuilt from GitHub's own avatar address instead
  of used as given; commit-graph rows never treat text or counts as HTML;
  Markdown comments are stripped by a scanner that can't be tricked into
  leaving one behind; and a handful of path and label parsers that a crafted
  string could stall for seconds now finish at once.

## [2.2.1] - 2026-09-28

### Fixed
- **You're told about an update every time.** The question could close itself
  a moment after it appeared — a background refresh or a tab switch answered
  it "Cancel" — and then it didn't come back until you quit. On macOS, a window
  reopened from the Dock was never told about an update that had already been
  found. The question now stays until you answer it. A window that opens
  later asks as well. When GitStudio isn't in front, a system notification
  says a new version is out. A check that fails at launch (offline, say) is
  tried again in 15 minutes instead of 4 hours.
- **Your GitHub account shows at launch.** The top bar said "Signed in" and
  Settings said "you" (in a "YO" tile) until something else happened to ask
  GitHub who you are. The account name is read with the sign-in and
  remembered, so it's there as soon as the window is. While the name really
  isn't known, Settings says "Signed in to GitHub" and fills the name in when
  it comes.

## [2.2.0] - 2026-09-28

### Added
- **Select several commits in the graph.** **Cmd/Ctrl+click** adds or removes
  a commit, **Shift+click** selects everything from the last one you clicked,
  and **Shift+Up/Down** extends the selection from the keyboard; **Escape**
  keeps only the commit the cursor is on. Every selected row is highlighted and
  the one the cursor is on is lit a shade deeper. Right-click inside the
  selection (or press Shift+F10) for one menu for all of them; right-click
  outside it and it is that commit's own menu, as before. The details pane says
  how many commits are selected, by whom and when, lists them — click one to
  keep just it — and offers the same actions, instead of one commit's details
  standing in for all of them. (#32)
- **Act on several commits at once.** **Cherry-pick N commits** applies them
  oldest first in one run, and **Revert N commits** reverts them newest first;
  if one conflicts you're taken to Changes, where the conflicts dashboard
  offers Continue, Skip and Abort — abort puts the branch back as it was — and
  uncommitted changes that any of them would overwrite are asked about before
  anything is applied, with Stash & Retry. **Squash N commits…** opens a
  message editor with every commit message, oldest first, ready to edit, and
  makes them one commit with your message. **Drop N commits…** asks once,
  listing every commit it removes and whether they are already pushed.
  **Compare these two commits** opens Compare for exactly two, and **Copy
  SHAs** copies every one, a line each. Only what can apply is offered:
  Cherry-pick and Revert are left out when a merge commit is selected, Squash
  and Drop when the commits are not all on your current branch — and Squash
  also when there are other commits between them. Each one can be undone
  straight afterwards: Undo puts back the branch it ran on, and the branches
  a drop or squash carried. (#32)
- **Repositories open as tabs.** The top row of the window holds a tab for
  every repository you have open — its name, **●** with the number of changed
  files when it has any, a spinner while a push, pull or other operation runs
  in it, and a close button. **+** opens another (Open…, Clone…, your recent
  repositories); opening one that already has a tab switches to it. Each tab
  keeps its own place: the view you were on, Back and Forward, how far you had
  scrolled, its searches and filters, the diff or log you had open, the
  commit message you had started, its terminals, and a stopped rebase or
  merge — switching back finds them as you left them, and a running CI page
  or a log you were following picks up again. One tab's search never filters
  another's list. A push that finishes in a tab you are not looking at tells
  you when you go back to it. **Ctrl+Tab** and
  **Ctrl+Shift+Tab** move between tabs, **⌃1–⌃9** (Alt+1–9 on Windows and
  Linux) jump to one, and **⌘W** (Ctrl+W) closes the tab in front — asking
  first if something is still running in it; an unsent commit message is kept
  and comes back when you reopen the repository. Right-click a tab to close
  the others or reveal it in Finder, drag tabs to reorder them, and when there
  are more than fit, the list button shows them all. The tabs you had open come
  back when you restart GitStudio. Up to ten repositories can be open at once.
  A tab whose folder is moved or deleted stays, its name struck through, and
  when you go to it one screen says so, with **Look again** and **Close Tab**
  — put the folder back and it carries on where it was. (#32)
- **Open a repository in your editor from its row.** Every repository under
  *On this machine* has the editor button beside **Open** — the same one the
  top bar and Home carry, the primary half opening your default editor, its
  chevron listing every editor you have. A repository you have also carries it
  on the *On GitHub* side, for your copy. The **…** menu no longer repeats
  the editors; with no editor found, no button is shown and the menu still
  says where to add one. (#32)
- **The number of changes per repository.** Each repository on *On this
  machine* says what is waiting in it — **●** changed files, **↑** commits to
  push, **↓** commits to pull — the same way Home's card says it, with the
  same explanations on hover. A repository with nothing waiting shows nothing,
  and one that can't be read shows nothing rather than a zero. The counts fill
  in after the list appears and nothing on the row moves when they do; a
  folded folder's repositories are checked when you open it. (#32)
- **Reset a branch to its remote.** A local branch that tracks a remote branch
  now has **Reset to 'origin/feature'…** in its menu: it fetches the branch,
  tells you exactly what goes — how many commits are only on your branch, by
  name, and for the branch you're on how many files of uncommitted changes
  (untracked files are kept) — and then makes the branch match the remote.
  When nothing would be lost it says so; when the branch already matches
  there's nothing to ask. A branch checked out in another worktree is refused,
  naming the worktree. It can be undone straight afterwards, commits and
  uncommitted changes alike. (#32)
- **Drop commit… in the graph's menu.** Right-click a commit on your current
  branch and choose **Drop commit…** to take it out of the branch; the
  commits after it are replayed on top. It asks first, in words: which
  commit, how many later commits are replayed, and — if the commit is already
  pushed — that this rewrites history other people have and the next push
  will need to be a force push. When other branches point at a replayed
  commit, it asks whether they move with it. It is offered only where it can
  work: not for a merge commit, a commit below a merge, a commit on another
  branch, or the only commit on the branch. With uncommitted changes, or with
  a merge, rebase, cherry-pick or revert still in progress, it says so before
  asking anything. If a later commit conflicts, the rebase stops and you land
  in Changes, where the conflicts dashboard offers Continue, Skip and Abort —
  Abort puts the branch back as it was. **Undo** on the toast, or ⌘Z, puts
  back the branch the drop rewrote — even after you've made and switched to
  a branch at the new tip — and, after *Drop and move those branches*, the
  branches it carried, each only while it is still where the drop left it.
  The same drop as the VS Code extension's. (#32)
- **Set the action of several commits at once in an interactive rebase.** In
  the Rebase view, click a commit, then Shift-click or ⌘-click (Ctrl-click)
  others — or use **Shift+↑/↓**, **Home**/**End** and **⌘A**; **Escape** goes
  back to one — and choose **Pick**, **Reword**, **Squash**, **Fixup**,
  **Edit** or **Drop** in the **Set action** bar at the top, or press git's
  own letter for it: **P R S F E D**. **Alt+↑/↓** and dragging move the whole
  selection. **Squash** or **Fixup** folds each selected commit into the kept
  commit below it, so a block of commits folds into the one under the block.
  When no kept commit is below — the selection reaches the oldest commit you
  keep — that oldest selected commit stays as it is, for the rest to fold
  into, and the plan says why instead of letting the rebase fail. The
  keyboard sheet (**?**) lists these keys. The same as the VS Code
  extension's. (#32)
- **The branch switcher works from the keyboard.** Type to filter; **↑**/**↓**
  move through the branches, and letters you type on one keep filtering;
  **→** or **Enter** opens a branch's actions — **Checkout** first (for any
  branch but the one you're on), then Fetch, Push, Pull, Merge, Rebase,
  Rename, Reset to its remote and the rest of the Branches list's menu for
  it — with the keyboard on the first;
  **←** or **Escape** goes back to the branch, and **Escape** again closes.
  Remote branches and tags have their actions too, and the arrow at the end
  of every row opens them with the mouse; a plain click still switches.
  Holding Enter never runs a second action; the keyboard sheet (**?**) lists
  the keys. As in IntelliJ's branch popup and the VS Code extension's branch
  menu. (#32)

### Changed
- **Whatever you picked is lit, never lined.** The tab in front, the selected
  row of a list or a menu, a segment, a filter, a toggle that is on, the
  current branch and the selected commit are marked by a tint of the accent,
  with a soft glow on a tab, a pill or a button, and no longer by a bar down
  an edge, a rule on top, an underline or an accent outline. That includes
  the Go to list's selected row and the merge editor's pressed Synchronized
  scrolling toggle. A search result you select in the graph stays selected.
  The words on every tint read at least 4.5:1, under the pointer too.
- **Closing a repository is closing its tab.** Repo ▸ **Close Tab** is ⌘W
  (Ctrl+W) — it was ⌘⇧W, and on macOS ⌘W did nothing. On Windows and Linux
  the window's own Close moves to Ctrl+Shift+W. The GitStudio mark in the top
  bar now goes to Home instead of closing the repository, and the top bar's
  repository menu moved to the tab row's **+**. (#32)

### Fixed
- **A repository opened in a new tab shows its branch.** Opening one from
  Repositories, Home or a clone — or clicking anywhere before git had answered
  — could leave the top bar's branch showing *…* for as long as the tab was
  open. The branch now always fills in. (#32)
- **Undo of *Discard changes*, and ⌘Z after *Accept Yours / Theirs*, no longer
  overwrite edits you made since.** Discard, type something new, Undo: the new
  text was replaced by the discarded one; resolve a conflict, polish the file
  (and stage it, as marking it resolved does), ⌘Z: the conflict markers went
  over the polish. Both now say the file has changed since and leave it
  alone, staged or not.
- **Undo of *Rename on origin*** leaves the branch tracking its own remote
  branch again — it came back tracking the new name.
- **Undo of *Drop stash*** puts the stash back where it was in the list, not
  on top of it. Its question names the stash by its words and its place in
  words — "Put the stash “my work” back where it was in the stash list" —
  not git's "On main: my work" and a stash@{n}.
- **Rebase: the reason a squash was refused could be off screen.** It was
  written under the list, below the fold of any plan long enough to scroll;
  it is shown just above **Start rebase** now. The commit the keyboard moves
  to is never hidden under the header or the footer either. (#32)
- **A remote's own HEAD is no longer offered as a branch.** git calls
  `refs/remotes/origin/HEAD` "origin", and the branch switcher, the Commits
  graph's menu ("Checkout origin/HEAD"), Compare's branch picker and the
  branch fields of Actions and Releases listed it, where acting on it acts on
  whatever it points at. Only the Branches view had left it out. (#32)
- **The commit graph keeps its place.** Going to another view and back
  brought the graph back scrolled to the top, with the commit you were
  reading out of sight; it now comes back where you left it — and so does a
  repository tab's graph when you return to the tab. (#32)
- **The top bar no longer lets the editor button run over the search box**
  when the window is just wide enough for everything but a stopped
  operation's label — it measured what it needed from the collapsed state and
  came out short. (#32)
- **Repositories: switching to *On GitHub* and straight back showed GitHub's
  list under *On this machine*.** The GitHub request kept running after the
  switch and painted its answer a second later. Only the side you're on
  paints now. (#32)
- **A renamed file's diff on a commit page showed the whole file as added.**
  The commit's parent was read at the file's new name, where it has nothing;
  it is read under the name the file had there.
- The Commit Graph's header counted the *Uncommitted changes* row as a
  commit ("18 commits" for 17).
- **Apply and Pop keep what a stash had staged.** Its staged changes came back
  unstaged, and popping a file that was staged and then edited further lost
  the staged version for good. They come back staged now. When your own staged
  changes are in the way, or the staged part no longer applies, the stash is
  applied unstaged, and a Pop keeps it in the list, still holding what was
  staged, and says so.
- **Stash & Retry on Apply or Pop acts on the stash you picked.** A stash made
  while its question was open (from a terminal, or a pull that stashes by
  itself) moved every number in the list down, and the retry popped that
  stash instead of yours. A stash that has left the list is said as that, not
  as "The operation failed."
- **A stash of new files showed an empty commit.** On a stash's page, *The
  commit it holds* left out the new files a stash keeps (the Stash dialog
  makes one whenever a new file is ticked). They are listed now, and open
  with their contents.
- Apply and Pop on a stash use the stash-apply and stash-pop icons, as the VS
  Code extension does, and everything else that makes or lists a stash — the
  Stash button and its drop zone in Changes, the Stash menu items, the
  Stashes segment and its rows in Branches — wears the stash icon instead of
  an archive box.
- **Removing a worktree in Branches ▸ Worktrees.** The question promised that
  uncommitted work would go with it, then git refused any worktree with
  changes — and a locked one could not be removed at all. The question now
  says what removing takes — the lock's reason, the uncommitted files that
  go, that the branch stays — and its button does exactly that (**Unlock and
  Remove**, **Discard Changes and Remove**). The main worktree reads *main
  worktree* and its Remove is disabled; a worktree whose folder is gone reads
  *folder missing*, has no Open, and offers **Forget this worktree…** — for a
  locked one, the question says that a folder on a drive that isn't connected
  is no longer a worktree when the drive comes back. A worktree that changes
  while the question is open — an agent still at work in it — is asked about
  again with what it holds now; nothing the question didn't name is deleted,
  and it keeps its lock. The same words as the VS Code extension's. A
  worktree open in another repository tab reads *open in a tab* — however
  that tab spells its folder (`C:\Users\…` beside git's `C:/Users/…`, a
  symlink), and as soon as a tab opens or closes — and is not removed from
  under it: removing it says so, and to close that tab first
  (one whose folder is gone can still be forgotten). The worktree of the tab
  you are in reads *this tab*.
- **Removing a worktree that is stopped in a merge, rebase, cherry-pick or
  revert says so**, and that removing it abandons the operation — a worktree
  stopped in a rebase with nothing uncommitted went without a word.
- **Checking out or deleting a branch that another worktree has checked out
  says where it is**, instead of git's *already used by worktree* — and
  Delete says so before asking, rather than after. A pull request's
  **Checkout** does the same when its `pr/<number>` branch is checked out in
  another worktree; it showed git's *refusing to fetch into branch* in red.
  When that worktree's folder is gone, it says to forget the worktree first.
- **Checking out a pull request again brings `pr/<n>` up to date.** It failed
  while `pr/<n>` was checked out. When `pr/<n>` has commits the pull request
  doesn't — yours, or the ones a force-push to the pull request replaced — it
  is left exactly as it is and the app says why, and how to get the pull
  request's version, where git's refusal was reported as an error. The same
  rule as the VS Code extension's. It is fetched from the remote the pull
  requests are listed from — `upstream`, when `origin` isn't on GitHub — where
  it always asked `origin`.
- Repositories whose GitHub remote uses `ssh.github.com` (SSH over port 443),
  `www.github.com`, or a host alias of `~/.ssh/config` whose HostName is
  github.com (`git@work:owner/repo`) are recognised as GitHub repositories,
  as the VS Code extension now does.
- **A pull request's file diff starts where its branch left the base.** Its
  left side was the base branch as it is now: once others had merged, it
  showed their new work as if the pull request removed it, and a comment on
  a removed line was sent for the wrong line.
- **A worktree is one folder however its path is spelled.** git names a
  worktree by its resolved path — `C:/Users/you/…` on Windows — and the same
  folder can be reached through a symlink or Windows' short `C:\Users\YOU~1\…`
  names; one whose folder is gone is now found through the folder above it,
  where it was taken for no worktree of the repository. On Windows, worktree
  paths are shown and copied the Windows way, `C:\Users\…`, in Worktrees and
  in "checked out in the worktree at …".
- On Windows, SSH host aliases are read from `%HOME%\.ssh\config` when
  `HOME` is set — where Git for Windows' ssh reads them — not only from the
  user profile's, and the SSH keys listed in Settings come from the same
  folder.
- **Rebasing in a SHA-256 repository.** In a repository whose commit ids are
  64 characters long (`git init --object-format=sha256`), the Rebase view,
  Drop Commit and the several-commit actions were refused as an
  "unrecognised plan entry". They run now, and a reworded commit gets its new
  message — also when the rebase is continued after a conflict.
- **Branches ▸ Worktrees lists a worktree whose folder name holds a line
  break** as one worktree — it read as two broken ones. The list is read in
  git's NUL-separated form where git has it (2.36 and later), as the VS Code
  extension's Worktrees view reads it.
- **A worktree folder whose `.git` is gone** reads *not a worktree* in
  Branches ▸ Worktrees, offers no **Open**, and its ⋯ menu reads **Forget this
  worktree…**, which clears git's record of it and leaves the folder and its
  files alone. Asking to remove one used to list the main worktree's
  uncommitted changes as its own — git in that folder reads the repository
  around it, and for a worktree nested in the main one that is the main
  worktree — and then failed with git's "validation failed".
- The remove question says "Its 1 uncommitted change goes with it, and
  nothing can bring it back" — it read "go … them".

## [2.1.0] - 2026-09-25

### Added
- **The conflicts dashboard.** While a merge, rebase, cherry-pick, revert,
  `git am` or stash apply is stopped, the Changes view shows every conflicted
  file with what can be done to it — **Accept Yours**, **Accept Theirs**,
  **Merge…**, or **Delete the file** where one side has none — a progress bar,
  and a way out named for the operation: **Continue Rebase**, **Skip this
  commit** where git allows it, **Abort Rebase**. It names the two sides with
  their real branches and which way the work goes (**YOURS test → onto →
  THEIRS master**), the commit being replayed and "commit 2 of 3". Continue is
  disabled with the reason on screen until it can work; Skip and Abort ask
  first, inline; a resolved file can be put back by holding **Hold to undo**
  (mouse, or Enter / Space held). It replaces the "rebase in progress —
  resolve and continue" banner, and it is the same dashboard the VS Code
  extension and Merge Studio show. (merge-studio#12) It says where you are in
  words — "Rebase conflicts", then "Commit 2 of 3 resolved — Continue Rebase
  to replay the next commit", or why Continue still can't run — and each row
  what you kept ("kept yours · test", "deleted"); accepting a row is undone
  with ⌘Z, without a notification per row. When a stash pop's last conflict
  is resolved it says the stash is applied, and that git kept the stash entry
  for you to drop. The list scrolls; Abort and Continue stay on screen.
- **The full merge editor.** A conflicted file now opens with the toolbar the
  extension has always had — undo / redo / history, previous / next change,
  **Apply non-conflicting changes: Yours · All · Theirs**, **Resolve simple**,
  whitespace and highlight granularity, sync scrolling, reset — an operation
  strip naming
  both sides, and **Accept Yours / Accept Theirs / Apply** at the bottom.
  **Close** leaves the editor at any point without ending the operation: the
  file keeps its conflict markers, git stays stopped where it was, and
  **Merge…** in the dashboard opens it again. After the last file,
  **Continue Rebase** appears right there. While it is open it has the whole
  Changes view: the commit box, the file list and the banner step aside, and
  **All conflicts** leads back to the dashboard.
- **Every change coloured by the decision it needs.** The merge editor's
  legend names its four colours, JetBrains' merge colours, in words, with how
  many changes are left: **Conflict — you choose**, in orange (both sides
  changed the same lines, differently); **Same on both sides — either arrow
  takes it**, in green (both sides made the same change: nothing to choose);
  **One side only — safe to take**, in blue (only one side added or changed
  these lines); and **Removed lines**, in grey (lines removed without a
  conflict). As in JetBrains, a change still to decide has its line numbers
  and its link to the result in the full colour and its lines in a lighter
  shade, with the words that changed in the full colour. Each change is one
  band from its side into the result; a conflict with one side taken looks
  half done, and a settled change keeps a trace of what you took, in the
  lighter shade of its colour: the side you took stays joined to the result,
  a side you left out keeps only its outline, and when you took both, both
  stay joined. Every change has an arrow toward the result and a cross to
  leave it out, each saying what it does ("Accept Yours (test) for
  this conflict"), from the mouse, the keyboard or a screen reader.
  **Resolve simple** on the toolbar settles every conflict whose two edits
  touch but don't overlap, and the legend says how many there are. A change
  the file already had merged outside its conflict markers looks settled,
  with a hover that says where its text came from.
- **Settings ▸ Merge**: open merges with the non-conflicting changes already
  applied (off by default), resolve conflicts and show diffs with GitStudio or
  a JetBrains IDE, which IDE, and its launcher path (the launcher, or the
  IDE's install folder; Toolbox and snap installs are found too). With the
  IDE chosen, a conflicted file opens in its merge window and **Mark
  resolved** stages it. A file the merge editor could not write back safely
  (not UTF-8 text, or reached through a linked folder) is not handed over.
- A stopped operation shows from every view: a count on the **Changes** rail
  item, and a chip in the top bar that goes straight to it.
- The Rebase view offers **Skip this commit** where git names it as the way
  out; on an emptied patch it was the only way forward, and it was missing.

### Changed
- **A merge no longer opens with every non-conflicting change already
  applied.** It used to, unconditionally; now every change waits for you, as
  it does in JetBrains IDEs and the VS Code extension. Turn **Settings ▸ Merge
  ▸ Apply non-conflicting changes when a merge opens** on to get the old
  behaviour back.
- **Apply with changes still unresolved asks once instead of refusing.** The
  merge used to stay locked until every block was settled; now the first press
  says how many are unresolved and what each will be saved as — the original
  text, or, for a conflict with one side already taken, what the Result shows
  — and a second press saves.
- The whole-file buttons read **Accept Yours / Accept Theirs**, with the
  side's branch ("Accept Yours · test"), not "Take (side name)", and during a
  rebase Yours is your commit — on the left.
- ⌘Z with the merge editor focused undoes the last merge action (not text, and
  not something elsewhere in the app), whether it comes from the key or from
  **Edit ▸ Undo**; resolving a file is itself undoable, and brings the
  conflict back. **Edit ▸ Redo** (⇧⌘Z) redoes it the same way.
- The Rebase view's **Continue**, **Skip** and **Abort** do what the conflicts
  dashboard does and ask in the same words. Continuing a rebase whose commit
  your resolution emptied asks before dropping it — the Rebase view used to
  drop it silently — and a double click runs one Continue, not two.
- Undoing a resolution after the operation has finished says why it can't
  (git has moved on), as a note rather than an error.
- **Apply non-conflicting changes** also takes the changes both sides made the
  same way, and two edits that touch without overlapping are one conflict, as
  git and JetBrains IDEs see them, which **Resolve simple** settles.
- **A refusal that describes where you are is information, not a crash.** No
  repository open, nothing selected, something already gone, a tool not
  installed: these are no longer sent as crash reports, and are shown in the
  neutral tone rather than in red.

### Fixed
- **A question asked mid-operation vanished on its own.** "Abort the rebase?",
  "Skip this commit?" and "Drop the emptied commit?" — in the Rebase view, the
  conflicts dashboard and the merge editor — closed a moment after they
  appeared, answered by nobody, whenever anything in the repository moved: the
  refresh after every git write rebuilt the view under them. They stay until
  you answer now. Switching to another repository still closes them, since
  the answer would act on the new one.
- **A merge in progress was thrown away by the same refresh.** Accepting
  changes and then saving a file elsewhere, or running `git add` in a
  terminal, rebuilt the merge editor from scratch. The editor, its changes and
  its questions now survive the refresh.
- **Writing the conflicted file itself from outside threw the merge away.**
  With the merge editor open and changes accepted but not applied, a save in
  another editor, a formatter or a command in a terminal rebuilt the editor
  from the new file, silently. The editor and its work now stay, and the bar
  above it says the file changed on disk, with **Reload from disk** (asks
  first, since it discards the work in the editor) or **Keep my merge**
  (Apply then asks before replacing what is on disk).
- **With Settings ▸ Merge resolving in a JetBrains IDE, every refresh opened
  another merge window** — and removed the files the previous one was editing.
  The file is handed over once.
- **The launcher path in Settings ▸ Merge accepted any program.** It is run
  when a conflict opens, so it is kept only when it is a JetBrains IDE
  launcher (or the IDE's install folder); anything else is refused, and the
  field says so instead of quietly going back to the old value.
- **In a linked worktree, a stopped operation did not appear until you clicked
  something**, and neither did a commit made there from a terminal. The
  repository watcher watched the worktree's own folder, not the ones git
  writes to.
- A conflicted file git could not read (a locked index, a killed git) says so
  in the pane, instead of leaving the previous file on screen.
- **Taking a side of a submodule conflict recorded the wrong commit.** It
  staged whatever commit the submodule happened to have checked out — often
  the other side's — and said it had kept the side you chose. It now records
  that side's commit (the submodule's own checkout is left for you to update).
  Holding **Hold to undo** on a submodule or a symbolic-link conflict brings
  it back too; it used to fail, or write the conflict markers as the link's
  target.
- **In a narrower window the merge editor's Apply was out of reach.** Beside
  the file list the editor is one pane of the window, and its bottom bar ran
  past the pane's edge: at 1000px, Apply, Continue and the note saying what
  Apply would save were cut off. The bar wraps, and so do the dashboard's rows,
  which had squeezed a file's name to nothing beside its buttons; the toolbar
  folds to fit, where its change counter used to run off the edge.
- **Apply non-conflicting changes could lose one side's deletion.** Where both
  sides rewrote the same line and one of them also deleted the next, the
  change was taken as "the same on both sides", and the deletion was dropped
  without a word. Each side is now compared over everything it changed.
- **Accepting a side writes exactly that side's lines**, also at the very
  start and end of the file: a final newline, a blank last line, and a line
  added after a last line with no newline were lost or doubled. The diff's
  copy arrow had the same fault, and is fixed with it.
- With *Trim* or *Ignore whitespace*, a change that only touched whitespace
  was dropped, and the result kept the original bytes; it is shown as a
  change, in the lighter shade, with a hover that says only whitespace
  changed. A side that only changed its line endings is no
  longer a conflict over the whole file, and word highlights under *Ignore
  whitespace* are drawn at the right columns.
- With the merge editor open, F7 and ⌘Z in another editor elsewhere in the
  app drove the merge. They stay with the editor they are pressed in.
- **A range of reverts was called a cherry-pick** once you had committed one of
  them yourself, and its Continue could never work; it is a revert again. And
  when git declines to rewind an Abort (after such a commit), it says the
  branch was left where it is instead of "aborted".
- **The IDE routes skip what an IDE cannot merge.** With Settings ▸ Merge
  resolving in a JetBrains IDE, opening a binary (or a file deleted on one
  side) put up an error — again on every refresh — instead of the panel that
  resolves it; showing diffs in the IDE handed it a binary as garbled text.
- **Open in WebStorm (or your IDE) from the merge editor** now closes the
  editor and keeps **Mark resolved** on screen, as the Settings route does; it
  left the editor open over the IDE's work, with Mark resolved only in a
  passing notification. **Resolve here instead** now sticks: a refresh used to
  send the file back to the IDE and open another window.
- **The keyboard follows the merge editor.** Merge… puts it in the editor, and
  Close or Apply puts it back on that file's row; answering one of the
  editor's questions returns it to the button that asked. It was left on
  nothing, and Tab started again from the top bar.
- **Apply asks before writing over a resolution the merge editor did not
  make.** A file already resolved when it opened (no conflict markers left —
  fixed by hand, or by git rerere) says so beside its name, and Apply asks
  before replacing that resolution with the Result.
- **A submodule conflict is called a submodule**, not a "Conflicted binary
  file": the panel says what a gitlink is and that its checkout is left
  alone, and the dashboard row names the commit each side points it at. A
  symbolic link is called one too.
- **The top-bar chip says "Ready to continue"** when every conflict is
  resolved, instead of "Merging · paused". In a narrower window the chip was
  cut short, or the **Open in** button covered the search box; the bar makes
  room for both now.
- **The Rebase view names its verbs** ("Continue Rebase", "Abort Rebase"), its
  buttons show the focus ring, and when one ends the rebase the keyboard stays
  in the view instead of falling to the top of the window.
- Skipping the last patch of a `git am` said "All patches applied"; it now
  says the patch was skipped.
- The dashboard's finished card had Close and Continue as two identical
  primary buttons; Close is secondary. Delete and Abort buttons are readable
  in the light theme.
- **Pull failed with git's advice instead of doing something about it.** When
  your branch and its upstream had both moved on and nothing in your git
  config said how to reconcile them, Pull came back with git's own note for a
  terminal — *"You have divergent branches and need to specify how to reconcile
  them"*, followed by three `git config` commands to run. Pull now says what
  has happened, in commits ("*'main' and origin/main have both moved on — 2
  commits here, 3 commits there*"), and offers the choice git is asking for:
  **Merge**, **Rebase**, or cancel. Each option says what it will do to your
  history. Nothing is changed while the question is open, and picking one
  applies to **that pull only** — your `pull.rebase` setting is never written.
- **A pull that stopped on conflicts looked like a failure.** A merge that
  conflicted said *"The operation failed."*; a rebase that conflicted showed
  git's *"Resolve all conflicts manually… git rebase --continue"* in a red
  error (and sent a crash report). Pull now says how many files conflict and
  takes you to **Changes**, where the conflicts dashboard (Continue / Abort)
  and the merge editor are waiting — from the top bar and from the Branches
  list alike.
- **Pressing Pull again before finishing that merge asked a question that
  could not be answered.** The top bar still said *Pull 1*, and pressing it
  asked *"Merge or Rebase?"* about a merge already in progress — then showed
  git's *"Pulling is not possible because you have unmerged files"* in red
  whichever you picked (and sent a crash report). Pull now says a merge (or
  rebase) is still in progress, how many files are still conflicted, and
  takes you back to **Changes** to finish or abort it.
- **Cancelling the Merge / Rebase question left stale counts.** The pull had
  already fetched, so the ↓ counts on the top bar and in Branches described a
  remote that had moved on. They refresh now.
- **Pull asked "Merge or Rebase?" when it could not reach the remote.** Offline,
  or with the remote gone, Pull could ask how to combine commits it had never
  been able to fetch. It now shows the connection error.
- **"Commit & Push" could offer to force push over someone else's commits.**
  When the push was refused because a colleague had pushed — and their commits
  had already been fetched — the app offered **Force push**, promising the
  lease would refuse if anyone else had pushed. It would not have, and their
  commits would have been deleted from the remote. Force push is now only done
  when the commits it replaces are ones you rewrote (an amend or a rebase),
  and never over a version your branch never had, such as the same commit
  amended on another machine and fetched in the background. Otherwise the
  toast says "Committed, not pushed", why, and offers **Pull**.
- **Renaming a published branch answered its own question.** "Rename it on
  origin too?" closed itself a moment after it appeared, as if you had picked
  **Keep tracking**. It now waits for your answer.
- **Projects with a token that lacks the Projects scope** no longer sends a
  crash report; GitHub's message naming the missing scope is shown instead.
- **Agent Access could never work in a downloaded build.** Settings ▸ Agent
  Access offered **Add** for Claude Desktop, Cursor, VS Code and Windsurf, but
  the MCP server was not included in the app — every build said *"Run `npm run
  build` in apps/mcp"*. The server now ships with the app, and the config it
  writes starts it with GitStudio itself, so no separate Node install is
  needed.
- **Settings ▸ Git Identity needed a repository open.** Your git name and
  email are global — they belong to you, not to a repository — but with no
  repository open the card showed two empty fields and **Save identity**
  answered *"No repository open."*, which is exactly when a new install sets
  them. The card now reads and saves your global identity either way.
- **An empty GitHub repository read as broken.** Browsing a repository nobody
  has pushed to yet painted "Couldn't read this repository" with a Retry that
  could never help (and sent a crash report), **Go to file** showed its "This
  repository is empty" note as a red error, and the branch switcher failed
  with a red toast. The page, the file browser and Go to file now show it as
  empty, and the switcher says there are no branches yet.
- **Projects could fail, or look complete while missing an entry.** When the
  repository behind your remote had been renamed, deleted or moved out of
  your account's reach, Projects failed altogether, in GitHub's own words, and
  sent a crash report. And when GitHub listed a project, a card or a pull
  request's review thread it could not return, the rest showed as if it were
  everything. What can be read is shown now, and the Projects list, the board
  and the review panel say how many entries could not be read.
- **A repository you can't read said it wasn't a repository.** Opening one
  whose `.git` folder you don't have permission to read said *"… is not inside
  a Git repository."* in red. It now says it is a Git repository you don't have
  permission to read (or one that belongs to another account, or may be
  damaged). Opening a folder that isn't a repository is no longer shown as an
  error either.
- **Start rebase over uncommitted changes showed git's refusal.** The Rebase
  view now says you have uncommitted changes to commit or stash first, before
  anything is written. With `rebase.autoStash` set, git still stashes them and
  the rebase runs, as before.
- **Pull over uncommitted changes looked like a failure.** When your edits were
  in the pull's way — a file the incoming commits change, or any edit when
  pulling with rebase — Pull showed git's *"Your local changes to the following
  files would be overwritten by merge"* (or *"cannot pull with rebase"*) in
  red, after the fetch's own lines, and sent a crash report. It now says which
  files are in the way and offers **Stash & Retry** — stash them, pull, and put
  them back — or **Cancel**.
- **Revert, cherry-pick, checkout, merge, rebase and stash apply over your
  changes showed git's refusal and sent a crash report.** Reverting a commit
  while you had an edit to a file it touches showed *"Your local changes to the
  following files would be overwritten by merge … fatal: revert failed"* in
  red, as if the app had failed. Every command that applies commits — Revert,
  Cherry-pick and Check out (from the commit page, the Commits list and the
  Branches view), Merge, Rebase onto, Create and switch, a stash's Apply and
  Pop, and a pull request's Checkout — now says which of your changes are in
  the way (*"Your uncommitted changes to notes.md are in the way of the
  revert"*) and offers **Stash & Retry** or **Cancel**. Stash & Retry puts your
  changes back exactly as they were, staged ones staged; when they can't simply
  come back (they conflict with what came in, or the command stopped on
  conflicts of its own) it says which stash they are in. Its stash is named
  after the branch the way you write it ("GitStudio: before merging
  release"). Nothing is sent as a crash report — and a command that fails for
  any other reason still is.
- **Stashing chosen files could stash the wrong ones.** A file whose name
  git reads as a pattern — `:notes`, `*draft*`, `a[bc].txt` — was stashed as
  that pattern: the files it matches went into the stash, and the file you
  chose stayed where it was (and Stash & Retry could not clear it out of the
  way). Every file is stashed by its exact name now.
- **"Resolve them and commit" during a rebase.** When a command was refused
  because files still had conflicts, the message told a rebase, cherry-pick,
  revert or `git am` to commit. It names each operation's own way on now
  ("continue the rebase", "commit the merge"), and after a stash pop just
  "resolve them".
- **Taking the file's side of a file/folder conflict deleted the folder.**
  When one side has a file and the other a folder at the same path (a
  `rebase --apply` or `git am` can stop so), **Accept Yours** or **Accept
  Theirs** for the file removed the folder and every file in it, and Continue
  committed the loss. It now changes nothing and says why; taking the side
  without the file keeps the folder.
- **The Assistant and Agent Access could end a stopped merge.** Asked to check
  out a branch, create one, or reset while a merge, rebase, cherry-pick,
  revert or `git am` was stopped, their git tools ran it: the stopped merge,
  cherry-pick or revert was over, and a rebase had its branch moved out from
  under it. They now refuse, in the words the app uses — what is in progress,
  finish it or abort it first — and a refusal over your edits names the
  files.
- **An Assistant answer stopped appearing while the window was hidden** or
  minimised, until you showed it again; it keeps streaming now.
- **Commands pressed while a merge, rebase, cherry-pick, revert or `git am`
  was stopped showed git's refusal, sent a crash report — and some changed the
  stop.** Merge, Rebase onto, Check out, Cherry-pick, Revert and a stash's
  Apply and Pop, pressed while an operation was waiting for you, showed git's
  *"Merging is not possible because you have unmerged files"*, *"You have not
  concluded your merge"* or *"It seems that there is already a rebase-merge
  directory"* in red, and filed it. During a `git am` — and for a pull with
  rebase during a cherry-pick or revert — your resolved files were offered to
  **Stash & Retry**, which took them out of the operation. And a checkout, or
  a new branch, quietly ended a stopped merge, cherry-pick or revert. Each now
  says what is in progress and how many files are left to resolve — finish it
  or abort it first — and nothing is filed; a checkout, a new branch, a merge,
  a rebase or a pull is not run over a stopped operation at all.
- **With `pull.ff only` in your git config, a diverged branch got git's
  advice.** That setting is one git's own advice suggests, and Pull then showed
  *"Diverging branches can't be fast-forwarded"* and its hints in red, and sent
  a crash report. It now asks **Merge** or **Rebase** like any other
  divergence — for that pull only; your setting is left as it is.
- **Agent Access could point an agent at a copy of GitStudio that disappears.**
  Opened straight from Downloads or the disk image, macOS runs GitStudio from a
  temporary copy, and an agent set up from it stopped working once GitStudio
  quit. Agent Access now asks you to move GitStudio to Applications first. And
  when GitStudio has moved since an agent was set up, the card shows it as
  **Moved** with a **Re-add** button, instead of **Connected**.
- **A branch named like an option could discard your work.** A branch called
  `-f` (git's plumbing and a fetch can make one) was checked out as
  `git checkout -f`, which throws away every uncommitted change. Every door now
  refuses it, says why, and offers to rename the branch.
- **A branch and a tag with the same name** (`release`, say) were told apart
  only by git's short names, "heads/release" and "tags/release", and several
  commands got the wrong one: checking out the branch left HEAD detached while
  saying it had switched, a merge was recorded as "Merge branch
  'heads/release'", publishing pushed a branch called `heads/release`, a
  fast-forward pull created one, and rename and delete found no branch. The
  default branch beside a tag of its name lost its **default** pill, was
  measured against the tag, and **the finished-branches sweep offered to
  delete it**. Every branch action now names the branch exactly, and the
  Branches view, the switcher, chips, menus and the top bar say "release".
  Beside a local branch called `origin/x`, the remote branch's row said it
  lived on a remote called "remotes", and **Pull into**, **Delete remote
  branch** and checking it out failed. The Assistant's and Agent Access's
  checkout and branch delete go by the exact name too.
- **Commit graph branch filter (#30), after its first release:** with many
  branches (about 800 on Windows) the filtered graph showed an error instead
  of history; **Show only** a branch you are not on also showed your current
  branch's history; **Current branch** stayed on the old branch after a
  checkout, and **Local only** missed branches made after it was picked; on a
  detached HEAD the graph said "no commits yet"; a new filter opened far down
  the list and loaded every page. The chips in a commit's details now open the
  same menu as the graph's (and no longer show `origin/HEAD`, whose menu could
  do nothing); revealing a commit the filter hides offers to add a branch that
  has it (*Add main to the filter*) before **Show all branches**; and the open
  picker's labels are readable in the light theme.
- **Crash reports no longer carry a repository's name** when an error message
  quotes it (GitHub's "Could not resolve to a Repository with the name …"
  did), or a quoted path.

## [2.0.2] - 2026-09-21

### Added
- **Filter the Commit Graph by branch.** A **Branches** picker in the Commits
  toolbar rebuilds the graph around only the refs you tick, instead of every
  branch, remote and tag at once. Presets for **Current branch**, **Current +
  upstream**, **Local only** and **All**; a filter box for busy repositories;
  ref chips follow the selection; right-click (or ⌥-click) a chip for **Show
  only this branch** / **Add to filter** / **Remove from filter** / **Checkout**.
  Remembered per repository. Revealing a commit the filter hides says so and
  offers **Show all branches**. (#30)

### Fixed
- **Compare lost the file you were reading.** A change under `.git` (another
  tool's fetch, or git refreshing its index under a plain `git status`), ⌘R, or
  coming back to the window after editing in your editor rebuilt the Compare
  view and opened its *first* file. Compare now re-reads the comparison in
  place: if nothing changed the page is untouched, if it changed the file you
  had open is reopened, and only when that file left the comparison does the
  selection move. (#24)
- **The commit list came back blank from another view.** Scroll the Commits
  list, look at Changes, come back: the rows were still there, but none of
  them were on screen, and scrolling moved the scrollbar without moving the
  list. The view is kept alive and re-parented on the way back, which tore
  down the list's virtualizer and never rebuilt it. It rebuilds on re-attach
  now. (The sidebar rail had the same shape and is fixed with it.)
- **The Commits view's CHANGES column cost up to three git processes per row**
  and stopped answering past sixty rows; it is one process per visible window
  now, and every row is answered. The Code view's commit count no longer walks
  the whole history on every visit.


## [2.0.1] - 2026-09-19

### Fixed

- **A downloaded `.dmg` opened to "GitStudio is damaged"** on macOS 15 and later,
  with no way through. The shipped bundle had no signature at all — with no
  Developer ID configured, electron-builder skips signing entirely. The build
  now ad-hoc signs the bundle (`build/afterPack.js`), so a quarantined copy gets
  the ordinary "Apple could not verify…" prompt and an **Open Anyway** in
  System Settings ▸ Privacy & Security instead of a dead end. Homebrew, the
  one-line installer and the in-app updater were never affected, and a real
  certificate replaces the ad-hoc signature the moment one is configured.
- **Numbered lists with blank lines between the items** — the way every model
  writes an answer, and most people write an issue — rendered as one list per
  item, so the reader saw "1. 1. 1." in the Assistant, in issue and PR threads
  and in READMEs. A blank line no longer ends a list when another item follows
  it, and a wrapped item's indented second line stays inside the item.
- **Homebrew installs opened to "GitStudio is damaged"** on macOS 15 and later.
  Homebrew quarantines every download and no longer offers `--no-quarantine`;
  the cask now strips the attribute after installing — from the framework
  symlinks too, which `xattr -dr` skips — and its caveats say what to run if
  macOS still refuses. Homebrew is one line now — `brew install --cask
  gitstudiohq/gitstudio/gitstudio` — through the new
  [GitStudioHQ/homebrew-gitstudio](https://github.com/GitStudioHQ/homebrew-gitstudio)
  tap, which the release job updates; no `brew tap` URL and no `brew trust`,
  because the fully-qualified cask name is Homebrew's own consent path.
- **`irm https://gitstudio.dev/install.ps1 | iex` died after the download** on
  Windows PowerShell 5.1 — the shell a fresh Windows machine runs it in — because
  the installer was started with an empty `-ArgumentList`, which 5.1 rejects. The
  switch is passed only with `-Silent` now, and a failure `throw`s instead of
  `exit`ing the caller's session.
- **`install.sh` on Linux** now says up front when `libfuse2` is missing (the
  AppImage needs it; Ubuntu 22.04+ and Debian 12 no longer ship it) and installs
  the launcher icon it used to only make a folder for.
- **`SHA256SUMS.txt` omitted the `.rpm` and `.tar.gz`**; the release job hashes
  every format now.

- **winget**: `GitStudioHQ.GitStudio` is submitted to the community repository
  (microsoft/winget-pkgs#437547); once it lands, every later release opens its
  own update PR from the release workflow.

## [2.0.0] - 2026-09-18

The version number is the honest one: this is not a point release. Split panes
are gone, Home is a workbench, repositories are understood by the folders they
live in, and the app reads GitHub without cloning. The desktop app also
installs three new ways — `curl`, Homebrew, and the Windows installer it
always had.

The redesign wave: full-page details instead of split panes, a Home that is a
workbench, and repositories understood by the folders they live in.

### Added
- **Home is a workbench.** The open repository's state (staged/unstaged, commits
  to push, merged branches to sweep, stashes, last commit) with Push and Fetch
  on the card; your other repositories with `●3 ↑1 ↓2` working-tree signals;
  a Needs You card that reaches across every repository.
- **Repositories destination.** Track many folders; the app learns them from what
  you open; grouping two levels deep by the folder a repository actually lives in;
  clone a URL from the same screen; linked worktrees list as checkouts and are
  never counted as repositories.
- **Search with a scope** — this machine or GitHub — from the topbar field, ⌘K, or
  Home. Organizations and Gists live in the GitHub rail group.
- **Issues and pull requests as full-width lists with full-page details**: real
  columns, state tabs with counts, label/assignee/milestone/author facets (PRs:
  base, review state, origin), five sort orders; close with a reason; lock;
  reference in a new issue; comments edited/deleted/quoted/linked; reactions; the
  timeline of what happened; linked PRs and participants in the rail.
- **Pending reviews.** Line comments queue locally and post as ONE review with
  your verdict — ranges, pending cards in the diff, the queue visible in the
  composer, the review pinned to the head you read.
- **Branches as a table** with creator and contributors for local and remote
  branches, and who cut each tag.
- **Images** load in issues, PRs and markdown, including private-repository
  attachments.
- **Open in your editor**, from the top bar beside Push — and from Home and every
  repository's menu. The editors on this machine are found on their own: app
  bundles, the folders their command-line tools live in, Windows install paths,
  not just PATH (which a Dock-launched app barely has). Each one shows its OWN
  icon, read from the application itself, so the list is six marks you recognise
  rather than six copies of a generic glyph. Settings ▸ Editors picks your
  favourite, decides which ones show, and takes a custom command with `{path}`.
- **The Assistant grew up.** A centred transcript with the chat's title in the
  header; an empty state that offers six quick actions as cards saying what each
  does; Enter sends (Shift+Enter for a new line); every answer copies as Markdown;
  a failed turn offers Try again; "Jump to latest" when an answer streams below
  where you are reading; delete a chat from its history menu; the composer says
  which repository and branch the agent is working in.
- **A macOS 26 app icon.** The Dock icon is an Icon Composer icon the system
  renders itself — the size and glass of every other app — instead of a legacy
  icon Tahoe framed smaller; on macOS 11–15 the tile sits on Apple's icon grid.
  The in-app mark is the extension's activity-bar mark, in colour.

- **Read any GitHub repository without cloning it** — files, folders, README,
  branches, go-to-file, and the 50 most recent commits — for your own
  repositories and for anything you find by searching. The app says plainly
  which world a repository is in: `on this machine` with a folder, or `on
  GitHub` with a globe, the same two words on every list, row and page.
- **The top bar names both repositories.** While you read someone else's code it
  shows what you are reading, then `WORKING IN` and the clone your controls act
  on — because Push, Fetch, the branch switcher and Open-in-editor never stopped
  belonging to the repository you have open.
- **The details panel folds away** on every page that has one, and the choice is
  remembered.

### Fixed
- **Push, Fetch and Open in your editor now say which repository they act on.**
  They always acted on the clone you have open; while you browsed a different
  repository on GitHub, nothing on screen said so. "Push 2 commits to
  origin/main" named neither end.
- **Clicking a branch in the commit graph highlights it.** It opened the right
  tab, cleared the filters and scrolled to the right row, then marked that row
  with a CSS class that had no rule — so nothing happened, ever. The mark now
  stays until your next click or key press instead of fading in under two
  seconds, and a tag no longer lands on a branch that happens to share its name.
  The refs folded behind a row's "+N" pill can be opened too, rather than only
  read on hover.
- **Cloning from a browse page lands in the repository it cloned** instead of an
  empty search screen with the Back button disabled.
- **Screens use the window.** Every detail page — issue, pull request, run,
  release, gist, branch, repository — was pinned to an 820px column whatever the
  window size, leaving most of a large display empty; the column now grows with
  the window while running text keeps its reading measure. Home, Compare, the
  project board, the Branches subject column and the Code browser were capped
  the same way.
- **Destructive actions ask first.** "Move to Trash…" sent a whole working copy
  to the Trash on one click, ellipsis and all; "Rebase current onto…" rewrote
  the current branch's history straight from a menu; and the commit details
  toolbar ran Checkout, Revert and Reset with none of the confirmations the
  identical right-click menu has always shown — while its Branch and Tag
  buttons dispatched with no name at all and came back as an error blaming you
  for a request the app had failed to build. Both doors now ask the same
  questions from the same table.
- **The new-pull-request form stops throwing your description away.** It
  validated the title and branches *after* the modal had closed, so an empty
  title discarded however much you had written and complained over an empty
  screen. It validates before it closes, ⌘Enter submits, and a background
  navigation can no longer take unsaved text with it.
- **Requesting reviewers shows them.** Every other rail edit repainted; this one
  did not, so the people you had just asked stayed invisible and could be asked
  a second time.
- **The keyboard reaches the Checks tab.** Its rows were bare divs with a
  pointer cursor: a failing check's logs could not be opened without a mouse.
- **Dragging the file-list divider in Changes resizes the file list.** The
  keyboard and the pointer wrote to two different elements, so the drag moved
  something other than the column it was dragging.
- Edit buttons on an issue opened from the Inbox, My Work or a deep link were
  dead clicks — the page's router was parked in a module global that only one
  entry point ever set.
- Every copy action is routed through the app's clipboard helper — Copy path,
  Copy clone URL, Copy link on a comment, and the job log's Copy. They confirm,
  and they fall back to the main process when the browser refuses; raw, a
  refused write was swallowed and copying looked identical to doing nothing.
- "Reset plan" in the rebase workspace asks first when there is something to
  lose. Reorders, drops and reworded messages exist nowhere else until the
  rebase runs, and one click threw all of it away.
- "Open on remote" on a commit opens the commit. The button was drawn whenever
  the repository had a remote, emitted an action nothing listened for, and did
  nothing at all.
- A peek that fails to load says why, and offers a Try again that works. It used
  to say "try again" with nothing to try, and discarded the error unread.
- "Mark all read" says what it does. Its tooltip repeated its own label, and in
  the bell popover — where the label is hidden — that tooltip is the button's
  only name. It now says the request marks the whole inbox on GitHub, which is
  more than the list in front of you shows.
- Repositories spelled it "organisation" while the rest of the app, the rail and
  GitHub itself spell it "organization".
- Go to file counted "1 files".
- Stashing the whole working tree said "Stashed 0 files."
- **Light theme is readable.** Borders were within 1.15:1 of the page, which is
  not a hairline; row hover was 1.04:1, which is no hover at all; state badges
  had no edge, board status dots were painted over with a wash that made them
  ghosts, and a dozen labels fell under the contrast minimum because they were
  dimmed with opacity, which spends contrast on a light ground and keeps it on a
  dark one. Line numbers in dark were dimmer than any editor renders them.
- Extension rebase: folding the newest commit into the one below was refused
  (#27). Extension compare: open diffs collapsed on a timer (#24).
- The Code page header lines up with the file list and README below it, and the
  README fills its card instead of stopping four-fifths of the way across.
- **Reacting no longer reloads the page.** A 👍 on an issue or a pull request
  refetched the whole thread and repainted every comment, the timeline and the
  rail to move one number by one — a whole-screen flash on a single click. The
  strip now updates itself and puts the value back if the request does not stick.
- The Assistant's composer is one field with the send button inside it, which
  fixes a focus ring that used to draw a boundary excluding the very button it
  was meant to contain. The dock chat's Send also stops sitting lit over an
  empty box.
- Repositories tells folders from repositories: folder icons carry the accent and
  repository icons do not (the rule the Code view already used, running backwards
  here), a repository's name is the largest thing on the page, and its origin sits
  beside that name instead of ~470px away across an empty row.
- On GitHub, each owner is a section you can collapse — ⌥-click collapses every
  owner — and a section head that is pinned to the top now looks pinned.
- The app icon is redrawn: a bolder cube with real separation between its three
  faces, heavier graph lines and solid nodes, filling the tile the way Apple's
  icon grid expects. The old one faded out at Dock size, and the framing left
  the mark floating in a large empty square. The tile is a neutral grey rather
  than near-black, so it never glares beside a light Dock.
- Streaming answers no longer lose the reader partway through a long reply: the
  throttled Markdown paint scrolled before it grew, so the transcript stopped
  following after the first big paragraph.
- List headers are two lines at every width with refresh on the title line;
  menus hang from the control that opened them; completed issues are purple
  (the merged family), never the failure red; check rows are clickable only when
  they link somewhere; the Checks pill agrees with the Checks tab.
- **Opening a file in a commit no longer throws.** Every click produced seven
  uncaught errors — `getNavigationTree`, `provideInlayHints`,
  `getSyntacticDiagnostics` — because the editor loaded four language services
  that each want their own web worker while the app ships only the base one.
  The app has never offered IntelliSense, so the services are gone; syntax
  highlighting and diffing are untouched.
- **A file diff opens in the panel at the bottom, full width.** In the commit
  details column it got 571px of a 1600px window — under the threshold where the
  editor gives up on side-by-side, so every diff quietly opened inline — while
  the rule that made room for it pinned the graph to a third of the width, below
  its own breakpoint, so the column header and four columns vanished. Closing
  the details panel then left a third of the screen blank. Code needs width; the
  panel's height is the thing you were already able to drag.
- **The graph and the details column resize freely.** The divider had four
  pixels of travel on a 1440px window, and none at all at 1280 — a guard meant
  to protect the graph's columns had collapsed into a lock on exactly the widths
  most laptops use. The panel now opens to nine tenths of the window instead of
  stopping at six.
- **The commit graph keeps its graph and Branch/Tag columns when it narrows.**
  Below 620px it used to drop the whole column header — labels and resize grips
  together — while still spending width on Changes and Author. Now the metadata
  yields first, the header stays at every width, and a branch name is never
  ellipsised to make room for a column you can read in the panel.
- **A selected tab, segment, row or menu item answers the pointer.** One cascade
  mistake repeated eighteen times: the `:hover` rule sat immediately before the
  `.active` rule at the same weight, so the selected thing was the one element
  on screen that could not light up. Hovering the branch you are on, in the
  branch switcher, did nothing at all.
- **Dropdowns that were not dropdowns.** The two native pickers (a new pull
  request's branches, a workflow's inputs) had no pointer cursor and no hover
  state; a pull request's file rows were stuck on the arrow while being
  perfectly clickable; and the cursor turned back into an arrow as it crossed
  the second line of a row that was still one click target.
- **The Output log can be selected and copied**, and there is a Copy button for
  the whole of it. Its filter and Clear controls no longer sit in the status bar
  over a closed panel, and they are status-bar sized rather than full app
  buttons overflowing a 23px strip.
- **Scope and filter controls sit beside the title they belong to**, on every
  list, instead of being pushed across the header to huddle against the action
  buttons.
- **A segmented control is one control.** There were three implementations at
  three heights, three corner radii and three weights; the selected one drew a
  square ring inside a rounded, clipped box, so its corners were sliced flat and
  its inner edge doubled with the next button's divider. One track, one pill.
- **The split button is one button.** Three later rules re-rounded and
  re-shadowed each half, so a control that was flush to the pixel still read as
  two blocks, and hovering the caret deleted its colour outright.
- **A reference to another project goes to that project.** "mentioned this in
  #12" routed into the repository you were reading and opened whatever carried
  that number there; the Development rail keyed its linked pull requests by
  number alone, so two from different projects collapsed into one row. Both name
  their repository now, and open it in the reader the Inbox already uses.
- **The app icon's nodes are part of the mark.** They were holes punched through
  the artwork, so the circles showed whatever sat behind the icon — which on a
  light ground let the grey through and changed the logo's character. The lines
  and circles are bolder, and the light variant is a genuinely light tile rather
  than the dark one lightened by fifteen values out of 255. Picking Light or
  Dark in Settings changes the Dock icon again on macOS 26.
- **Menus follow the control that opened them** when the list underneath
  scrolls, instead of floating over unrelated rows; and a menu whose trigger has
  scrolled out of sight closes.
- A README fills its card on a repository page instead of stopping 820px in with
  every heading rule running past it. Issue and pull-request bodies keep their
  reading measure but sit centred.
- Issues, pull requests and Actions start clean when you switch repositories,
  instead of showing the previous one's search, sort and facets.
- "Create pull request" in Changes reads the branch you are on when you press
  it, not the one resolved before HEAD had loaded. "Collapse all projects"
  collapses the folder whose menu you opened, not every folder on the screen.
  Go to file offers a retry when the listing fails, instead of a dead search box.

## [1.6.0] - 2026-08-26

### Added
- **Prune deleted remote branches on fetch.** Fetch now passes `--prune` by
  default, so remote-tracking branches deleted on the remote drop out of the
  branch list instead of lingering as stale entries. Only stale remote-tracking
  refs are removed — your local branches are never touched. Toggle it in
  Settings → Fetch. (#23)

## [1.5.1] - 2026-08-22

### Fixed
- **Amending a commit you had already pushed could not be pushed.** Rewriting a
  commit leaves the branch ahead *and* behind its upstream, so git refuses an
  ordinary push. Committing with Amend ticked reported "Committed, but push
  failed" and left you there; it now offers a force push using
  `--force-with-lease`, which still refuses if someone else has pushed.
- **The commit box stayed empty when you ticked Amend.** It was meant to prefill
  with the commit you are amending. The command that fetched it passed a NUL
  byte as a field separator, which Node refuses to put in a process argument —
  so the call threw on every attempt, the error was swallowed, and the box was
  simply always blank. The message now prefills in full, body and trailers
  included, so editing a subject no longer means retyping the rest.

## [1.5.0] - 2026-08-21

The commit graph is shared with the extension, so this release is mostly that
work arriving here.

### Added
- **The commit graph fits what is in it.** The Branch/Tag column measures the
  busiest row you have loaded rather than sitting at a fixed width, and a chip
  may grow with the column — so a long remote branch renders in full instead of
  ellipsizing at every width. It only spends width that is spare, so a narrow
  window gives it back to the commit message.
- **Hover cards for anything a row had to cut off.** A clipped ref chip or commit
  message shows in full on hover, wrapped. Hovering an author shows who they are
  — full name, the address the commits are keyed on, how much of the loaded
  history is theirs, and when.
- **Resizable columns you can find.** The dividers are visible at rest, take the
  accent while you drag one, and the grab zone is the full header height.

### Changed
- Added, modified and deleted are green, blue and red. The previous palette made
  "added" a sage green and "modified" a tan, which at the size of a 4px bar or a
  single letter read as the same warm grey.
- The graph's lanes, nodes and avatars are larger, and the lane strokes heavier.
- Author, Changes, Date and SHA are narrower, and every column's text is inset
  from its divider rather than butting against it.

### Fixed
- **The graph counted git notes as history.** `git log --all` includes
  `refs/notes/*` and `refs/stash`, so notes commits were rows in the graph and
  shifted the page boundaries under paging — commits went missing as you
  scrolled.
- **A commit on two remotes drew one chip and no `+N`.** The overflow pill
  rendered only if it still fit, and missed by two pixels at some widths — so the
  row claimed to have one ref.
- **Dragging a divider could wreck the columns.** The resize was bounded by each
  column's own limits with nothing watching the total, so the trailing columns
  collapsed to nothing once the widths overflowed.

## [1.4.0] - 2026-08-19

### Added
- **Tick individual changes in a diff.** In Split view every change carries a
  tri-state tick — staged, unstaged, or partly staged — and clicking it stages or
  unstages exactly that change, leaving the rest of the file untouched. Inline
  view says where to find them: Monaco draws deleted lines with no line of their
  own there, so a deletion has nothing to attach a tick to.
- **Select files in the Changes list.** Shift-click for a range, Ctrl/Cmd-click
  for individual files, Ctrl/Cmd-click a section header for the whole section. A
  plain click still opens the file.
- **Stash a selection** — drag it onto the stash target that appears while
  dragging, use the selection bar, or right-click a row. This is the app's first
  stash UI.
- **Stage, unstage or discard several files at once** from the row menu, with one
  refresh at the end rather than one per file.
- **A stash button in the Changes toolbar** that follows your selection and says
  what it will take — "Stash all changes…" against "Stash 3 selected files…".

### Fixed
- **Partial staging wrote different bytes than `git add` would.** Staging lines
  bypassed the clean filters `.gitattributes` and `core.autocrlf` apply, so in a
  repository normalising line endings, staging one hunk could show the whole file
  as modified and a commit could carry CRLF into an LF history.
- **"Stage lines" did nothing in Inline view** — which is the default on a narrow
  window — because it read the side-by-side editor that mode does not create.
- **"Stage lines" ignored every cursor but the first.** Alt-clicking several
  scattered lines staged only one of them, with nothing to say so.

## [1.3.0] - 2026-08-18

### Changed
- **The interactive-rebase list now reads newest-first, matching the Commits
  list.** Git replays the plan bottom-to-top, and the view says so. `squash` and
  `fixup` fold into the commit *below* them now, so a squash on the top row is
  allowed where the first row previously could not fold into anything.
  *(Reported by @wkornewald, #18.)*

### Fixed
- **The branch list and the top-bar branch name could show the repository you had
  just switched away from.** A ref lookup already running for the old repository
  would finish last and overwrite the new one's.
- **Returning to Branches after committing showed the list as it was before the
  commit,** with no refresh — and a later fetch or pull silently refreshed nothing
  at all.
- **Scrolling the graph while it reloaded could produce a jumbled history** —
  duplicated rows and mis-drawn lanes — because a page still being read was
  appended to history that had already been replaced.

## [1.2.0] - 2026-08-18

### Added
- **The Changes list keeps itself up to date.** Edit a file in your editor,
  switch back to GitStudio, and the list was whatever it last read — you had to
  hit Refresh or leave the view and come back. The app now watches the repository
  and refreshes on its own, debounced, and again whenever the window regains
  focus so changes made by any other tool show up too.
  *(Reported by @wkornewald, #17.)*
- **Check out a branch straight from the graph.** Right-clicking a commit offered
  only "Checkout", which detached HEAD even when the row was a branch tip. The
  refs on a row now head the menu — *Checkout main*, *Checkout origin/main* — so
  a branch tip no longer sends you to the Branches view.
  *(Reported by @wkornewald, #19.)*
- **Commit without staging first**, with a confirmation, and an optional
  **checkbox model** for the Changes view (one list, a tick per file) alongside
  the Staged/Unstaged split. Toggle it from the Changes toolbar. *(#16.)*

### Fixed
- **Stashing when there is nothing to stash no longer reports success**, and
  operations that git declines — reverting something already reverted, continuing
  a rebase with conflicts unresolved — explain themselves instead of showing an
  empty notification.
- **Being mid-conflict is no longer filed as a crash report.**

## [1.1.2] - 2026-08-17

### Fixed
- **Being offline, or having an expired token, is no longer treated as a crash.**
  1.1.1 stopped filing "Not connected to GitHub." as a failure report; its
  siblings kept arriving. Losing your connection, a revoked or expired token, a
  permission you never granted, GitHub's rate limiter and GitHub being down are
  all states you are allowed to be in — anyone on flaky wifi produced a stream of
  reports. There is now one policy for the whole GitHub layer: our bugs get
  reported, the network and your sign-in state do not. Nothing you see changes;
  the same message reaches the same place.
- **Committing with nothing staged showed an empty toast.** `git commit` reports
  that particular refusal on *stdout* rather than stderr, so passing stderr
  through produced a notification with no text in it. It now says which situation
  you are in — changes waiting to be staged, only new untracked files, or a clean
  tree — decided by asking git directly, so it reads correctly on a translated
  git too.
- **The Branch/Tag column reveals more branches as you widen it,** instead of
  stopping at four however far you drag. And the "+N" badge opens its own hover
  card immediately, naming each hidden ref's kind, rather than waiting on the
  browser's tooltip delay.

## [1.1.1] - 2026-08-15

### Fixed
- **Clicking a commit did nothing once the details pane was closed.** Clicking
  the row that was already selected emitted nothing at all, so the pane stayed
  shut. It now reopens — without re-fetching the commit or disturbing a diff you
  have open.
- **Branch/tag chips did not reflow while dragging the column.** Chips that do
  not fit are removed from the row rather than clipped, but only releasing the
  mouse re-rendered — so the column widened while the chips stayed folded behind
  a "+N", then everything snapped into place at the end.
- **The "+N" chip read as decoration.** Clicking it opens the commit details,
  which lists every hidden ref in full, but nothing said so. It now shows a
  pointer and a hover state, and its tooltip names each hidden ref *and* whether
  it is a local branch, a remote branch or a tag.
- **Not being signed in to GitHub was treated as a crash.** Opening
  notifications without a connected account raised an error that GitStudio filed
  as a failure report. It is a state you are allowed to be in, and is now handled
  as one.

## [1.1.0] - 2026-08-08

### Added
- **Push and Publish from the Branches view.** Previously only the top-bar sync
  widget could push, and only the branch you had checked out — so an unpublished
  or ahead branch could not be pushed from the list that was showing it. The
  branch menu now publishes (creating the remote branch and setting upstream)
  or pushes to the tracked remote.
- **Update notifications.** macOS cannot apply an in-app update to an unsigned
  build, so the app now asks GitHub whether a newer release exists and points
  you at the download rather than staying silent. Windows and Linux say when an
  update has been staged instead of replacing the app on quit unannounced.

### Changed
- **GitStudio no longer uses your OS keychain, so it can no longer ask for your
  password.** Electron's `safeStorage` keeps its master key in the login
  keychain, and on macOS that entry's ACL is bound to the app's code signature —
  so every rebuild or update invalidated it and the next read raised *"GitStudio
  wants to make changes. Enter your password to allow this."* Your GitHub token
  and AI keys now live in GitStudio's own AES-256-GCM store under
  `userData/secrets`, owner-only on disk, and every "is this connected?" check is
  answered from the filesystem without decrypting anything. Tokens saved by an
  earlier version are migrated the first time you actually use GitHub or an AI
  feature — one prompt at most, ever, and never at launch.

### Fixed
- **Git could hang forever on a credential prompt.** The app has no terminal, so
  when git asked for a username, password or key passphrase the question had
  nowhere to go and the operation blocked indefinitely. Git now fails fast with a
  real message; credential *helpers* (macOS Keychain, Git Credential Manager, any
  GUI askpass) are unaffected.
- **A deleted branch could reappear for a minute.** A request already in flight
  when the cache was invalidated wrote its pre-deletion answer back with a fresh
  timestamp, so the branch returned and the delete looked like it had failed.
- **The bottom dock could open far too tall.** A height dragged out for the
  terminal was replayed verbatim on a different window, leaving the graph a few
  rows tall; it is now clamped to a share of the current window.
- **Multi-line git errors were unreadable as toasts.** A toast collapses
  newlines, so git's "your local changes would be overwritten by merge" arrived
  as a run-on. Toasts now show the one actionable line.
- **Crash reports could include repo-relative paths and branch names.** git
  stderr is now scrubbed with the git-aware scrubber, matching what PRIVACY.md
  promises.
- **Agent Access could erase your MCP configuration.** Installing GitStudio's
  MCP server into a client whose config was not strict JSON — Cursor and VS Code
  accept JSONC, which `JSON.parse` rejects — replaced the entire file, deleting
  every other server you had configured. GitStudio now refuses to overwrite a
  config it cannot parse, and backs one up before writing.
- **Crash reports could contain file and branch names.** Git writes both into
  its error output, and the shared scrubber only removed things that are
  repo-independent (absolute paths, emails, remote URLs, tokens, SHAs). Reports
  now keep the diagnostic sentence and redact the identifiers, matching what
  [PRIVACY.md](PRIVACY.md) promises.
- **Git could hang forever waiting for a password.** A fetch, pull or push over
  HTTPS with no cached credential blocked on a terminal prompt that a desktop
  app can never answer, freezing the sync UI with no way out. Git now fails fast
  with a real error; credential helpers are unaffected.
- **Typing a commit message and then staging a file discarded the message** —
  along with the amend and sign-off toggles and any co-authors. The draft now
  survives, and clears when you commit or switch repository.
- **A merge or rebase in progress went undetected inside a linked worktree**, so
  the Abort / Continue banner never appeared and there was no in-app way out.
- **Deleting a local branch happened immediately, with no confirmation** — the
  only destructive action in the app that did not ask.
- **The Rebase workspace had no destructive colour at all**: a commit marked
  Drop rendered identically to a Pick, and the error banner lost its fill and
  border, because the two CSS tokens that view was written against were never
  declared.
- **Interactive rebase from a commit's actions said it "isn't available in the
  desktop app yet"** while the Rebase view sat in the sidebar. It now opens it.
- **Stale results could overwrite newer ones.** Selecting a second file or
  commit while the first was still loading painted the older diff; a graph
  refresh during paging spliced a stale page onto the reset list and corrupted
  the paging cursor; and a request in flight when the cache was invalidated
  re-seeded pre-mutation data, so a just-deleted branch reappeared.
- **Linux packages described themselves with an internal developer note.**
  `apt show` and software centres now get a real description.

### Release process
- The GitHub Release is created as a **draft** and only published once every
  platform's installer has built and uploaded, so a failed build can no longer
  leave a "latest" release with missing or zero installers.
