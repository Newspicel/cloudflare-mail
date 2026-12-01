import { Perm } from "@cfmail/shared/permissions";
import { describe, expect, it } from "vitest";
import {
  buildChips,
  cleanSearchParams,
  parseMailboxIds,
  searchableMailboxes,
} from "./search-params.ts";

describe("searchableMailboxes", () => {
  it("offers only mailboxes the user can read, never a send-only one", () => {
    const mbs = [
      { id: "own", perms: Perm.READ | Perm.WRITE | Perm.MANAGE },
      { id: "send-only", perms: Perm.WRITE },
      { id: "read-only", perms: Perm.READ },
    ];
    expect(searchableMailboxes(mbs).map((m) => m.id)).toEqual(["own", "read-only"]);
  });
});

describe("cleanSearchParams", () => {
  it("keeps known filters and drops defaults, blanks and junk", () => {
    expect(
      cleanSearchParams({
        q: "  invoice ",
        searchIn: "all",
        from: " ",
        to: "bob@x.com",
        direction: "sideways",
        hasAttachment: "true",
        folder: "any",
        sort: "newest",
        page: "2",
        limit: 50,
      }),
    ).toEqual({ q: "invoice", to: "bob@x.com", hasAttachment: true, page: 2 });
  });

  it("rejects a page that isn't a positive integer", () => {
    expect(cleanSearchParams({ page: "0" })).toEqual({});
    expect(cleanSearchParams({ page: "1.5" })).toEqual({});
  });
});

describe("parseMailboxIds", () => {
  it("reads a comma list, where empty or all means every mailbox", () => {
    expect(parseMailboxIds("a, b,,c")).toEqual(["a", "b", "c"]);
    expect(parseMailboxIds("all")).toEqual([]);
    expect(parseMailboxIds(undefined)).toEqual([]);
  });
});

describe("buildChips", () => {
  it("labels each active filter, one chip per mailbox in scope", () => {
    expect(
      buildChips({ direction: "in", hasAttachment: true, mailboxId: "m1,gone" }, [
        { id: "m1", address: "me@x.com" },
      ]),
    ).toEqual([
      { key: "direction", label: "received" },
      { key: "hasAttachment", label: "has attachment" },
      { key: "mailboxId", label: "me@x.com", mailboxId: "m1" },
      { key: "mailboxId", label: "mailbox", mailboxId: "gone" },
    ]);
  });
});
