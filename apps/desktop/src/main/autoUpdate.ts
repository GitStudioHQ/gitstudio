// Update handling: poll → ask → pull → apply, with the user in charge.
//
// The manager polls for a newer app-v* release (on startup and every few
// hours), tells the RENDERER when one exists (update:available), and then
// waits: nothing downloads until the user confirms in-app. After the
// confirmed download it reports update:ready, and `update:install` applies it.
//
// Two apply mechanisms, because the platforms genuinely differ:
//
//   Windows / Linux(AppImage) — electron-updater downloads the delta and
//     quitAndInstall() restarts straight into the new version. If the user
//     declines the restart, it still installs on quit (autoInstallOnAppQuit).
//
//   macOS — Squirrel.Mac cannot apply an update to an unsigned build, and the
//     release ships no mac feed (see release-desktop.yml). Instead the manager
//     downloads the right DMG from the GitHub release into ~/Downloads (with
//     progress) and `update:install` opens it — one drag to Applications.
//
// Everything here is best-effort: no network, no releases, or no
// electron-updater must never affect startup.

import { app, shell } from "electron";
import * as l10n from "@vscode/l10n";
import { createWriteStream } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { IpcEvents, OkResult, UpdateCheckResult } from "../shared/ipc";
import { netFetch } from "./netFetch";
import { networkReason } from "@gitstudio/ai/networkReason";

export interface AutoUpdateOptions {
  isDev: boolean;
  /** Push an event to the renderer (main.ts's `send`). */
  send: <E extends keyof IpcEvents>(event: E, data: IpcEvents[E]) => void;
  /**
   * Tell the user outside the window — a system notification — when a
   * background check finds a version. main.ts decides whether it is needed
   * (no window in front) and what a click does.
   */
  notify?: (version: string) => void;
  /** Test seams: the running version and the platform's path (default: Electron's). */
  current?: string;
  mac?: boolean;
  /** Test seam: this Mac's macOS version (default: process.getSystemVersion()). */
  macosVersion?: string;
}

export interface UpdateManager {
  /** Poll now. `userInitiated` responses always carry the full status. */
  check(userInitiated?: boolean): Promise<UpdateCheckResult>;
  /** Start the user-confirmed download. */
  download(): Promise<OkResult>;
  /** Apply a ready update: restart into it, or open the downloaded installer. */
  install(): Promise<OkResult>;
  /**
   * A window has loaded: tell it what is waiting. On macOS the app outlives
   * its window, and a window opened from the Dock after the check had
   * announced — to the old window, or to none — was never told.
   */
  windowReady(): void;
}

/** This Mac's macOS version ("14.6.1"), or "" outside Electron or when unknown. */
function macosVersion(): string {
  try {
    return typeof process.getSystemVersion === "function" ? process.getSystemVersion() : "";
  } catch {
    return "";
  }
}

/** Where a mac user goes if the in-app download can't find an asset. */
const RELEASES_PAGE = "https://github.com/GitStudioHQ/gitstudio/releases/latest";
const RELEASES_API = "https://api.github.com/repos/GitStudioHQ/gitstudio/releases";
/** Re-poll cadence while the app stays open. */
const POLL_MS = 4 * 60 * 60 * 1000;
/** Delay the startup check so it never competes with first paint / repo load. */
const FIRST_CHECK_DELAY_MS = 20_000;
/** After a failed background check (offline at launch, rate limited): try again this soon, not in 4 hours. */
const RETRY_MS = 15 * 60 * 1000;
/** A freshly loaded window hears about a waiting update once it has settled. */
const WINDOW_READY_DELAY_MS = 3_000;

/** Compare dotted numeric versions. > 0 when `a` is newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) {
      return d;
    }
  }
  return 0;
}

interface RawAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
}
interface RawRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  /** The release notes (Markdown), where `minimum-macos` is declared. */
  body?: string | null;
  assets?: RawAsset[];
}

