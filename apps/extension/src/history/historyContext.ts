import * as vscode from "vscode";
import { notice } from "../ui/notify";
import type { RepoManager, RepoEntry } from "../git/repoManager";
import * as l10n from "@vscode/l10n";
import { isSamePathOrInside, relativeInside } from "../util/repoScope";

/** A resolved (repo, file-relative-path) for the active editor's document. */
export interface ActiveFile {
  entry: RepoEntry;
  /** Repo-relative path, forward-slashed. */
  rel: string;
  uri: vscode.Uri;
}

/**
 * Resolves the active editor's file to the repo that contains it and the path
 * relative to that repo's root. Returns undefined (with a gentle toast) when
 * there is no file-scheme editor inside a known repo.
 */
export function resolveActiveFile(repos: RepoManager): ActiveFile | undefined {
  const editor = vscode.window.activeTextEditor;
  const uri = editor?.document.uri;
  if (!uri || uri.scheme !== "file") {
    void vscode.window.showInformationMessage(notice(l10n.t("Open a file in a Git repository first")));
    return undefined;
  }
  return resolveFile(repos, uri);
}

/**
 * Resolves a file (a `file:` URI — the one a command was invoked on, or the
 * active editor's) to the repo that contains it and the path relative to that
 * repo's root. The innermost repository wins. Undefined, with a gentle toast,
 * when no open repository holds it.
 */
export function resolveFile(repos: RepoManager, uri: vscode.Uri): ActiveFile | undefined {
  let best: RepoEntry | undefined;
  for (const entry of repos.getAll()) {
    // Separator- and case-tolerant: on Windows both paths use "\\", and a
    // "/"-only boundary here once told every Windows file it was outside
    // every repository.
    if (isSamePathOrInside(uri.fsPath, entry.root)) {
      if (best === undefined || entry.root.length > best.root.length) {
        best = entry;
      }
    }
  }
  if (!best) {
    void vscode.window.showInformationMessage(notice(l10n.t("This file is not inside an open Git repository")));
    return undefined;
  }

  const rel = relativeInside(uri.fsPath, best.root) ?? "";
  return { entry: best, rel, uri };
}
