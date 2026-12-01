import type { CalendarEventDto } from "@cfmail/shared/responses";
import { zonedTimeToUtc } from "@cfmail/shared/tz";
import type { ParsedEmail } from "./mime.ts";

// Surface a calendar invite (RFC 5545 iCalendar) from a received message so the
// UI can show an event banner. We parse the first VEVENT we find in any
// text/calendar part or *.ics attachment — enough for the common
// REQUEST/REPLY/CANCEL flows mail clients emit. This is display-only; we never
// mutate a calendar or reject mail on a parse failure.

const decoder = new TextDecoder();

export function extractCalendar(parsed: ParsedEmail): CalendarEventDto | null {
  for (const att of parsed.attachments ?? []) {
    const mime = (att.mimeType ?? "").toLowerCase();
    const name = (att.filename ?? "").toLowerCase();
    if (!mime.includes("calendar") && !name.endsWith(".ics")) continue;
    const text = toText(att.content);
    const event = text ? parseICalendar(text) : null;
    if (event) return event;
  }
  return null;
}

function toText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (content instanceof ArrayBuffer) return decoder.decode(content);
  if (ArrayBuffer.isView(content)) return decoder.decode(content as ArrayBufferView);
  return null;
}

interface Line {
  name: string;
  params: Record<string, string>;
  value: string;
}

// Unfold (RFC 5545 §3.1: continuation lines begin with a space or tab) then split
// each logical line into NAME;PARAM=v:VALUE. The first unescaped colon ends the
// name/params — values like ORGANIZER's `mailto:` keep their own colons.
function parseLines(ics: string): Line[] {
  const unfolded: string[] = [];
  for (const raw of ics.split(/\r\n|\r|\n/)) {
    if ((raw.startsWith(" ") || raw.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += raw.slice(1);
    } else {
      unfolded.push(raw);
    }
  }

  const lines: Line[] = [];
  for (const logical of unfolded) {
    const colon = logical.indexOf(":");
    if (colon === -1) continue;
    const head = logical.slice(0, colon);
    const value = logical.slice(colon + 1);
    const [name = "", ...paramParts] = head.split(";");
    const params: Record<string, string> = {};
    for (const p of paramParts) {
      const eq = p.indexOf("=");
      if (eq === -1) continue;
      params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
    }
    lines.push({ name: name.toUpperCase(), params, value });
  }
  return lines;
}

// Unescape RFC 5545 TEXT values: \n / \N → newline, and \\ \, \; are literal.
function unescapeText(value: string): string {
  return value.replace(/\\([\\,;nN])/g, (_, ch) => (ch === "n" || ch === "N" ? "\n" : ch));
}

// A DATE or DATE-TIME's wall-clock fields read as if UTC, in epoch ms.
function wallMs(value: string): number | null {
  const m = value.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/);
  if (!m) return null;
  const [, y, mo, d, h = "0", mi = "0", s = "0"] = m;
  return Date.UTC(+y!, +mo! - 1, +d!, +h, +mi, +s);
}

function isoUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

// One STANDARD/DAYLIGHT block of a VTIMEZONE: from each onset (wall time on the
// old clock) the zone runs `offsetTo` ahead of UTC.
interface Observance {
  start: number;
  offsetFrom: number;
  offsetTo: number;
  rrule: Record<string, string> | null;
  rdates: number[];
}

function parseOffset(value: string): number | null {
  const m = value.trim().match(/^([+-])(\d{2})(\d{2})(\d{2})?$/);
  if (!m) return null;
  const ms = ((+m[2]! * 60 + +m[3]!) * 60 + +(m[4] ?? 0)) * 1000;
  return m[1] === "-" ? -ms : ms;
}

function parseRrule(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of value.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).toUpperCase();
  }
  return out;
}

