// Clone / browse-repos backend.
//
// CONTRACT (keep these signatures — main.ts depends on them):
//  • pickCloneDir(): native folder picker for the clone *parent* directory.
//  • startClone(req, onProgress): runs `git clone --progress`, parses the
//    progress lines to CloneProgress (forwarded via onProgress → clone:progress
//    event), and resolves with the absolute repo path on success.
//  • listGhRepos(client, search?): the signed-in user's clonable repos via the
//    GitHub REST API (GET /user/repos, owner+collaborator+org, sorted by recency),
//    optionally filtered by `search`.

import { dialog } from "electron";
import * as l10n from "@vscode/l10n";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { validateTargetName } from "../shared/cloneName";

export { validateTargetName };
import { join } from "node:path";
import { PAGE_CAPS } from "./githubPaging";
import type { CloneProgress, CloneRequest, CloneResult, GhRepoBrief } from "../shared/ipc";
import type { GitHubClient } from "./githubClient";
import { ALLOWED_PROTOCOLS, validateCloneUrl } from "./cloneUrl";
import { userStateOutcome } from "@gitstudio/host-bridge/gitOutcomes";

/** In-flight `git clone` children, so they can be killed on app/window teardown
 *  rather than orphaned (a long clone would otherwise keep running after quit). */
const activeClones = new Set<ReturnType<typeof spawn>>();

/** Terminate any running clone — called when the window closes / app quits. */
export function killActiveClones(): void {
  for (const child of activeClones) {
    killTree(child);
  }
  activeClones.clear();
}

/**
 * Stop a clone and everything it started. On Windows, killing git.exe leaves
 * the ssh (or credential helper) it spawned running, holding the clone's pipes
 * open — so the clone never reported that it ended, and the ssh outlived the
 * window. taskkill /T takes the whole tree; elsewhere the children go when git
 * does.
 *
 * taskkill lists the tree once, so an ssh git starts at that very moment is
 * missed and still holds the pipes. Once git itself is gone nothing more is
 * read from them: letting go is what ends the clone, whoever else is left.
 */
function killTree(child: ReturnType<typeof spawn>): void {
  child.once("exit", () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  });
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
        .on("error", () => child.kill())
        .on("exit", (code) => {
          if (code !== 0) child.kill();
        });
      return;
    } catch {
      /* fall through to a plain kill */
    }
  }
  child.kill("SIGTERM");
}

/** Native "choose a folder" dialog; returns the absolute path or undefined.
 *  `defaultPath` (the configured clone folder) is where it opens. */
export async function pickCloneDir(defaultPath?: string): Promise<string | undefined> {
  const r = await dialog.showOpenDialog({
    properties: ["openDirectory", "createDirectory"],
    title: l10n.t("Choose a folder to clone into"),
    ...(defaultPath ? { defaultPath } : {}),
  });
  return r.canceled || !r.filePaths[0] ? undefined : r.filePaths[0];
}

/** Derive the target folder name from an explicit override or the URL's last segment. */
export function targetName(req: CloneRequest): string {
  const explicit = req.name?.trim();
  if (explicit) return explicit;
  // Strip a trailing slash, then a trailing ".git", and take the last path segment.
  const trimmed = req.url.trim().replace(/\/+$/, "");
  const seg = trimmed.split(/[\\/]/).pop() ?? "";
  return seg.replace(/\.git$/i, "");
}


/** A progress line looks like "Receiving objects:  42% (…)" — sometimes "remote: " prefixed. */
const PERCENT_RE = /^(?:remote: )?([A-Za-z ]+):\s+(\d+)%/;

