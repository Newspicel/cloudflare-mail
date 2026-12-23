import { ALL_PERMS, Perm } from "@cfmail/shared/permissions";
import { describe, expect, it } from "vitest";
import { mailboxTabs, parseSettingsSearch } from "./settings-nav.ts";

describe("parseSettingsSearch", () => {
  it("keeps a known page and drops anything else", () => {
    expect(parseSettingsSearch({ page: "compose" })).toEqual({ page: "compose" });
    expect(parseSettingsSearch({ page: "rules" })).toEqual({});
    expect(parseSettingsSearch({})).toEqual({});
  });

  it("is one place at a time: a mailbox wins over a page", () => {
    expect(parseSettingsSearch({ page: "compose", mailbox: "m1", tab: "rules" })).toEqual({
      mailbox: "m1",
      tab: "rules",
    });
    expect(parseSettingsSearch({ mailbox: "m1", tab: "nope" })).toEqual({ mailbox: "m1" });
  });
});

describe("mailboxTabs", () => {
  it("offers a manager everything", () => {
    expect(mailboxTabs({ type: "personal", perms: ALL_PERMS })).toEqual([
      "general",
      "rules",
      "notifications",
      "import",
    ]);
  });

  it("offers a member only what their access reaches", () => {
    expect(mailboxTabs({ type: "group", perms: Perm.READ })).toEqual(["notifications"]);
    expect(mailboxTabs({ type: "group", perms: Perm.READ | Perm.WRITE })).toEqual([
      "notifications",
      "import",
    ]);
  });

  it("leaves out what a mailbox that never receives, or soon expires, can't use", () => {
    expect(mailboxTabs({ type: "service", perms: ALL_PERMS })).toEqual(["general"]);
    expect(mailboxTabs({ type: "temp", perms: ALL_PERMS })).toEqual(["notifications"]);
  });
});
