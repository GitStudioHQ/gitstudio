// Compact relative-time formatting for commit dates: "5m", "3h", "2d", "4mo",
// "1y". Kept free of any `vscode` import so it stays unit-testable in isolation.

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Calendar-ish averages — good enough for a terse "4mo" / "1y" label.
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

type Unit = "minute" | "hour" | "day" | "month" | "year";

/** The age in its largest whole unit; undefined under a minute, and for a
 *  timestamp in the future. */
function age(epochSeconds: number, now: number): [number, Unit] | undefined {
  const delta = Math.floor(now - epochSeconds);
  if (!(delta >= MINUTE)) return undefined;
  if (delta < HOUR) return [Math.floor(delta / MINUTE), "minute"];
  if (delta < DAY) return [Math.floor(delta / HOUR), "hour"];
  if (delta < MONTH) return [Math.floor(delta / DAY), "day"];
  if (delta < YEAR) return [Math.floor(delta / MONTH), "month"];
  return [Math.floor(delta / YEAR), "year"];
}

const SHORT: Record<Unit, string> = { minute: "m", hour: "h", day: "d", month: "mo", year: "y" };

/**
 * Formats an epoch-seconds timestamp as a short age relative to `now` (also
 * epoch seconds, defaulting to the current time). Future timestamps and very
 * recent ones both collapse to "now".
 */
export function relativeTime(
  epochSeconds: number,
  now: number = Date.now() / 1000,
): string {
  const a = age(epochSeconds, now);
  return a ? `${a[0]}${SHORT[a[1]]}` : "now";
}

/**
 * The same age in words, in `language`: "3 minutes ago", "3分钟前". For a line
 * of prose with room for them, where "3m" is easily read as three months
 * (issue #182). The words are the platform's own, so every display language
 * has them. Undefined under a minute: the caller says "just now".
 */
export function ageInWords(
  epochSeconds: number,
  language: string,
  now: number = Date.now() / 1000,
): string | undefined {
  const a = age(epochSeconds, now);
  if (!a) return undefined;
  let format: Intl.RelativeTimeFormat;
  try {
    format = new Intl.RelativeTimeFormat(language);
  } catch {
    // Not a language tag the platform takes.
    format = new Intl.RelativeTimeFormat("en");
  }
  return format.format(-a[0], a[1]);
}