/** Clone `req.url` into `req.parentDir/<name>`, streaming progress. */
export async function startClone(
  req: CloneRequest,
  onProgress: (p: CloneProgress) => void,
): Promise<CloneResult> {
  // Everything down to the spawn is a check on what the user typed into the
  // clone sheet: a blank field, a URL that isn't one, a destination that is
  // already occupied. The sheet shows each of these inline and the user fixes
  // it — none is a defect, so `expected` keeps them out of the crash reporter
  // (see main/expectedError.ts). From the spawn onwards the failures are real
  // ones (mkdir refused, git could not start, the clone died) and still report.
  const url = req.url?.trim();
  if (!url) {
    return { ok: false, expected: true, message: l10n.t("No repository URL was provided.") };
  }
  const urlError = validateCloneUrl(url);
  if (urlError) {
    return { ok: false, expected: true, message: urlError };
  }
  if (!req.parentDir) {
    return { ok: false, expected: true, message: l10n.t("No destination folder was chosen.") };
  }
  const name = targetName(req);
  if (!name) {
    return {
      ok: false,
      code: "bad-name",
      expected: true,
      message: l10n.t("Couldn't derive a folder name from the URL."),
    };
  }
  const nameProblem = validateTargetName(name);
  if (nameProblem) {
    return { ok: false, code: "bad-name", expected: true, message: nameProblem };
  }
  // A target dir starting with "-" would be read by git as an option, not a path.
  if (name.startsWith("-")) {
    return {
      ok: false,
      code: "bad-name",
      expected: true,
      message: l10n.t("Couldn't derive a safe folder name from the URL."),
    };
  }
  // The destination folder may simply not be there — the clone folder can be
  // deleted from the Repositories screen, and a folder somebody moved is the
  // same case. `spawn` with a missing cwd fails with a bare ENOENT that says
  // nothing about what to do, so create it: the user asked to put a clone
  // here, and "here" not existing yet is not an error.
  try {
    await mkdir(req.parentDir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      message: l10n.t("Couldn't create {0}: {1}", req.parentDir, messageOf(err)),
    };
  }
  // Pre-check the destination so a collision is a clean, coded failure instead
  // of git's stderr (which the UI used to have to string-match).
  if (existsSync(join(req.parentDir, name))) {
    return {
      ok: false,
      code: "dest-exists",
      expected: true,
      message: l10n.t("{0} already exists — pick another folder name or destination.", join(req.parentDir, name)),
    };
  }

  return new Promise<CloneResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        "git",
        ["-c", "protocol.ext.allow=never", "-c", "protocol.fd.allow=never", "clone", "--progress", "--", url, name],
        {
          cwd: req.parentDir,
          // Never block the clone waiting on an interactive credential prompt
          // (it would hang the UI), and constrain the transports git may use.
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GIT_ALLOW_PROTOCOL: ALLOWED_PROTOCOLS,
          },
        },
      );
    } catch (err) {
      resolve({ ok: false, message: messageOf(err) });
      return;
    }

    activeClones.add(child);
    let lastStderr = "";
    // git states WHY on its first `fatal:`/`error:` line and follows it with
    // advice ("Please make sure you have the correct access rights\nand the
    // repository exists."). Reporting only the last line showed the clone
    // sheet "and the repository exists." with the reason cut off.
    let reason = "";
    // …and the lines before it that are not progress. ssh says why it gave up
    // ("git@host: Permission denied (publickey).", "Host key verification
    // failed.") WITHOUT a prefix, and git's own line after it is only the
    // generic "fatal: Could not read from remote repository." — which is all
    // the sheet said (report #86).
    const said: string[] = [];
    let settled = false;
    const finish = (r: CloneResult) => {
      if (settled) return;
      settled = true;
      activeClones.delete(child);
      resolve(r);
    };

    // git writes its progress to stderr; the carriage-return updates arrive as a
    // single growing line, so split on both \n and \r and keep the dangling tail.
    let buf = "";
    const emitLine = (line: string) => {
      const text = line.trim();
      if (!text) return;
      lastStderr = text;
      if (!PERCENT_RE.test(text) && !/^Cloning into\b/.test(text)) said.push(text);
      if (!reason && /^(fatal|error):/i.test(text)) {
        // The prefix off, as condenseGitOutput does for every other git error:
        // the toast already says it is one.
        reason = text.replace(/^(fatal|error):\s*/i, "");
      }
      const m = PERCENT_RE.exec(text);
      if (m) {
        onProgress({ phase: m[1].trim(), percent: Number(m[2]), raw: text });
      } else if (!/\(\d+\/\d+\)/.test(text)) {
        // Forward informative, non-counter lines sparingly (e.g. "Cloning into …").
        onProgress({ phase: text, raw: text });
      }
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const parts = buf.split(/\r\n|\r|\n/);
      buf = parts.pop() ?? "";
      for (const p of parts) emitLine(p);
    });

    child.on("error", (err) => {
      finish({ ok: false, message: messageOf(err) });
    });

    child.on("close", (code) => {
      if (buf.trim()) emitLine(buf);
      if (code === 0) {
        finish({ ok: true, root: join(req.parentDir, name) });
      } else {
        const message = cloneFailureMessage(reason, said) || lastStderr || l10n.t("git clone exited {0}", String(code));
        // What a clone is handed is what the user typed (or GitHub's own
        // clone URL), so git's answer about it — a credential refused, a host
        // not found, a path that is no repository ("does not appear to be a
        // git repository", #89; "repository '…' does not exist", #98) — is
        // their situation, and the sheet already shows it. `expected` keeps it
        // out of the crash reporter; the clone sheet's toast is the same.
        // Judged on everything git said, not just the line shown.
        const situation = userStateOutcome(said.join("\n") || message, "clone");
        finish({ ok: false, message, ...(situation ? { expected: true } : {}) });
      }
    });
  });
}

