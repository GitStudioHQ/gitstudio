// A tiny stale-while-revalidate cache over the host bridge. Read-heavy views
// (graph, code tree, branches, status, GitHub lists) re-render constantly as you
// switch tabs; without caching every switch re-hits git/GitHub and feels slow.
//
// Usage pattern in a view:
//   const cached = peek("branches:list", undefined);   // sync — instant paint
//   if (cached) renderRows(cached); else renderSkeleton();
//   renderRows(await gget("branches:list", undefined)); // fresh (cheap if warm)
//
// After any mutation (commit/stage/checkout/sync/push/PR action) call
// `bust()` (everything) or `bust("branches")` (a channel prefix) so the next
// read refetches. `prime()` seeds a value fetched elsewhere.

import type { IpcChannel, IpcRequest, IpcResponse } from "../shared/ipc";
import { host } from "./bridge";

interface Entry {
  value: unknown;
  /** epoch ms when stored. */
  at: number;
  /** in-flight fetch, so concurrent callers share one request. */
  pending?: Promise<unknown>;
}

const store = new Map<string, Entry>();

/** Default freshness window (ms) — within this, `gget` skips the network. */
const DEFAULT_TTL = 8000;

/**
 * The active repo root. Every cache key is namespaced by it, so repo A's
 * (cached or in-flight) data can never resolve into repo B's view.
 *
 * With repositories as TABS (issue #32) a scope change is a tab switch, and it
 * no longer wipes anything: switching back to a tab paints from what that tab
 * already knew, which is most of why a switch is instant. A request keeps the
 * scope it STARTED in (its key is built at the call), so an answer that lands
 * after a switch is stored for its own tab. A closed tab's entries go with
 * `dropCacheScope`.
 */
let scope = "";

/**
 * Bumped per scope by every `bust()` in it. A request that was already in
 * flight when the cache was invalidated must NOT write its (pre-mutation)
 * answer back — doing so re-seeded stale data with a FRESH timestamp, so a
 * just-deleted branch reappeared for the whole TTL and looked like the delete
 * had failed. The epoch is captured when the request starts and re-checked
 * before the write. Per scope, because a commit in one tab says nothing about
 * what another tab is reading.
 */
const epochs = new Map<string, number>();
/** Between a key's repository and the rest. NUL is the one character no path
 *  holds — a space made "/x/my" a prefix of "/x/my repo". */
const SEP = "\u0000";
const epochOf = (s: string): number => epochs.get(s) ?? 0;
const bumpEpoch = (s: string): void => {
  epochs.set(s, epochOf(s) + 1);
};

/** Point the cache at the repo in front. Nothing is dropped — see `scope`. */
export function setCacheScope(repoRoot: string | undefined): void {
  scope = repoRoot ?? "";
}

/** A tab closed: forget everything cached for it, and void its in-flight writes. */
export function dropCacheScope(repoRoot: string): void {
  const prefix = repoRoot + SEP;
  for (const k of [...store.keys()]) {
    if (k.startsWith(prefix)) store.delete(k);
  }
  bumpEpoch(repoRoot);
}

/**
 * The repo the cache is currently pointed at, for the few things that must be
 * keyed by repo but are not cache entries — an unsent comment draft, say.
 * Empty string when no repo is open.
 */
export function cacheScope(): string {
  return scope;
}

function keyFor(channel: string, payload: unknown): string {
  return scope + SEP + channel + "|" + (payload === undefined ? "" : JSON.stringify(payload));
}

/** The cached value if present and (optionally) younger than `maxAgeMs`. */
export function peek<C extends IpcChannel>(
  channel: C,
  payload: IpcRequest<C>,
  maxAgeMs = Infinity,
): IpcResponse<C> | undefined {
  const e = store.get(keyFor(channel, payload));
  if (!e) return undefined;
  if (Date.now() - e.at > maxAgeMs) return undefined;
  return e.value as IpcResponse<C>;
}

