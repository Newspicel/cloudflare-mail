import { Flag, hasFlag, setFlag } from "@cfmail/shared/flags";
import {
  ALL_MAILBOX_KINDS,
  ALL_PERMS,
  describeKinds,
  describe as describePerms,
  grant,
  has,
  isBanActive,
  kindBit,
  MailboxKind,
  Perm,
  revoke,
} from "@cfmail/shared/permissions";
import { replyAddresses } from "@cfmail/shared/reply";
import {
  emailAddress,
  normalizeMessageId,
  searchFilters,
  sendMessage,
  splitMessageIds,
} from "@cfmail/shared/schemas";
import { localDayRange, zonedTimeToUtc } from "@cfmail/shared/tz";
import { describe, expect, it } from "vitest";

describe("message flags", () => {
  it("detects a set bit and rejects an unset one", () => {
    const flags = Flag.SEEN | Flag.STARRED;
    expect(hasFlag(flags, Flag.SEEN)).toBe(true);
    expect(hasFlag(flags, Flag.STARRED)).toBe(true);
    expect(hasFlag(flags, Flag.TRASH)).toBe(false);
  });

  it("sets and clears a bit without touching the others", () => {
    let flags = Flag.SEEN;
    flags = setFlag(flags, Flag.STARRED, true);
    expect(hasFlag(flags, Flag.SEEN)).toBe(true);
    expect(hasFlag(flags, Flag.STARRED)).toBe(true);

    flags = setFlag(flags, Flag.SEEN, false);
    expect(hasFlag(flags, Flag.SEEN)).toBe(false);
    expect(hasFlag(flags, Flag.STARRED)).toBe(true);
  });

  it("is idempotent", () => {
    expect(setFlag(Flag.SEEN, Flag.SEEN, true)).toBe(Flag.SEEN);
    expect(setFlag(0, Flag.SEEN, false)).toBe(0);
  });
});

describe("permission bits", () => {
  it("has() requires the exact bit", () => {
    expect(has(Perm.READ | Perm.WRITE, Perm.READ)).toBe(true);
    expect(has(Perm.READ, Perm.MANAGE)).toBe(false);
  });

  it("grant() adds bits, revoke() removes them", () => {
    const granted = grant(0, Perm.READ, Perm.WRITE);
    expect(has(granted, Perm.READ)).toBe(true);
    expect(has(granted, Perm.WRITE)).toBe(true);
    expect(has(granted, Perm.MANAGE)).toBe(false);

    const revoked = revoke(granted, Perm.WRITE);
    expect(has(revoked, Perm.WRITE)).toBe(false);
    expect(has(revoked, Perm.READ)).toBe(true);
  });

  it("ALL_PERMS carries every bit", () => {
    expect(has(ALL_PERMS, Perm.READ)).toBe(true);
    expect(has(ALL_PERMS, Perm.WRITE)).toBe(true);
    expect(has(ALL_PERMS, Perm.MANAGE)).toBe(true);
  });

  it("describe() lists set permissions in order", () => {
    expect(describePerms(ALL_PERMS)).toEqual(["read", "write", "manage"]);
    expect(describePerms(Perm.READ | Perm.MANAGE)).toEqual(["read", "manage"]);
    expect(describePerms(0)).toEqual([]);
  });
});

describe("mailbox kinds", () => {
  it("kindBit() maps names to bits and rejects unknowns", () => {
    expect(kindBit("personal")).toBe(MailboxKind.PERSONAL);
    expect(kindBit("temp")).toBe(MailboxKind.TEMP);
    // @ts-expect-error — exercising the runtime guard for an unknown kind
    expect(() => kindBit("bogus")).toThrow(/unknown mailbox kind/);
  });

  it("describeKinds() round-trips ALL_MAILBOX_KINDS", () => {
    expect(describeKinds(ALL_MAILBOX_KINDS)).toEqual(["personal", "group", "service", "temp"]);
    expect(describeKinds(MailboxKind.GROUP | MailboxKind.SERVICE)).toEqual(["group", "service"]);
    expect(describeKinds(0)).toEqual([]);
  });
});

