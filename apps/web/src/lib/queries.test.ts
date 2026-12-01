import { Flag } from "@cfmail/shared";
import { Perm } from "@cfmail/shared/permissions";
import { describe, expect, it } from "vitest";
import {
  bulkActions,
  canMarkAllRead,
  isReadOnly,
  readOnlyMailboxIds,
  searchHitView,
} from "./queries.ts";

describe("isReadOnly", () => {
  it("is a member without WRITE only", () => {
    expect(isReadOnly({ role: "member", perms: Perm.READ })).toBe(true);
    expect(isReadOnly({ role: "member", perms: Perm.READ | Perm.WRITE })).toBe(false);
    expect(isReadOnly({ role: "owner", perms: 0 })).toBe(false);
    expect(isReadOnly(undefined)).toBe(false);
  });
});

const mb = (id: string, role: "owner" | "member", perms: number) => ({ id, role, perms });
const box = (id: string, perms: number, excludeFromAll = false) => ({
  ...mb(id, "member", perms),
  excludeFromAll,
});
const list = (s: Set<string>) => [...s];

describe("readOnlyMailboxIds", () => {
  it("collects the mailboxes a user may only look at", () => {
    expect(
      readOnlyMailboxIds([
        mb("own", "owner", 0),
        mb("look", "member", Perm.READ),
        mb("work", "member", Perm.READ | Perm.WRITE),
        mb("send", "member", Perm.WRITE),
      ]),
    ).toEqual(new Set(["look", "send"]));
    expect(readOnlyMailboxIds(undefined)).toEqual(new Set());
  });
});

describe("canMarkAllRead", () => {
  it("needs WRITE on the mailbox itself", () => {
    expect(canMarkAllRead("look", [box("look", Perm.READ)])).toBe(false);
    expect(canMarkAllRead("work", [box("work", Perm.READ | Perm.WRITE)])).toBe(true);
  });

  it("on All, needs a writable mailbox that counts toward All", () => {
    expect(canMarkAllRead("all", [box("look", Perm.READ)])).toBe(false);
    const rw = Perm.READ | Perm.WRITE;
    expect(canMarkAllRead("all", [box("look", Perm.READ), box("hidden", rw, true)])).toBe(false);
    expect(canMarkAllRead("all", [box("look", Perm.READ), box("work", rw)])).toBe(true);
    expect(canMarkAllRead("all", undefined)).toBe(false);
  });
});

describe("bulkActions", () => {
  it("lets a read-only selection file into folders and nothing else", () => {
    expect(list(bulkActions("inbox", true, 1))).toEqual(["move"]);
    expect(list(bulkActions("spam", true, 2))).toEqual(["move"]);
    expect(list(bulkActions("trash", true, 1))).toEqual([]);
  });

  it("offers restore and purge in Trash", () => {
    expect(list(bulkActions("trash", false, 1))).toEqual(["restore", "purge"]);
  });

  it("offers labels only within one mailbox, and Not spam in Spam", () => {
    expect(list(bulkActions("inbox", false, 1))).toEqual([
      "read",
      "labels",
      "move",
      "spam",
      "trash",
    ]);
    expect(list(bulkActions("spam", false, 2))).toEqual(["read", "move", "notSpam", "trash"]);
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