// VTIMEZONE blocks by TZID. Outlook names its zones the Windows way
// ("W. Europe Standard Time"), which only the invite's own definition resolves.
function parseTimezones(lines: Line[]): Map<string, Observance[]> {
  const zones = new Map<string, Observance[]>();
  let tzid: string | null = null;
  let observances: Observance[] | null = null;
  let cur: Partial<Observance> | null = null;
  for (const line of lines) {
    const v = line.value.trim().toUpperCase();
    if (line.name === "BEGIN" && v === "VTIMEZONE") {
      tzid = null;
      observances = [];
      continue;
    }
    if (!observances) continue;
    if (line.name === "END" && v === "VTIMEZONE") {
      if (tzid && observances.length) zones.set(tzid, observances);
      observances = null;
    } else if (line.name === "BEGIN" && (v === "STANDARD" || v === "DAYLIGHT")) {
      cur = { rrule: null, rdates: [] };
    } else if (line.name === "END" && (v === "STANDARD" || v === "DAYLIGHT")) {
      if (cur?.start != null && cur.offsetTo != null) {
        observances.push({ ...cur, offsetFrom: cur.offsetFrom ?? cur.offsetTo } as Observance);
      }
      cur = null;
    } else if (!cur) {
      if (line.name === "TZID") tzid = line.value.trim();
    } else {
      switch (line.name) {
        case "DTSTART":
          cur.start = wallMs(line.value) ?? undefined;
          break;
        case "TZOFFSETFROM":
          cur.offsetFrom = parseOffset(line.value) ?? undefined;
          break;
        case "TZOFFSETTO":
          cur.offsetTo = parseOffset(line.value) ?? undefined;
          break;
        case "RRULE":
          cur.rrule = parseRrule(line.value);
          break;
        case "RDATE":
          for (const d of line.value.split(",")) {
            const ms = wallMs(d);
            if (ms !== null) cur.rdates?.push(ms);
          }
          break;
      }
    }
  }
  return zones;
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

// The onset of a yearly rule in `year` (FREQ=YEARLY with BYMONTH and an nth
// BYDAY or a BYMONTHDAY — the shapes real VTIMEZONEs use), or null.
function yearlyOnset(o: Observance, rule: Record<string, string>, year: number): number | null {
  const start = new Date(o.start);
  const month = rule.BYMONTH ? Number(rule.BYMONTH.split(",")[0]) - 1 : start.getUTCMonth();
  const time = o.start - Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  const monthDays = rule.BYMONTHDAY?.split(",").map(Number) ?? [];
  const byday = rule.BYDAY?.split(",")[0]?.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
  let day: number | null = null;
  if (byday) {
    const wd = WEEKDAYS.indexOf(byday[2]!);
    const n = byday[1] ? Number(byday[1]) : 0;
    const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const matches: number[] = [];
    for (let d = 1; d <= days; d++) {
      if (new Date(Date.UTC(year, month, d)).getUTCDay() !== wd) continue;
      if (!monthDays.length || monthDays.includes(d)) matches.push(d);
    }
    day = (n < 0 ? matches[matches.length + n] : matches[Math.max(n, 1) - 1]) ?? null;
  } else {
    day = monthDays[0] ?? start.getUTCDate();
  }
  if (day === null) return null;
  const onset = Date.UTC(year, month, day) + time;
  const until = rule.UNTIL ? wallMs(rule.UNTIL) : null;
  return onset >= o.start && (until === null || onset <= until) ? onset : null;
}

// Wall time in a VTIMEZONE → epoch ms: the observance whose latest onset is the
// most recent one at or before that wall time sets the offset.
function resolveVTimezone(wall: number, zone: Observance[]): number {
  const year = new Date(wall).getUTCFullYear();
  let best: { onset: number; offset: number } | null = null;
  for (const o of zone) {
    const onsets =
      o.rrule?.FREQ === "YEARLY"
        ? [year - 1, year].map((y) => yearlyOnset(o, o.rrule!, y))
        : [o.start, ...o.rdates];
    for (const onset of onsets) {
      if (onset === null || onset > wall) continue;
      if (!best || onset > best.onset) best = { onset, offset: o.offsetTo };
    }
  }
  if (best) return wall - best.offset;
  const first = zone.reduce((a, b) => (b.start < a.start ? b : a));
  return wall - first.offsetFrom;
}

interface EventTime {
  iso: string;
  allDay: boolean;
  floating: boolean;
}

// iCalendar DATE/DATE-TIME → a UTC instant (CalendarEventDto). A TZID resolves
// through the invite's VTIMEZONE, then the IANA database; a date, or a time no
// zone resolves, is sent as its wall clock in UTC and flagged.
function parseDate(
  value: string,
  params: Record<string, string>,
  zones: Map<string, Observance[]>,
): EventTime | null {
  const m = value.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (params.VALUE === "DATE" || h === undefined) {
    return { iso: `${y}-${mo}-${d}T00:00:00Z`, allDay: true, floating: false };
  }
  const wall = Date.UTC(+y!, +mo! - 1, +d!, +h, +mi!, +s!);
  if (z) return { iso: isoUtc(wall), allDay: false, floating: false };
  const tzid = params.TZID?.trim();
  const zone = tzid ? zones.get(tzid) : undefined;
  const ms = zone
    ? resolveVTimezone(wall, zone)
    : tzid
      ? zonedTimeToUtc(
          { year: +y!, month: +mo!, day: +d!, hour: +h, minute: +mi!, second: +s! },
          tzid,
        )
      : null;
  return ms === null
    ? { iso: isoUtc(wall), allDay: false, floating: true }
    : { iso: isoUtc(ms), allDay: false, floating: false };
}

// Hosts whose URLs we surface as a "Join meeting" action. Clients stash the
// join link in different places — Google in X-GOOGLE-CONFERENCE, others in
// LOCATION or DESCRIPTION — so we scan all of them for a known provider.
const MEETING_HOSTS = [
  /\bzoom\.us\b/i,
  /\bzoomgov\.com\b/i,
  /\bmeet\.google\.com\b/i,
  /\bteams\.microsoft\.com\b/i,
  /\bteams\.live\.com\b/i,
  /\bmeet\.jit\.si\b/i,
  /\bwebex\.com\b/i,
  /\bwhereby\.com\b/i,
  /\bgotomeeting\.com\b/i,
  /\bgotomeet\.me\b/i,
  /\bbluejeans\.com\b/i,
  /\bchime\.aws\b/i,
];

const URL_RE = /https?:\/\/[^\s<>"]+/gi;

function findMeetingUrl(...texts: (string | null)[]): string | null {
  for (const text of texts) {
    if (!text) continue;
    for (const raw of text.match(URL_RE) ?? []) {
      const url = raw.replace(/[)\].,;]+$/, "");
      if (MEETING_HOSTS.some((re) => re.test(url))) return url;
    }
  }
  return null;
}

