import type { RpcData, rpc } from "@/lib/api.ts";
import type { AdminMailbox } from "../shared.tsx";

export type Redirect = RpcData<typeof rpc.admin.redirects.$get>["redirects"][number];

export type Entry =
  | { kind: "mailbox"; address: string; mb: AdminMailbox }
  | { kind: "redirect"; address: string; rd: Redirect };

export type KindFilter = "all" | "personal" | "group" | "service" | "temp" | "redirect";
export type EntrySort = "address" | "address-desc" | "type";

const kindOf = (e: Entry) => (e.kind === "redirect" ? "redirect" : e.mb.type);

// The admin list: every mailbox and redirect, narrowed to one kind and to a
// search over address, display name, owner and redirect target.
export function listEntries(
  mailboxes: AdminMailbox[],
  redirects: Redirect[],
  { query, kind, sort }: { query: string; kind: KindFilter; sort: EntrySort },
): { entries: Entry[]; total: number } {
  const all: Entry[] = [
    ...mailboxes.map((mb): Entry => ({ kind: "mailbox", address: mb.address, mb })),
    ...redirects.map((rd): Entry => ({ kind: "redirect", address: rd.address, rd })),
  ];
  const q = query.trim().toLowerCase();
  const entries = all
    .filter((e) => {
      if (kind !== "all" && kindOf(e) !== kind) return false;
      if (!q) return true;
      if (e.kind === "redirect")
        return e.address.toLowerCase().includes(q) || e.rd.targetAddress.toLowerCase().includes(q);
      return [e.address, e.mb.displayName, e.mb.ownerEmail, e.mb.ownerName].some((v) =>
        v?.toLowerCase().includes(q),
      );
    })
    .toSorted((a, b) => {
      if (sort === "address-desc") return b.address.localeCompare(a.address);
      if (sort === "type") {
        const t = kindOf(a).localeCompare(kindOf(b));
        return t !== 0 ? t : a.address.localeCompare(b.address);
      }
      return a.address.localeCompare(b.address);
    });
  return { entries, total: all.length };
}
