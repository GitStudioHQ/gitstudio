/**
 * One place that decides which GitHub failures are OUR defects.
 *
 * Every IPC handler is wrapped in a catch that files an anonymous crash report,
 * which is right for a handler that throws by mistake and wrong for a handler
 * that throws because the world is the way it is. 1.1.1 fixed the loudest case
 * ("Not connected to GitHub." was filed three times by someone who had simply
 * not signed in); its siblings are fixed here.
 *
 * The policy, stated once so it stops being decided case by case:
 *
 *   REPORT   — our bugs. A malformed request (400/422 — but see the 422
 *              states below), a path we built wrong (404), a response we
 *              failed to parse.
 *   IGNORE   — the network, the user's auth state, and GitHub's own health.
 *              Being offline, a revoked or expired token, a scope the user did
 *              not grant, the rate limiter, and 5xx are all things a user can
 *              legitimately be in the middle of. None of them are ours to fix,
 *              and anyone on flaky wifi would otherwise generate a stream.
 *
 * 404 is the deliberate edge. GitHub answers 404 rather than 403 for a private
 * repo the token cannot see, so some 404s really are an auth state — but a
 * wrong endpoint is also the exact bug a crash report is best at catching, all
 * our paths are built from static strings, and the collector dedupes by
 * message, so the noise from a genuinely invisible repo is one issue, not a
 * stream. Reported, on purpose. Revisit if real reports say otherwise.
 *
 * Two conditions are classified by what GitHub SAYS rather than by its status,
 * because the status alone is not the same twice:
 *
 *   - a repository with no commits ("This repository is empty.") — 404 from the
 *     contents API, 409 from `/commits` and `/git/trees`;
 *   - a GraphQL NOT_FOUND, which arrives inside a 200 and names the object it
 *     could not resolve.
 *
 * Both were filed as crashes (reports #13, #14, #17) and neither is a defect.
 *
 * 422 is the third, and the one where the status says least. GitHub answers
 * "Validation Failed" / "Unprocessable Entity" for a payload we built wrong AND
 * for a request that was well formed but cannot happen in the repository as it
 * stands — a pull request that already exists, no commits between the two
 * branches, approving your own pull request. The reason is in the body's
 * `errors[]`, which this module used to drop: the user read "Validation
 * Failed" and the reporter filed it ("Pr create", "Pr review"). Now the
 * reasons ARE the message, and a 422 is expected only when EVERY reason is one
 * of the known states in VALIDATION_STATES. A missing field, an invalid value,
 * a review line outside the diff, a bare 422 with no reasons — and anything
 * GitHub says that we have not seen — still report.
 *
 * Nothing here changes what the user sees: an ExpectedError carries the same
 * message and reaches the renderer as the same rejection. Only the reporter
 * treats it differently.
 */

import { emptyRepoMessage, isEmptyRepoResponse } from "../shared/githubStates";
import { ExpectedError, isExpectedError } from "./expectedError";
import * as l10n from "@vscode/l10n";
import { endpointOf, networkReason } from "@gitstudio/ai/networkReason";

/**
 * We never reached GitHub at all — offline, DNS, a dropped TLS handshake, a
 * proxy that refused the connection. Node surfaces these as a bare
 * `TypeError: fetch failed` and Chromium as `net::ERR_…`, which are useless to
 * the user as they stand and pure noise in the crash reporter.
 *
 * Pass the error and the URL: the message then says WHY and WHICH request
 * ("Couldn't reach GitHub (ERR_PROXY_CONNECTION_FAILED) — github.com/login/device/code"),
 * because "check your network connection" alone sent a user whose network was
 * fine — it was a proxy we never asked — looking in the wrong place (#133).
 * The failure is logged too, with its full cause chain.
 *
 * The l10n.t() calls run when the function is called, not at module load, so
 * they read the bundle after boot() configures it.
 */
export function networkError(
  cause?: unknown,
  url?: string,
  where: "api" | "storage" = "api",
): ExpectedError {
  if (cause === undefined && url === undefined) {
    return new ExpectedError(l10n.t("Couldn't reach GitHub. Check your network connection."));
  }
  // No code and no message worth showing: the error's class still beats nothing.
  const reason = networkReason(cause) ?? (cause instanceof Error ? cause.name : "unknown");
  const endpoint = url ? endpointOf(url) : "";
  console.warn(`GitStudio: request to ${endpoint || "GitHub"} failed (${reason}):`, cause);
  const message =
    where === "storage"
      ? l10n.t("Couldn't download from GitHub's storage ({0}) — {1}. Check your network or proxy settings.", reason, endpoint)
      : l10n.t("Couldn't reach GitHub ({0}) — {1}. Check your network or proxy settings.", reason, endpoint);
  return new ExpectedError(message, { cause });
}