describe("msg-id lists", () => {
  it("splits a References header on whitespace or commas", () => {
    expect(splitMessageIds("<a@x> <b@y>")).toEqual(["<a@x>", "<b@y>"]);
    expect(splitMessageIds("<a@x>,<b@y>")).toEqual(["<a@x>", "<b@y>"]);
    expect(splitMessageIds("<a@x>, <b@y>")).toEqual(["<a@x>", "<b@y>"]);
  });

  it("ignores phrases and malformed ids", () => {
    expect(splitMessageIds("Fred <fred@x>")).toEqual(["<fred@x>"]);
    expect(splitMessageIds("<no-at-sign> <b@y>")).toEqual(["<b@y>"]);
    expect(splitMessageIds("garbage")).toEqual([]);
  });

  it("flattens an unsplit chain a client copied out of a stored message", () => {
    const parsed = sendMessage.parse({
      mailboxId: "mailbox-1",
      to: [{ address: "peer@example.com" }],
      references: ["<a@x>,<b@y>", "<c@z>"],
    });
    expect(parsed.references).toEqual(["<a@x>", "<b@y>", "<c@z>"]);
  });

  it("trims a long chain to its root plus the newest ids instead of rejecting it", () => {
    const ids = Array.from({ length: 150 }, (_, i) => `<m${i}@x>`);
    const parsed = sendMessage.parse({
      mailboxId: "mailbox-1",
      to: [{ address: "peer@example.com" }],
      references: ids,
    });
    expect(parsed.references).toHaveLength(100);
    expect(parsed.references?.[0]).toBe("<m0@x>");
    expect(parsed.references?.[1]).toBe("<m51@x>");
    expect(parsed.references?.at(-1)).toBe("<m149@x>");
  });

  it("normalizes a stored Message-ID", () => {
    expect(normalizeMessageId(" <a@x> ")).toBe("<a@x>");
    expect(normalizeMessageId("<a@x> (comment)")).toBe("<a@x>");
    expect(normalizeMessageId("a@x")).toBe("<a@x>");
    expect(normalizeMessageId("no-at-sign")).toBeNull();
    expect(normalizeMessageId(null)).toBeNull();
  });

  it("normalizes In-Reply-To and drops one that isn't a msg-id", () => {
    const base = { mailboxId: "mailbox-1", to: [{ address: "peer@example.com" }] };
    expect(sendMessage.parse({ ...base, inReplyTo: "a@x" }).inReplyTo).toBe("<a@x>");
    expect(sendMessage.parse({ ...base, inReplyTo: "junk" }).inReplyTo).toBeUndefined();
    expect(sendMessage.safeParse({ ...base, inReplyTo: 5 }).success).toBe(false);
  });
});

