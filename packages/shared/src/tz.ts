// Wall-clock time in an IANA zone → UTC, via Intl (browsers and Workers both
// ship tz data). Used where the server has to read a time the way the person
// (or an invite's TZID) meant it.

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatter(timeZone: string): Intl.DateTimeFormat | null {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
    } catch {
      f = null;
    }
    formatters.set(timeZone, f);
  }
  return f;
}

export function isTimeZone(timeZone: string): boolean {
  return formatter(timeZone) !== null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// How far the zone's wall clock is ahead of UTC at `utcMs`.
function offsetMs(f: Intl.DateTimeFormat, utcMs: number): number {
  const p = { year: 0, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
  for (const { type, value } of f.formatToParts(utcMs)) {
    if (type in p) p[type as keyof typeof p] = Number(value);
  }
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - utcMs;
}

export interface WallTime {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hour?: number;
  minute?: number;
  second?: number;
}

/** Epoch ms of a wall-clock time in `timeZone`; null when the zone is unknown. */
export function zonedTimeToUtc(t: WallTime, timeZone: string): number | null {
  const f = formatter(timeZone);
  if (!f) return null;
  const wall = Date.UTC(t.year, t.month - 1, t.day, t.hour ?? 0, t.minute ?? 0, t.second ?? 0);
  // The offsets a day either side bracket any DST switch. A repeated wall time
  // takes its first occurrence; one skipped by a switch reads with the offset in
  // force before it (RFC 5545 §3.3.5), which lands it just after the switch.
  const before = offsetMs(f, wall - DAY_MS);
  const after = offsetMs(f, wall + DAY_MS);
  const fits = [wall - before, wall - after].filter((at) => wall - offsetMs(f, at) === at);
  return fits.length ? Math.min(...fits) : wall - Math.min(before, after);
}

/** A YYYY-MM-DD day in `timeZone` (UTC when absent/unknown) as [start, end) epoch ms. */
export function localDayRange(day: string, timeZone?: string): { start: number; end: number } {
  const [year = 1970, month = 1, d = 1] = day.split("-").map(Number);
  const at = (dd: number) =>
    (timeZone ? zonedTimeToUtc({ year, month, day: dd }, timeZone) : null) ??
    Date.UTC(year, month - 1, dd);
  return { start: at(d), end: at(d + 1) };
}