/**
 * Turn a non-2xx GitHub response into a clean Error, expected or not per the
 * policy above. Consumes the body, so call it once per response.
 */
export async function githubHttpError(res: Response): Promise<Error> {
  let detail = "";
  let reasons: ValidationReason[] = [];
  try {
    const body = (await res.json()) as { message?: string; errors?: unknown } | null;
    detail = body?.message ?? "";
    if (Array.isArray(body?.errors)) reasons = body.errors as ValidationReason[];
  } catch {
    /* non-JSON body */
  }
  // An empty repository, before any status branch can disagree about it.
  // GitHub answers 404 here from the contents API and 409 from `/commits` and
  // `/git/trees`, so the sentence is what identifies it — within those two
  // statuses only (see isEmptyRepoResponse). Under the 404 rule this read as
  // "a path we built wrong" and was crash-reported (#13) for somebody browsing
  // a repository they had just created. Normalised to one wording so the
  // renderer can recognise it across IPC, where an error is its message.
  if (isEmptyRepoResponse(res.status, detail)) {
    return new ExpectedError(emptyRepoMessage());
  }
  // Our own wording, not GitHub's "Bad credentials" — which reads as an
  // accusation rather than "sign in again".
  if (res.status === 401) {
    return new ExpectedError(l10n.t("Your GitHub token is invalid or expired."));
  }
  // 403 covers both "you lack the scope" and, on REST, the secondary rate limit;
  // 429 is the primary one. Neither is a defect.
  if (res.status === 403) {
    return new ExpectedError(
      detail || l10n.t("GitHub denied the request (permissions or rate limit)."),
    );
  }
  if (res.status === 429) {
    return new ExpectedError(
      detail || l10n.t("GitHub is rate-limiting this request. Try again shortly."),
    );
  }
  if (res.status >= 500) {
    return new ExpectedError(
      detail || l10n.t("GitHub is having trouble right now (HTTP {0}).", res.status),
    );
  }
  // 409 is GitHub's answer for "I understood you, and the repository is not in
  // a state where that can happen": an empty repository (handled above), a
  // merge that conflicts, a ref that moved under a request. None of them is a
  // request we built wrong.
  if (res.status === 409) {
    return new ExpectedError(detail || l10n.t("GitHub couldn't apply that to the repository as it stands."));
  }
  if (res.status === 404) {
    return new GitHubNotFound(detail || l10n.t("Not found on GitHub."));
  }
  if (res.status === 422) {
    return validationError(detail, reasons);
  }
  return new Error(detail || l10n.t("GitHub request failed (HTTP {0}).", res.status));
}

/**
 * A 404. Its message is GitHub's own ("Not Found") or ours in the user's
 * language, so a caller that treats a missing thing as an answer asks for the
 * class, never the words.
 */
export class GitHubNotFound extends Error {}

/**
 * One entry of a 422 body's `errors[]`. GitHub sends either a bare sentence or
 * an object: `{ resource, field, code }`, with a `message` when `code` is
 * "custom" — "A pull request already exists for acme:feature.".
 */
type ValidationReason =
  | string
  | { resource?: string; field?: string; code?: string; message?: string };

/** GitHub's two words for "see errors[]" — they say nothing on their own. */
const GENERIC_422 = /^(?:Validation Failed|Unprocessable Entity)\.?$/i;

/**
 * The 422 reasons that describe the repository or the account as they stand,
 * not a request we built wrong. Each is something the user can be in the
 * middle of with a perfectly formed payload. Matched on GitHub's English,
 * which is the only language its API speaks.
 */
const VALIDATION_STATES: readonly RegExp[] = [
  // Create pull request: one is already open for this head, or the head has
  // nothing the base does not.
  /\bA pull request already exists for\b/i,
  /\bNo commits between\b/i,
  // Review: GitHub's rules about whose pull request you are reviewing, and
  // a pending review the user started on github.com.
  /\bCan ?not (?:approve|request changes on) your own pull request\b/i,
  /\bone pending review per pull request\b/i,
  // Update branch: already up to date, or the merge would conflict.
  /\bno new commits on the base branch\b/i,
  /\bmerge conflict between base and head\b/i,
];

/** A reason as the sentence the user reads. */
function reasonText(r: ValidationReason): string {
  if (typeof r === "string") return r;
  if (r.message) return r.message;
  // A pull request whose head or base GitHub does not have: the branch was
  // never pushed, or was deleted on the remote. GitHub says only
  // "PullRequest head invalid", which the user cannot act on.
  if (r.resource === "PullRequest" && r.code === "invalid" && r.field === "head") {
    return l10n.t("GitHub doesn't have the branch to merge. Push it, then try again.");
  }
  if (r.resource === "PullRequest" && r.code === "invalid" && r.field === "base") {
    return l10n.t("GitHub doesn't have the base branch. Pick another, or push it first.");
  }
  return [r.resource, r.field, r.code].filter(Boolean).join(" ");
}