describe("email addresses", () => {
  it("accepts RFC 5322 atext, xn-- TLDs and Unicode domains (as punycode)", () => {
    expect(emailAddress.parse("a=b&c!d#e@example.com")).toBe("a=b&c!d#e@example.com");
    expect(emailAddress.parse("x@shop.xn--p1ai")).toBe("x@shop.xn--p1ai");
    expect(emailAddress.parse(" hans@münchen.de ")).toBe("hans@xn--mnchen-3ya.de");
  });

  it("rejects anything that could carry header syntax", () => {
    for (const bad of [
      "a b@example.com",
      "a@example.com\r\nBcc: x@y.z",
      '"a"@example.com',
      "<a@example.com>",
      "a,b@example.com",
      "a@münchen.de/evil",
      "a@localhost",
    ]) {
      expect(emailAddress.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("time zones", () => {
  it("converts a wall-clock time in a zone to UTC", () => {
    const at = zonedTimeToUtc(
      { year: 2026, month: 7, day: 4, hour: 10, minute: 30 },
      "America/New_York",
    );
    expect(at).toBe(Date.parse("2026-07-04T14:30:00Z"));
    expect(zonedTimeToUtc({ year: 2026, month: 1, day: 1 }, "Not/AZone")).toBeNull();
  });

  it("reads a search day in the searcher's zone, across a DST switch", () => {
    expect(localDayRange("2026-03-29", "Europe/Berlin")).toEqual({
      start: Date.parse("2026-03-28T23:00:00Z"),
      end: Date.parse("2026-03-29T22:00:00Z"),
    });
    expect(localDayRange("2026-12-01")).toEqual({
      start: Date.parse("2026-12-01T00:00:00Z"),
      end: Date.parse("2026-12-02T00:00:00Z"),
    });
  });

  it("reads a skipped wall time with the offset before the switch, a repeated one as its first", () => {
    for (const [zone, wall, utc] of [
      ["America/New_York", "2026-03-08T02:30", "2026-03-08T07:30:00Z"],
      ["Europe/Berlin", "2026-03-29T02:30", "2026-03-29T01:30:00Z"],
      ["America/New_York", "2026-11-01T01:30", "2026-11-01T05:30:00Z"],
      ["Europe/Berlin", "2026-10-25T02:30", "2026-10-25T00:30:00Z"],
    ] as const) {
      const [year = 0, month = 0, day = 0, hour, minute] = wall.split(/[-T:]/).map(Number);
      expect(zonedTimeToUtc({ year, month, day, hour, minute }, zone), wall).toBe(Date.parse(utc));
    }
    expect(localDayRange("2026-09-06", "America/Santiago").start).toBe(
      Date.parse("2026-09-06T04:00:00Z"),
    );
  });

  it("refuses a search day that doesn't exist", () => {
    expect(searchFilters.safeParse({ after: "2026-13-45" }).success).toBe(false);
    expect(searchFilters.safeParse({ before: "2026-02-29" }).success).toBe(false);
    expect(searchFilters.safeParse({ after: "2028-02-29" }).success).toBe(true);
  });

  it("drops an unknown search zone instead of failing the search", () => {
    expect(searchFilters.parse({ tz: "Europe/Berlin" }).tz).toBe("Europe/Berlin");
    expect(searchFilters.parse({ tz: "Mars/Olympus" }).tz).toBeUndefined();
  });
});

describe("reply addresses", () => {
  const msg = {
    direction: "in" as const,
    fromName: "Ann",
    fromAddr: "ann@x.com",
    toAddrs: [{ address: "me@y.com" }],
    ccAddrs: [{ address: "bob@z.com" }],
  };

  it("replies to Reply-To when present, keeping the sender for reply-all", () => {
    const r = replyAddresses({ ...msg, replyToAddrs: [{ address: "list@x.com" }] });
    expect(r.to).toEqual([{ address: "list@x.com" }]);
    expect(r.others.map((a) => a.address)).toEqual(["ann@x.com", "me@y.com", "bob@z.com"]);
  });

  it("falls back to From, and answers our own mail to its recipients", () => {
    expect(replyAddresses(msg).to).toEqual([{ name: "Ann", address: "ann@x.com" }]);
    expect(replyAddresses({ ...msg, direction: "out" }).to).toEqual([{ address: "me@y.com" }]);
  });
});

describe("bans", () => {
  it("is in force without an expiry or before it, not after", () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    expect(isBanActive({ banned: true, banExpires: null }, now)).toBe(true);
    expect(isBanActive({ banned: true, banExpires: new Date(now + 1000) }, now)).toBe(true);
    expect(isBanActive({ banned: true, banExpires: new Date(now - 1000) }, now)).toBe(false);
    expect(isBanActive({ banned: false, banExpires: null }, now)).toBe(false);
  });
});