/**
 * What the clone sheet says when git refused: git's first `fatal:`/`error:`
 * line — and, when that line is only git's generic closing words after a
 * transport gave up ("Could not read from remote repository."), the line ssh
 * printed just before it, which is the actual reason. OpenSSH's "** WARNING"
 * banner (a key exchange that is not post-quantum) is never that reason.
 */
export function cloneFailureMessage(reason: string, said: readonly string[]): string {
  if (!/^Could not read from remote repository\.?$/i.test(reason)) return reason;
  const at = said.findIndex((l) => /^(fatal|error):/i.test(l));
  const before = said.slice(0, at < 0 ? said.length : at).filter((l) => !/^\*\*/.test(l) && !/^warning:/i.test(l));
  const why = before.at(-1);
  return why ? `${why} ${reason}` : reason;
}

function messageOf(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  return m.includes("ENOENT") ? l10n.t("git was not found on your PATH.") : m;
}

interface RawGhRepo {
  full_name?: string;
  name?: string;
  owner?: { login?: string; type?: string };
  description?: string | null;
  private?: boolean;
  fork?: boolean;
  clone_url?: string;
  ssh_url?: string;
  default_branch?: string;
  stargazers_count?: number;
  language?: string | null;
  pushed_at?: string;
  updated_at?: string;
}

/** List the signed-in user's clonable GitHub repositories. */
export async function listGhRepos(client: GitHubClient, search?: string): Promise<GhRepoBrief[]> {
  // PAGED. `per_page=100` on its own silently truncates: anyone in a couple of
  // organisations passes a hundred accessible repositories without noticing,
  // and a list that stops at exactly 100 looks complete. PAGE_CAPS.account is
  // the same ceiling org repos and gists already use.
  const repos = await client.requestPaged<RawGhRepo>(
    "/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member",
    PAGE_CAPS.account,
  );
  // Who is asking, so "yours" can be told from "shared with you".
  const me = await client
    .request<{ login?: string }>("GET", "/user")
    .then((u) => u.login)
    .catch(() => undefined);
  let out: GhRepoBrief[] = (repos ?? []).map((r) => ({
    fullName: r.full_name ?? "",
    name: r.name ?? "",
    owner: r.owner?.login ?? "",
    ownerType: r.owner?.type === "Organization" ? "Organization" : "User",
    mine: !!me && r.owner?.login === me,
    description: r.description ?? null,
    private: !!r.private,
    fork: !!r.fork,
    cloneUrl: r.clone_url ?? "",
    sshUrl: r.ssh_url ?? "",
    defaultBranch: r.default_branch ?? "main",
    stars: r.stargazers_count ?? 0,
    language: r.language ?? null,
    updatedAt: r.pushed_at ?? r.updated_at ?? "",
  }));

  const q = search?.trim().toLowerCase();
  if (q) {
    out = out.filter(
      (r) =>
        r.fullName.toLowerCase().includes(q) ||
        (r.description ?? "").toLowerCase().includes(q),
    );
  }

  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return out;
}
