import { describe, expect, it } from "vitest";
import type { AdminMailbox } from "../shared.tsx";
import { listEntries, type Redirect } from "./entries.ts";

const mailbox = (address: string, type: AdminMailbox["type"], owner = "owner@x.com") =>
  ({
    id: address,
    address,
    type,
    displayName: null,
    ownerEmail: owner,
    ownerName: "",
  }) as AdminMailbox;
const redirect = (address: string, targetAddress: string) =>
  ({ id: address, address, targetAddress }) as Redirect;

const mailboxes = [
  mailbox("b@x.com", "group"),
  mailbox("a@x.com", "personal", "julia@x.com"),
  mailbox("t@x.com", "temp"),
];
const redirects = [redirect("old@x.com", "a@x.com"), redirect("*@y.com", "b@x.com")];
const addresses = (r: ReturnType<typeof listEntries>) => r.entries.map((e) => e.address);

describe("listEntries", () => {
  it("lists mailboxes and redirects together, by address", () => {
    const r = listEntries(mailboxes, redirects, { query: "", kind: "all", sort: "address" });
    expect(addresses(r)).toEqual(["*@y.com", "a@x.com", "b@x.com", "old@x.com", "t@x.com"]);
    expect(r.total).toBe(5);
  });

  it("narrows to one kind and sorts by kind, then address", () => {
    expect(
      addresses(
        listEntries(mailboxes, redirects, { query: "", kind: "redirect", sort: "address-desc" }),
      ),
    ).toEqual(["old@x.com", "*@y.com"]);
    expect(
      addresses(listEntries(mailboxes, redirects, { query: "", kind: "all", sort: "type" })),
    ).toEqual(["b@x.com", "a@x.com", "*@y.com", "old@x.com", "t@x.com"]);
  });

  it("searches owners and redirect targets, not just addresses", () => {
    const r = listEntries(mailboxes, redirects, { query: " JULIA ", kind: "all", sort: "address" });
    expect(addresses(r)).toEqual(["a@x.com"]);
    expect(
      addresses(listEntries(mailboxes, redirects, { query: "b@x", kind: "all", sort: "address" })),
    ).toEqual(["*@y.com", "b@x.com"]);
    expect(r.total).toBe(5);
  });
});