/** Whether one reason is a state (see VALIDATION_STATES) rather than our payload. */
function isValidationState(r: ValidationReason): boolean {
  if (typeof r === "object" && r !== null) {
    // Another resource already has this value — a label, a tag, a release.
    if (r.code === "already_exists") return true;
    if (r.resource === "PullRequest" && r.code === "invalid" && (r.field === "head" || r.field === "base")) {
      return true;
    }
  }
  const text = typeof r === "string" ? r : r?.message ?? "";
  return VALIDATION_STATES.some((re) => re.test(text));
}

/**
 * A 422 as the error the user sees: GitHub's reasons, not its "Validation
 * Failed". Expected only when there ARE reasons and every one of them is a
 * state; a 422 that names no reason at all is the payload's fault by default.
 */
function validationError(detail: string, raw: ValidationReason[]): Error {
  const reasons = raw.filter((r) => typeof r === "string" || (typeof r === "object" && r !== null));
  const texts = reasons.map(reasonText).filter((t) => t.trim().length > 0);
  // Some 422s put the whole reason in `message` and send no errors[] — update
  // branch's "There are no new commits on the base branch." is one.
  const specific = detail && !GENERIC_422.test(detail.trim()) ? detail : "";
  const message = texts.length
    ? specific
      ? `${specific}: ${texts.join("; ")}`
      : texts.join("; ")
    : specific || detail || l10n.t("GitHub request failed (HTTP {0}).", 422);
  const states = reasons.length ? reasons : specific ? [specific] : [];
  return states.length > 0 && states.every(isValidationState) ? new ExpectedError(message) : new Error(message);
}

/** One entry of a GraphQL response's `errors` array, as GitHub sends it. */
export interface GraphqlFailure {
  message: string;
  type?: string;
  /** The field this error is about — `["repository"]`, `["node", "items"]`. */
  path?: (string | number)[];
}

/** `Could not resolve to a Repository with the name 'owner/name'.` → owner/name. */
function unresolvedName(message: string): string | undefined {
  return /^Could not resolve to an? \w+ with the name '(.+)'\.?$/.exec(message)?.[1];
}

/**
 * GraphQL puts its failures in a 200 body, so `githubHttpError` never sees
 * them. Three of the machine-readable `type`s are expected conditions — the
 * rate limiter, a permission the user has not granted, and NOT_FOUND.
 *
 * NOT_FOUND is the interesting one, because the REST policy above deliberately
 * REPORTS a 404. Which of the two a GraphQL NOT_FOUND is depends on WHAT it
 * could not resolve, and GitHub says so in the sentence:
 *
 *   "Could not resolve to a Repository with the name 'owner/name'."
 *       — an object named by the USER's world: the owner/name behind a git
 *         remote. Renamed, deleted, or moved into an org this account cannot
 *         see are all states a user is allowed to be in. Reports #14 and #17
 *         were exactly this, and they also read as GitHub jargon, so the
 *         wording is replaced with something that says what it might mean.
 *
 *   "Could not resolve to a node with the global id of '…'."
 *       — an id WE put in the request. A project item id, a review thread id,
 *         a pull request id: every one of them travels from a read, through
 *         the renderer, into a mutation payload, and building that payload
 *         wrong is this app's most-repeated defect (issues #12/#19, and three
 *         more found in one sweep). That is precisely the bug a crash report
 *         is best at catching, and it is the same judgement the REST 404 rule
 *         above makes about a path we built. Reported, as it was before the
 *         #14/#17 fix — which never set out to change this case.
 *
 * So: expected only when the message NAMES the object. Anything else keeps
 * GitHub's own wording and keeps reporting.
 */
export function graphqlError(err: GraphqlFailure): Error {
  const message = err.message || l10n.t("GitHub's GraphQL API returned an error.");
  if (err.type === "NOT_FOUND") {
    const name = unresolvedName(message);
    return name
      ? new ExpectedError(
          l10n.t(
            "GitHub couldn't find {0}. It may have been renamed or deleted, or this account may not have access to it.",
            name,
          ),
        )
      : new Error(message);
  }
  // A permission the account has not granted comes back as FORBIDDEN or — for
  // a token missing an OAuth scope, e.g. `read:project` for Projects —
  // INSUFFICIENT_SCOPES. Both are the account's state, and GitHub's sentence
  // names the missing scope, which is the useful part.
  return err.type === "RATE_LIMITED" || err.type === "FORBIDDEN" || err.type === "INSUFFICIENT_SCOPES"
    ? new ExpectedError(message)
    : new Error(message);
}

