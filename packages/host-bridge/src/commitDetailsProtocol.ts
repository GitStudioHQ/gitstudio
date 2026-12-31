// Shared payload for the commit-details panel (the GitLens/GitKraken "inspect a
// commit" surface), used by the VS Code extension and the desktop app and
// rendered by the shared <gitstudio-commit-details> Lit element.
//
// TYPE-ONLY — no runtime, no vscode/node imports — so it stays importable from
// the webview, the extension host, and the desktop main process alike.

import type { CommitFileChange } from "./git";
import type { WireRef } from "./graphProtocol";

export type { CommitFileChange, WireRef };

/** Action ids the details panel can emit; the host maps them to git ops. */
export type CommitDetailsActionId =
  | "checkout"
  | "branch"
  | "tag"
  | "cherry-pick"
  | "revert"
  | "interactive-rebase"
  | "reset"
  | "copy-sha"
  | "open-remote"
  // WIP-only
  | "stage-all"
  | "unstage-all"
  | "commit"
  | "stash"
  | "discard-all";

/**
 * What a changed file's or folder's context menu in "Files changed" can ask
 * the host for (#172), each on a path relative to the repository root:
 *
 *  - `copyPath`: its absolute path; `copyRelativePath`: the path as git shows it.
 *  - `openFile`: the working-tree file itself (never a folder).
 *  - `reveal`: in the editor's own file explorer (VS Code's Explorer view).
 *  - `revealInOS`: in Finder / File Explorer / the file manager.
 *  - `history`: the file's history, or the commits that touched a folder.
 *
 * A host lists the ones it can do (the pane's `fileActions`); the menu offers
 * only those. Open Changes and a folder's Expand / Collapse All are the pane's
 * own, and every host has them.
 */
export type FileActionId = "copyPath" | "copyRelativePath" | "openFile" | "reveal" | "revealInOS" | "history";

/** `gs-file-action`'s detail: an item picked from a file's or folder's menu. */
export interface FileActionRequest {
  action: FileActionId;
  /** Relative to the repository root, forward-slashed, as git shows it. */
  path: string;
  /** A folder of the tree, not a file. */
  dir: boolean;
  /** The list it was picked in: "files", "staged", "unstaged" or "selection". */
  group: string;
}

/**
 * Everything the panel needs to render a commit (or the working tree, when
 * `kind === "wip"`). For WIP, sha is the all-zeros UNCOMMITTED_SHA, the date
 * fields are "now", and `files` carries the working-tree changes (each marked
 * `staged` where relevant on the CommitFileChange... see stagedCount).
 */
export interface CommitDetailsPayload {
  kind: "commit" | "wip";
  sha: string;
  shortSha: string;
  parents: string[];
  author: string;
  authorEmail: string;
  /** Authored timestamp, epoch seconds. */
  authorDate: number;
  committer: string;
  committerEmail: string;
  /** Committed timestamp, epoch seconds. */
  committerDate: number;
  subject: string;
  body: string;
  /** Ref chips on this commit (branch tips, remotes, tags). */
  refs: WireRef[];
  /** Files changed by the commit (vs first parent), or the WIP change set. */
  files: CommitFileChange[];
  /** For WIP: how many of `files` are staged (the leading N entries). */
  stagedCount?: number;
  /** True when an upstream/remote exists so "Open on remote" is offered. */
  hasRemote?: boolean;
}