/** The newest non-draft desktop release tag in a GitHub releases payload. */
export function latestDesktopVersion(releases: RawRelease[]): string | undefined {
  return latestDesktopRelease(releases)?.version;
}

/** Every published desktop (`app-v*`) release in a payload, with its version. */
function desktopReleases(releases: RawRelease[]): Array<{ version: string; release: RawRelease }> {
  if (!Array.isArray(releases)) {
    return [];
  }
  // The repo also tags the VS Code extension (`ext-v*`) — only `app-v*` is us.
  return releases
    .filter((r) => !r.draft && !r.prerelease && typeof r.tag_name === "string")
    .filter((r) => (r.tag_name as string).startsWith("app-v"))
    .map((r) => ({ version: (r.tag_name as string).replace(/^app-v/, ""), release: r }));
}

/** As {@link latestDesktopVersion}, but keeps the release (for its assets). */
export function latestDesktopRelease(
  releases: RawRelease[],
): { version: string; release: RawRelease } | undefined {
  const desktop = desktopReleases(releases);
  if (desktop.length === 0) {
    return undefined;
  }
  return desktop.reduce((best, r) => (compareVersions(r.version, best.version) > 0 ? r : best));
}

/**
 * The macOS a release says it needs: `<!-- minimum-macos: 13 -->` in its notes,
 * invisible on the release page (RELEASING.md). Undefined when it says nothing.
 */
export function declaredMinimumMacos(body: string | null | undefined): string | undefined {
  return /<!--\s*minimum-macos:\s*(\d+(?:\.\d+)*)\s*-->/i.exec(body ?? "")?.[1];
}

/**
 * The newest desktop release THIS Mac can run, and the newest one of all when
 * that is a different one (with the macOS it needs), so a check can say why it
 * is not offered.
 *
 * Electron drops old macOS versions from time to time — 2.3.0's Electron 41
 * needs macOS 12 — and an updater that offers such a release to an older Mac
 * downloads an app that will not open. A release declares what it needs in its
 * notes, and a minimum only ever rises: a release that says nothing needs at
 * least what the newest release before it declared. (Written for the NEXT
 * rise: 2.2.1 and older, the builds on macOS 11, predate this, and nothing
 * here reaches them.)
 */
export function latestDesktopReleaseFor(
  releases: RawRelease[],
  macos: string,
): {
  runnable?: { version: string; release: RawRelease };
  newest?: { version: string; release: RawRelease; needs?: string };
} {
  const ascending = desktopReleases(releases).sort((a, b) => compareVersions(a.version, b.version));
  let needs: string | undefined;
  let runnable: { version: string; release: RawRelease } | undefined;
  let newest: { version: string; release: RawRelease; needs?: string } | undefined;
  for (const r of ascending) {
    const declared = declaredMinimumMacos(r.release.body);
    if (declared && (!needs || compareVersions(declared, needs) > 0)) needs = declared;
    newest = { ...r, ...(needs ? { needs } : {}) };
    if (!needs || compareVersions(macos, needs) >= 0) runnable = r;
  }
  return { runnable, newest };
}

/** Pick the mac installer asset for this machine from a release's asset list.
 *  electron-builder names them `GitStudio-<version>-<arch>.dmg` (zip sibling). */
export function pickMacAsset(
  assets: RawAsset[],
  arch: string,
): { name: string; url: string; size: number } | undefined {
  const wantArch = arch === "arm64" ? "arm64" : "x64";
  const candidates = (assets ?? []).filter(
    (a): a is Required<Pick<RawAsset, "name" | "browser_download_url">> & RawAsset =>
      typeof a.name === "string" && typeof a.browser_download_url === "string",
  );
  const byExt = (ext: string): (typeof candidates)[number] | undefined =>
    candidates.find((a) => a.name.endsWith(ext) && a.name.includes(`-${wantArch}`));
  const hit = byExt(".dmg") ?? byExt(".zip");
  return hit ? { name: hit.name, url: hit.browser_download_url, size: hit.size ?? 0 } : undefined;
}