/**
 * Whether a GraphQL 200 that carries BOTH `data` and `errors` should keep its
 * data instead of throwing.
 *
 * GraphQL resolves every field it can and reports the rest, so an `errors`
 * array is not the same thing as a failed request — and treating it as one
 * threw away everything that *did* resolve. One unreadable repository named in
 * a query took the whole answer down with it.
 *
 * The rule is deliberately narrow, because the opposite mistake is worse:
 * laundering a read failure into a confident empty list. Only NOT_FOUND
 * survives — it means the object genuinely is not there, which is an answer —
 * and only when something non-null actually came back. A rate limit or a denied
 * scope means the answer is INCOMPLETE for a reason that would look exactly
 * like "empty" downstream, so those keep throwing.
 *
 * Note the asymmetry with `graphqlError`, which only treats a NOT_FOUND as a
 * condition when it NAMES its object. This rule is looser on purpose: keeping
 * partial data is about not discarding what resolved, not about classifying
 * what did not, and `opts.onPartial` hands the caller every error it kept.
 *
 * "Something non-null came back" is NOT enough on its own, and was the first
 * version of this rule. A single-root query still has nested objects, and a
 * NOT_FOUND on one of them leaves the root standing:
 *
 *     repository(owner, name) { pullRequest(number: 999) { reviewThreads … } }
 *       → data: { repository: { pullRequest: null } }, errors: [NOT_FOUND at
 *         ["repository", "pullRequest"]]
 *
 * Keeping that hands the caller `pullRequest: null`, and the caller — which
 * reads `data?.repository?.pullRequest?.reviewThreads?.nodes ?? []` — says
 * "no review threads" about a pull request that does not exist. That is the
 * confident empty answer this rule exists to prevent, and it silenced a
 * failure the old client reported. So an error only counts as partial when
 * what it removed is ONE OF SEVERAL:
 *
 *   - an element of a list (its path runs through an index) — the other
 *     cards on a board, the other projects in a list, are still the answer;
 *   - a whole root field, when another root of the same query resolved.
 *
 * A NOT_FOUND anywhere else is the object the query was reading, and it throws.
 */
export function keepsPartialData(data: unknown, errors: GraphqlFailure[]): boolean {
  if (!errors.length || !errors.every((e) => e.type === "NOT_FOUND")) return false;
  if (typeof data !== "object" || data === null) return false;
  const roots = data as Record<string, unknown>;
  return errors.every((e) => {
    const path = e.path ?? [];
    if (path.some((segment) => typeof segment === "number")) return true;
    if (path.length === 1) {
      return Object.entries(roots).some(([key, v]) => key !== path[0] && v !== null && v !== undefined);
    }
    return false;
  });
}

/**
 * How many entries of the list at `listPath` a partial answer could not give
 * back — the count a read hands its view, so a list missing an entry says so
 * instead of passing itself off as complete.
 *
 * An entry counts once, whether it came back null (`dropped` says which shape
 * the read discards — a null project, a card whose content is null) or came
 * back but with a kept error naming something inside it. Both are "GitHub
 * named it and could not return it"; `keepsPartialData` only ever keeps errors
 * like these, so every kept error lands in this count or in no list at all.
 */
export function unreadableEntries(
  nodes: readonly unknown[] | null | undefined,
  listPath: readonly (string | number)[],
  errors: readonly GraphqlFailure[],
  dropped: (node: unknown) => boolean = (n) => n === null || n === undefined,
): number {
  const missing = new Set<number>();
  (nodes ?? []).forEach((n, i) => {
    if (dropped(n)) missing.add(i);
  });
  for (const e of errors) {
    const path = e.path ?? [];
    const index = path[listPath.length];
    if (typeof index === "number" && listPath.every((seg, i) => path[i] === seg)) {
      missing.add(index);
    }
  }
  return missing.size;
}

/**
 * The `{ message, expected? }` half of an `ok:false` result, for the mutation
 * handlers that CATCH a thrown error and hand the renderer a result instead:
 *
 *     return { ok: false, changed: false, ...errorFields(err) };
 *
 * These sites used to keep only `err.message`, which quietly undid everything
 * above: an ExpectedError thrown for an expired token or a rate limit arrived
 * at the IPC wrapper as a bare `{ok:false, message}`, and the wrapper's
 * ok:false branch filed the crash report the throw had just been spared. Every
 * mutation in the app — closing an issue, re-running a workflow, publishing a
 * release — went down this path.
 */
export function errorFields(err: unknown): { message: string; expected?: true } {
  const message = err instanceof Error ? err.message : String(err);
  return isExpectedError(err) ? { message, expected: true } : { message };
}
