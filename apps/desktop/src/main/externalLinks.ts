// Links the app hands to the operating system. Kept out of main.ts (which
// needs Electron to load) so the allowlist and the failure path are tested.
//
// Only http(s) and mailto ever leave the app: the renderer routes every
// `window.open` through here, and many of those URLs come straight from the
// GitHub API (PR/check `details_url`, release asset `download_url`, …), so
// they are attacker-influenced. `shell.openExternal` would otherwise launch
// `file://`, `smb://` and registered custom-protocol handlers.
//
// The OS can still refuse an allowed link: a mailto: on a Windows machine with
// no mail app rejects with "Failed to open: Application not found
// (0x800401F5)". That is the user's setup, not our defect, so it is never left
// as an unhandled rejection (which the crash reporter files); the user is told
// instead, with the address or link to copy.

export type CannotOpen = { url: string; kind: "mail" | "web"; target: string };

export function allowedExternal(rawUrl: string): URL | undefined {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:" ? u : undefined;
  } catch {
    return undefined;
  }
}

/** What to show when the OS couldn't open `u`: the address for a mailto:, the link otherwise. */
export function cannotOpen(u: URL, rawUrl: string): CannotOpen {
  if (u.protocol === "mailto:") {
    let address = u.pathname;
    try {
      address = decodeURIComponent(u.pathname);
    } catch {
      // keep it as written
    }
    // "mailto:?to=…" has no address in its path: show and copy the link itself.
    return { url: rawUrl, kind: "mail", target: address.trim() || rawUrl };
  }
  return { url: rawUrl, kind: "web", target: rawUrl };
}

/**
 * Open `rawUrl` with the OS when it is allowed; when the OS refuses it, call
 * `refused` instead of rejecting. Resolves either way.
 */
export async function openExternalSafely(
  rawUrl: string,
  open: (url: string) => Promise<void>,
  refused: (what: CannotOpen) => void,
): Promise<void> {
  const u = allowedExternal(rawUrl);
  if (!u) return;
  try {
    await open(rawUrl);
  } catch {
    refused(cannotOpen(u, rawUrl));
  }
}