/**
 * Cached get. Returns the cached value when it's younger than `ttl`; otherwise
 * invokes the host, stores, and returns it. Concurrent calls for the same key
 * dedupe onto a single in-flight request.
 */
export async function gget<C extends IpcChannel>(
  channel: C,
  payload: IpcRequest<C>,
  ttl = DEFAULT_TTL,
  opts?: {
    /**
     * Is this answer worth remembering? Some channels resolve SUCCESSFULLY with
     * a refusal — search returns `{ limited: { retryInMs } }` when GitHub's
     * per-minute budget is spent. Caching that pins the refusal for the whole
     * TTL, so every retry, timed or manual, is answered from the cache without
     * a request ever being made: the countdown sits still and "Retry now" is
     * dead until the entry expires. Returning false leaves the cache untouched,
     * exactly as a rejection would.
     */
    cacheable?: (value: IpcResponse<C>) => boolean;
    /** Start a new read even if a pre-mutation request is still pending. */
    force?: boolean;
  },
): Promise<IpcResponse<C>> {
  const key = keyFor(channel, payload);
  const e = store.get(key);
  if (e && !opts?.force) {
    if (e.pending) return e.pending as Promise<IpcResponse<C>>;
    if (Date.now() - e.at <= ttl) return e.value as IpcResponse<C>;
  }
  const startedScope = scope;
  const startedEpoch = epochOf(startedScope);
  /** Was this repository's cache invalidated while we were waiting? A switch
   *  to another tab is NOT an invalidation: the answer is still true of the
   *  repository it was asked about, and is stored under that repository. */
  const superseded = (): boolean => epochOf(startedScope) !== startedEpoch;

  let pending!: Promise<unknown>;
  /**
   * Retire OUR in-flight marker when the request settles.
   *
   * Clearing the marker and PUBLISHING the answer are two different decisions,
   * and conflating them was a real bug. `gget` short-circuits on `e.pending`
   * before it ever looks at the TTL, so an entry left holding a settled promise
   * is pinned to that one answer for the rest of the session. That is what
   * happened whenever an unrelated prefix bust — staging a file fires
   * `bust("status")` and `bust("diff")` — landed while a GitHub list was
   * loading: the list froze on whatever it had, and Refresh did nothing.
   * If the request had FAILED, the entry served that rejection forever instead.
   *
   * So: always clear the marker; only publish the value when nothing has
   * invalidated the cache meanwhile.
   *
   * The identity check matters too. If a bust cleared our entry and a newer
   * request took its place — or `prime()` seeded a value from an event that is
   * newer than the read we started earlier — that entry is not ours to touch.
   */
  const settle = (next?: Entry): void => {
    const cur = store.get(key);
    if (!cur || cur.pending !== pending) return;
    if (next) {
      store.set(key, next);
    } else if (cur.value !== undefined) {
      // Keep the last-known-good readable via `peek`, with its ORIGINAL
      // timestamp so the next `gget` still treats it as stale and refetches.
      store.set(key, { value: cur.value, at: cur.at });
    } else {
      store.delete(key);
    }
  };

  pending = host.invoke(channel, payload).then(
    (value) => {
      const keep = !superseded() && (opts?.cacheable?.(value as IpcResponse<C>) ?? true);
      settle(keep ? { value, at: Date.now() } : undefined);
      return value;
    },
    (err) => {
      settle(undefined);
      throw err;
    },
  );
  store.set(key, { value: e?.value, at: e?.at ?? 0, pending });
  return pending as Promise<IpcResponse<C>>;
}

/** Force the next `gget`/`peek(maxAge)` for matching channels to refetch.
 *  No prefix → everything of the CURRENT repo; a prefix → the current repo's
 *  channels that start with it (keys are namespaced by repo scope). Other
 *  tabs' entries are untouched: a commit here changed nothing there. */
export function bust(prefix?: string): void {
  bumpEpoch(scope);
  const scoped = scope + SEP + (prefix ?? "");
  for (const k of [...store.keys()]) {
    if (k.startsWith(scoped)) store.delete(k);
  }
}

