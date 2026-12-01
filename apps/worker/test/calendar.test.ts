import { describe, expect, it } from "vitest";
import { parseICalendar } from "../src/mail/calendar.ts";

// CRLF line endings + folded lines, as real invites are emitted.
function ics(lines: string[]): string {
  return lines.join("\r\n");
}

describe("parseICalendar", () => {
  it("parses a REQUEST invite with organizer, attendees, and location", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VCALENDAR",
        "METHOD:REQUEST",
        "BEGIN:VEVENT",
        "UID:abc-123",
        "SUMMARY:Quarterly planning",
        "DTSTART:20260624T130000Z",
        "DTEND:20260624T140000Z",
        "LOCATION:Room 4\\, Building A",
        "DESCRIPTION:Bring notes",
        "ORGANIZER;CN=Alice Boss:mailto:alice@example.com",
        "ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION:mailto:bob@example.com",
        "ATTENDEE:mailto:carol@example.com",
        "END:VEVENT",
        "END:VCALENDAR",
      ]),
    );
    expect(event).not.toBeNull();
    expect(event?.method).toBe("REQUEST");
    expect(event?.summary).toBe("Quarterly planning");
    expect(event?.location).toBe("Room 4, Building A");
    expect(event?.start).toBe("2026-06-24T13:00:00Z");
    expect(event?.end).toBe("2026-06-24T14:00:00Z");
    expect(event?.allDay).toBe(false);
    expect(event?.organizer).toEqual({
      name: "Alice Boss",
      email: "alice@example.com",
      status: null,
    });
    expect(event?.attendees).toHaveLength(2);
    expect(event?.attendees[0]).toEqual({
      name: "Bob",
      email: "bob@example.com",
      status: "NEEDS-ACTION",
    });
  });

  it("treats VALUE=DATE as an all-day event", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "SUMMARY:Holiday",
        "DTSTART;VALUE=DATE:20261225",
        "END:VEVENT",
        "END:VCALENDAR",
      ]),
    );
    expect(event?.allDay).toBe(true);
    expect(event?.floating).toBe(false);
    expect(event?.start).toBe("2026-12-25T00:00:00Z");
  });

  it("unfolds continuation lines and decodes escaped text", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VEVENT",
        "SUMMARY:A very long title that the",
        "  client folded across lines",
        "DESCRIPTION:line one\\nline two",
        "DTSTART:20260101T090000Z",
        "END:VEVENT",
      ]),
    );
    expect(event?.summary).toBe("A very long title that the client folded across lines");
    expect(event?.description).toBe("line one\nline two");
  });

  it("captures METHOD:CANCEL and RRULE", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VCALENDAR",
        "METHOD:CANCEL",
        "BEGIN:VEVENT",
        "SUMMARY:Standup",
        "DTSTART:20260101T090000Z",
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
        "END:VEVENT",
        "END:VCALENDAR",
      ]),
    );
    expect(event?.method).toBe("CANCEL");
    expect(event?.rrule).toBe("FREQ=WEEKLY;BYDAY=MO");
  });

  it("extracts a Google Meet link from X-GOOGLE-CONFERENCE", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VEVENT",
        "SUMMARY:Sync",
        "DTSTART:20260101T090000Z",
        "LOCATION:https://meet.google.com/abc-defg-hij",
        "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
        "END:VEVENT",
      ]),
    );
    expect(event?.meetingUrl).toBe("https://meet.google.com/abc-defg-hij");
  });

  it("finds a Zoom link buried in the description", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VEVENT",
        "SUMMARY:Call",
        "DTSTART:20260101T090000Z",
        "DESCRIPTION:Join here: https://example.zoom.us/j/123456789?pwd=abc and dial in.",
        "END:VEVENT",
      ]),
    );
    expect(event?.meetingUrl).toBe("https://example.zoom.us/j/123456789?pwd=abc");
  });

  it("leaves meetingUrl null for a plain location", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VEVENT",
        "SUMMARY:Lunch",
        "DTSTART:20260101T090000Z",
        "LOCATION:Cafe downtown",
        "END:VEVENT",
      ]),
    );
    expect(event?.meetingUrl).toBeNull();
  });

  it("resolves a Windows TZID through the invite's VTIMEZONE", () => {
    const zone = [
      "BEGIN:VTIMEZONE",
      "TZID:W. Europe Standard Time",
      "BEGIN:STANDARD",
      "DTSTART:16010101T030000",
      "TZOFFSETFROM:+0200",
      "TZOFFSETTO:+0100",
      "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:16010101T020000",
      "TZOFFSETFROM:+0100",
      "TZOFFSETTO:+0200",
      "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
    ];
    const at = (start: string, end: string) =>
      parseICalendar(
        ics([
          "BEGIN:VCALENDAR",
          ...zone,
          "BEGIN:VEVENT",
          "SUMMARY:Sync",
          `DTSTART;TZID="W. Europe Standard Time":${start}`,
          `DTEND;TZID="W. Europe Standard Time":${end}`,
          "END:VEVENT",
          "END:VCALENDAR",
        ]),
      );
    const winter = at("20261201T100000", "20261201T110000");
    expect(winter?.start).toBe("2026-12-01T09:00:00Z");
    expect(winter?.end).toBe("2026-12-01T10:00:00Z");
    expect(winter?.floating).toBe(false);
    // 2026-03-29 is the last Sunday of March: summer time from 02:00.
    expect(at("20260329T010000", "20260329T040000")?.start).toBe("2026-03-29T00:00:00Z");
    expect(at("20260329T010000", "20260329T040000")?.end).toBe("2026-03-29T02:00:00Z");
    expect(at("20260710T100000", "20260710T110000")?.start).toBe("2026-07-10T08:00:00Z");
  });

  it("resolves an IANA TZID without a VTIMEZONE", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VEVENT",
        "SUMMARY:Call",
        "DTSTART;TZID=America/New_York:20260701T090000",
        "END:VEVENT",
      ]),
    );
    expect(event?.start).toBe("2026-07-01T13:00:00Z");
    expect(event?.floating).toBe(false);
  });

  it("sends floating and unresolvable times as UTC wall time, flagged", () => {
    for (const dt of [
      "DTSTART:20260701T090000",
      "DTSTART;TZID=Nowhere Standard Time:20260701T090000",
    ]) {
      const event = parseICalendar(ics(["BEGIN:VEVENT", "SUMMARY:Call", dt, "END:VEVENT"]));
      expect(event?.start).toBe("2026-07-01T09:00:00Z");
      expect(event?.floating).toBe(true);
    }
  });

  it("ignores properties of a nested VALARM", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VEVENT",
        "SUMMARY:Weekly",
        "DESCRIPTION:Join: https://teams.microsoft.com/l/meetup-join/abc",
        "LOCATION:Microsoft Teams Meeting",
        "DTSTART:20260101T090000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "DESCRIPTION:REMINDER",
        "SUMMARY:Alarm",
        "ATTENDEE:mailto:alarm@example.com",
        "TRIGGER:-PT15M",
        "END:VALARM",
        "END:VEVENT",
      ]),
    );
    expect(event?.summary).toBe("Weekly");
    expect(event?.description).toBe("Join: https://teams.microsoft.com/l/meetup-join/abc");
    expect(event?.attendees).toHaveLength(0);
    expect(event?.meetingUrl).toBe("https://teams.microsoft.com/l/meetup-join/abc");
  });

  it("takes the Teams link from X-MICROSOFT-SKYPETEAMSMEETINGURL", () => {
    const event = parseICalendar(
      ics([
        "BEGIN:VEVENT",
        "SUMMARY:Sync",
        "DTSTART:20260101T090000Z",
        "X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/xyz",
        "END:VEVENT",
      ]),
    );
    expect(event?.meetingUrl).toBe("https://teams.microsoft.com/l/meetup-join/xyz");
  });

  it("returns null when there is no VEVENT", () => {
    expect(parseICalendar("BEGIN:VCALENDAR\r\nEND:VCALENDAR")).toBeNull();
    expect(parseICalendar("not a calendar")).toBeNull();
  });
});