export function initAutoUpdate(opts: AutoUpdateOptions): UpdateManager {
  const current = opts.current ?? app.getVersion();
  const send = opts.send;

  // ── shared state machine ──
  let state: "idle" | "available" | "downloading" | "ready" = "idle";
  let availableVersion: string | undefined;
  /** Versions already announced this session — background polls stay quiet. */
  const announced = new Set<string>();
  /** mac: the asset chosen at check time; the downloaded installer's path. */
  let macAsset: { name: string; url: string; size: number } | undefined;
  let readyPath: string | undefined;

  const disabled: UpdateCheckResult = {
    status: "disabled",
    current,
    message: l10n.t("Updates are disabled in development builds."),
  };
  if (opts.isDev) {
    return {
      // A dev build having no updater, a user pressing Download with nothing
      // waiting, a build packaged without electron-updater — every refusal in
      // this file is a state of the install, not a defect of it. `expected`
      // keeps them out of the crash reporter (see main/expectedError.ts); the
      // failures that remain reportable are the ones that actually broke: a
      // download that died mid-stream, an installer the OS would not open.
      check: async () => disabled,
      download: async () => ({ ok: false, expected: true, message: disabled.message }),
      install: async () => ({ ok: false, expected: true, message: disabled.message }),
      windowReady: () => {},
    };
  }

  const announce = (version: string, userInitiated: boolean): void => {
    if (!userInitiated && announced.has(version)) {
      return;
    }
    announced.add(version);
    send("update:available", { version, current });
    if (!userInitiated) opts.notify?.(version);
  };

  const sendProgress = (() => {
    let lastPct = -1;
    return (percent: number): void => {
      const p = Math.max(0, Math.min(100, Math.floor(percent)));
      if (p !== lastPct) {
        lastPct = p;
        send("update:progress", { percent: p });
      }
    };
  })();

  // ── macOS: GitHub poll + installer download ──
  const macCheck = async (userInitiated: boolean): Promise<UpdateCheckResult> => {
    if (state === "downloading") return { status: "downloading", current, version: availableVersion };
    if (state === "ready") return { status: "ready", current, version: availableVersion };
    try {
      const res = await netFetch(RELEASES_API, {
        headers: { Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return { status: "error", current, message: l10n.t("GitHub responded {0}.", res.status) };
      }
      const releases = (await res.json()) as RawRelease[];
      // Only what this Mac can run (a release's `minimum-macos`). A macOS
      // version that cannot be read filters nothing: never offering an update
      // again would be the worse mistake.
      const macos = opts.macosVersion ?? macosVersion();
      const pick = macos ? latestDesktopReleaseFor(releases, macos) : { runnable: latestDesktopRelease(releases) };
      const latest = pick.runnable;
      if (!latest || compareVersions(latest.version, current) <= 0) {
        const newer = "newest" in pick ? pick.newest : undefined;
        if (newer?.needs && compareVersions(newer.version, current) > 0) {
          return {
            status: "uptodate",
            current,
            message: l10n.t(
              "GitStudio {0} needs macOS {1} or later, and this Mac runs macOS {2}. You have the newest version for it ({3}).",
              newer.version,
              newer.needs,
              macos,
              current,
            ),
          };
        }
        return { status: "uptodate", current };
      }
      state = "available";
      availableVersion = latest.version;
      macAsset = pickMacAsset(latest.release.assets ?? [], process.arch);
      announce(latest.version, userInitiated);
      return { status: "available", current, version: latest.version };
    } catch (e) {
      return {
        status: "error",
        current,
        message: e instanceof Error ? e.message : l10n.t("The update check failed."),
      };
    }
  };

  const macDownload = async (): Promise<OkResult> => {
    if (state === "ready" && readyPath && availableVersion) {
      send("update:ready", { version: availableVersion, kind: "installer", path: readyPath });
      return { ok: true };
    }
    if (state !== "available" || !availableVersion) {
      return { ok: false, expected: true, message: l10n.t("No update is waiting to download.") };
    }
    if (!macAsset) {
      // The release exists but has no matching mac asset (e.g. a partial
      // upload) — send the user to the release page rather than dead-ending.
      const opened = await shell.openExternal(RELEASES_PAGE).then(() => true, () => false);
      return {
        ok: false,
        message: opened
          ? l10n.t("Couldn't find a macOS download — opened the releases page.")
          : l10n.t("Couldn't find a macOS download. It's on the releases page: {0}", RELEASES_PAGE),
      };
    }
    state = "downloading";
    const dest = join(app.getPath("downloads"), macAsset.name);
    const tmp = `${dest}.part`;
    try {
      const res = await netFetch(macAsset.url, {
        redirect: "follow",
        signal: AbortSignal.timeout(15 * 60_000),
      });
      if (!res.ok || !res.body) {
        throw new Error(l10n.t("Download failed ({0}).", res.status));
      }
      const total = Number(res.headers.get("content-length")) || macAsset.size || 0;
      const file = createWriteStream(tmp);
      const reader = res.body.getReader();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.byteLength;
        if (total > 0) sendProgress((got / total) * 100);
        if (!file.write(Buffer.from(value))) {
          await new Promise<void>((r) => file.once("drain", () => r()));
        }
      }
      await new Promise<void>((resolve, reject) =>
        file.end((err?: Error | null) => (err ? reject(err) : resolve())),
      );
      await rename(tmp, dest);
      sendProgress(100);
      state = "ready";
      readyPath = dest;
      send("update:ready", { version: availableVersion, kind: "installer", path: dest });
      return { ok: true };
    } catch (e) {
      state = "available";
      void unlink(tmp).catch(() => {});
      return downloadFailure(e);
    }
  };

  const macInstall = async (): Promise<OkResult> => {
    if (state !== "ready" || !readyPath) {
      return { ok: false, expected: true, message: l10n.t("No downloaded update to open.") };
    }
    const err = await shell.openPath(readyPath);
    if (err) {
      shell.showItemInFolder(readyPath);
      return { ok: false, message: err };
    }
    return { ok: true };
  };

  // ── Windows / Linux: electron-updater, gated on confirmation ──
  type Updater = typeof import("electron-updater").autoUpdater;
  let updater: Updater | undefined;
  let updaterWired = false;
  const getUpdater = async (): Promise<Updater | undefined> => {
    if (updater) return updater;
    try {
      // Imported lazily so a missing electron-updater (e.g. a `--dir` smoke
      // build that skips optional deps) never crashes startup.
      updater = (await import("electron-updater")).autoUpdater;
    } catch {
      return undefined;
    }
    if (!updaterWired) {
      updaterWired = true;
      // The whole point: nothing downloads until the user says yes.
      updater.autoDownload = false;
      updater.autoInstallOnAppQuit = true;
      updater.on("error", () => {
        // A repo with no published installers yields a 404 here — expected
        // until the first app-v* release; surfaced via check() results instead.
      });
      updater.on("download-progress", (p: { percent: number }) => sendProgress(p.percent));
      updater.on("update-downloaded", (info: { version?: string }) => {
        state = "ready";
        const v = info?.version ?? availableVersion ?? "";
        send("update:ready", { version: v, kind: "restart" });
      });
    }
    return updater;
  };

  const elCheck = async (userInitiated: boolean): Promise<UpdateCheckResult> => {
    if (state === "downloading") return { status: "downloading", current, version: availableVersion };
    if (state === "ready") return { status: "ready", current, version: availableVersion };
    const u = await getUpdater();
    if (!u) {
      return { status: "disabled", current, message: l10n.t("Updates aren't available in this build.") };
    }
    try {
      const r = await u.checkForUpdates();
      const version = r?.updateInfo?.version;
      if (version && compareVersions(version, current) > 0) {
        state = "available";
        availableVersion = version;
        announce(version, userInitiated);
        return { status: "available", current, version };
      }
      return { status: "uptodate", current };
    } catch (e) {
      return {
        status: "error",
        current,
        message: e instanceof Error ? e.message : l10n.t("The update check failed."),
      };
    }
  };

  const elDownload = async (): Promise<OkResult> => {
    if (state === "ready" && availableVersion) {
      send("update:ready", { version: availableVersion, kind: "restart" });
      return { ok: true };
    }
    if (state !== "available") {
      return { ok: false, expected: true, message: l10n.t("No update is waiting to download.") };
    }
    const u = await getUpdater();
    if (!u) {
      return { ok: false, expected: true, message: l10n.t("Updates aren't available in this build.") };
    }
    state = "downloading";
    try {
      await u.downloadUpdate();
      // update-downloaded flips state to ready + notifies.
      return { ok: true };
    } catch (e) {
      state = "available";
      return downloadFailure(e);
    }
  };

  const elInstall = async (): Promise<OkResult> => {
    if (state !== "ready") {
      return { ok: false, expected: true, message: l10n.t("No downloaded update to install.") };
    }
    const u = await getUpdater();
    if (!u) {
      return { ok: false, expected: true, message: l10n.t("Updates aren't available in this build.") };
    }
    // Restart straight into the new version.
    setImmediate(() => u.quitAndInstall());
    return { ok: true };
  };

  const isMac = opts.mac ?? process.platform === "darwin";
  const manager: UpdateManager = {
    check: (userInitiated = false) => (isMac ? macCheck(userInitiated) : elCheck(userInitiated)),
    download: () => (isMac ? macDownload() : elDownload()),
    install: () => (isMac ? macInstall() : elInstall()),
    windowReady: () => {
      const t = setTimeout(() => {
        if (!availableVersion) return;
        if (state === "available") send("update:available", { version: availableVersion, current });
        else if (state === "ready") {
          send(
            "update:ready",
            isMac && readyPath
              ? { version: availableVersion, kind: "installer", path: readyPath }
              : { version: availableVersion, kind: "restart" },
          );
        }
      }, WINDOW_READY_DELAY_MS);
      t.unref?.();
    },
  };

  // Poll: shortly after startup (never competing with first paint), then on an
  // interval for as long as the app stays open. Background polls announce a
  // version once; the rest is the user's call. A check that failed (no
  // network at launch, a rate limit) is tried again in minutes: waiting the
  // full interval left a launch-time failure silent for four hours.
  let retry: ReturnType<typeof setTimeout> | undefined;
  const background = async (): Promise<void> => {
    if (retry) clearTimeout(retry);
    retry = undefined;
    const r = await manager.check(false);
    if (r.status === "error") {
      retry = setTimeout(() => void background(), RETRY_MS);
      retry.unref?.();
    }
  };
  setTimeout(() => void background(), FIRST_CHECK_DELAY_MS);
  const timer = setInterval(() => {
    if (state === "idle" || state === "available") void background();
  }, POLL_MS);
  timer.unref?.();

  return manager;
}

/**
 * A download that failed. When the network did not carry it — offline, a
 * timeout, a dropped or refused connection ("The operation was aborted due to
 * timeout", "fetch failed": reports #61, #62) — that is the user's network, and
 * the answer is `expected`: shown, retried by the user, never crash-reported.
 * Anything else (a file we could not write, a release with no asset) reports.
 */
export function downloadFailure(e: unknown): OkResult {
  const message = e instanceof Error ? e.message : l10n.t("The download failed.");
  const reason = networkReason(e);
  const network =
    (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError" || e.message === "fetch failed")) ||
    (reason !== undefined && /^(?:ENOTFOUND|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPIPE|UND_ERR_[A-Z_]+|ERR_(?:NETWORK|INTERNET|NAME|CONNECTION|TIMED|PROXY|SSL|CERT|ADDRESS)[A-Z0-9_]*|TimeoutError)$/.test(reason));
  return network
    ? { ok: false, expected: true, message: l10n.t("The download didn't finish — check your connection and try again. ({0})", reason ?? message) }
    : { ok: false, message };
}