function parsePerson(line: Line): {
  name: string | null;
  email: string | null;
  status: string | null;
} {
  const email = line.value.replace(/^mailto:/i, "").trim() || null;
  return {
    name: line.params.CN ?? null,
    email,
    status: line.params.PARTSTAT ?? null,
  };
}

export function parseICalendar(ics: string): CalendarEventDto | null {
  const lines = parseLines(ics);
  let method: string | null = null;
  let inEvent = false;
  let sawEvent = false;
  // Components nested in the VEVENT (VALARM) carry their own DESCRIPTION/SUMMARY.
  let depth = 0;
  const event: CalendarEventDto = {
    method: null,
    summary: null,
    description: null,
    location: null,
    start: null,
    end: null,
    allDay: false,
    floating: false,
    organizer: null,
    attendees: [],
    rrule: null,
    meetingUrl: null,
  };
  const conference: string[] = [];
  let dtstart: Line | null = null;
  let dtend: Line | null = null;

  for (const line of lines) {
    if (line.name === "METHOD") {
      method = line.value.trim().toUpperCase();
      continue;
    }
    if (line.name === "BEGIN") {
      if (inEvent) depth++;
      else if (line.value.trim().toUpperCase() === "VEVENT") inEvent = sawEvent = true;
      continue;
    }
    if (line.name === "END") {
      if (!inEvent) continue;
      if (depth === 0) break;
      depth--;
      continue;
    }
    if (!inEvent || depth > 0) continue;

    switch (line.name) {
      case "SUMMARY":
        event.summary = unescapeText(line.value);
        break;
      case "DESCRIPTION":
        event.description = unescapeText(line.value);
        break;
      case "LOCATION":
        event.location = unescapeText(line.value);
        break;
      case "DTSTART":
        dtstart = line;
        break;
      case "DTEND":
        dtend = line;
        break;
      case "ORGANIZER":
        event.organizer = parsePerson(line);
        break;
      case "ATTENDEE":
        event.attendees.push(parsePerson(line));
        break;
      case "RRULE":
        event.rrule = line.value;
        break;
      case "X-GOOGLE-CONFERENCE":
      case "X-MICROSOFT-SKYPETEAMSMEETINGURL":
        conference.push(line.value.trim());
        break;
    }
  }

  const zones = dtstart?.params.TZID || dtend?.params.TZID ? parseTimezones(lines) : new Map();
  const start = dtstart ? parseDate(dtstart.value, dtstart.params, zones) : null;
  if (start) {
    event.start = start.iso;
    event.allDay = start.allDay;
    event.floating = start.floating;
  }
  const end = dtend ? parseDate(dtend.value, dtend.params, zones) : null;
  if (end) event.end = end.iso;

  if (!sawEvent || (!event.start && !event.summary)) return null;
  event.method = method;
  event.meetingUrl = findMeetingUrl(...conference, event.location, event.description);
  return event;
}