/**
 * Drop EVERY tab's entries. For the one change that is true of all of them at
 * once — the signed-in GitHub account — whose answers every tab has cached.
 */
export function bustEverywhere(): void {
  for (const k of store.keys()) bumpEpoch(k.slice(0, k.indexOf(SEP)));
  bumpEpoch(scope);
  store.clear();
}

/** Seed the cache with a value obtained elsewhere (e.g. an event payload). */
export function prime<C extends IpcChannel>(
  channel: C,
  payload: IpcRequest<C>,
  value: IpcResponse<C>,
): void {
  store.set(keyFor(channel, payload), { value, at: Date.now() });
}

/**
 * Stable stringify — key order must not decide whether two payloads "differ".
 *
 * `JSON.stringify` preserves insertion order, and an IPC response rebuilt from a
 * different code path can carry the same facts with its keys in another order.
 * Comparing those raw would report a change on every single revalidation, which
 * is exactly the repaint this module exists to avoid.
 */
function stable(v: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (x: unknown): unknown => {
    if (x === null || typeof x !== "object") return x;
    if (seen.has(x as object)) return "[circular]";
    seen.add(x as object);
    if (Array.isArray(x)) return x.map(walk);
    const o = x as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) out[k] = walk(o[k]);
    return out;
  };
  try {
    return JSON.stringify(walk(v));
  } catch {
    return String(v);
  }
}

/** Do these two IPC answers carry the same facts? Key order is not a fact. */
export function sameData(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

/**
 * Render what we already know, then quietly check whether it is still true.
 *
 * The complaint this answers: "clicking around causes slow screen loading and
 * reloading". Every view fetched its data on every route and painted a skeleton
 * while it waited — so returning to a screen you had just left cost a round trip
 * and a flash of nothing, even when the answer could not possibly have changed.
 *
 * Three properties, and the third is the one that matters:
 *
 *  1. A cached value is handed back SYNCHRONOUSLY, before this function
 *     returns. The caller renders it in the same frame; there is no skeleton
 *     and no await for data we already hold.
 *  2. The request is still made, so the screen cannot go stale.
 *  3. If the fresh answer is IDENTICAL to what was rendered, `onData` is not
 *     called again. Nothing repaints, nothing scrolls, nothing flickers, and
 *     whatever the user had selected or typed survives. A view only rebuilds
 *     when the data behind it actually changed — which is what "refresh" should
 *     have meant all along.
 *
 * `alive()` lets a caller drop a response that arrived after its view was
 * replaced; without it a slow answer repaints a screen the user has left.
 */
export function swr<C extends IpcChannel>(
  channel: C,
  payload: IpcRequest<C>,
  opts: {
    onData: (value: IpcResponse<C>, from: "cache" | "network") => void;
    onError?: (err: unknown) => void;
    /** Skip the revalidation entirely while the cached value is younger. */
    ttl?: number;
    /** False once the caller's view is gone — a late answer is then dropped. */
    alive?: () => boolean;
  },
): void {
  const cached = peek(channel, payload);
  let rendered: string | undefined;
  if (cached !== undefined) {
    rendered = stable(cached);
    opts.onData(cached, "cache");
  }
  // A fresh-enough cached value needs no round trip at all.
  if (cached !== undefined && opts.ttl !== undefined) {
    const e = store.get(keyFor(channel, payload));
    if (e && Date.now() - e.at <= opts.ttl) return;
  }
  void gget(channel, payload, 0)
    .then((fresh) => {
      if (opts.alive && !opts.alive()) return;
      if (rendered !== undefined && stable(fresh) === rendered) return; // nothing changed
      opts.onData(fresh, "network");
    })
    .catch((err) => {
      if (opts.alive && !opts.alive()) return;
      // A failed revalidation must not blank a screen that is already showing
      // the last good answer — that turns a transient network blip into a
      // regression the user can see.
      if (cached !== undefined) return;
      opts.onError?.(err);
    });
}
