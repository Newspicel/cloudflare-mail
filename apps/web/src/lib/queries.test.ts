import { Flag } from "@cfmail/shared";
import { Perm } from "@cfmail/shared/permissions";
import { describe, expect, it } from "vitest";
import { isReadOnly, searchHitView } from "./queries.ts";

describe("isReadOnly", () => {
  it("is a member without WRITE only", () => {
    expect(isReadOnly({ role: "member", perms: Perm.READ })).toBe(true);
    expect(isReadOnly({ role: "member", perms: Perm.READ | Perm.WRITE })).toBe(false);
    expect(isReadOnly({ role: "owner", perms: 0 })).toBe(false);
    expect(isReadOnly(undefined)).toBe(false);
  });
});

describe("searchHitView", () => {
  const hit = { flags: 0, direction: "in" as const, trashed: false, spam: false };

  it("opens a spam hit beside Spam, not the Inbox", () => {
    expect(searchHitView({ ...hit, spam: true })).toBe("spam");
  });

  it("puts trash ahead of spam, for a whole thread or a single message", () => {
    expect(searchHitView({ ...hit, trashed: true, spam: true })).toBe("trash");
    expect(searchHitView({ ...hit, flags: Flag.TRASH })).toBe("trash");
  });

  it("otherwise follows the direction", () => {
    expect(searchHitView(hit)).toBe("inbox");
    expect(searchHitView({ ...hit, direction: "out" })).toBe("sent");
  });
});
