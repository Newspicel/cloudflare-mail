import type { SearchFilters } from "@cfmail/shared";
import { has, Perm } from "@cfmail/shared/permissions";
import { ALL_MAILBOXES } from "./queries.ts";

// The search page's filters as URL params, so a search is shareable and
// back/forward works.

export type SearchParams = Omit<Partial<SearchFilters>, "limit" | "page"> & { page?: number };

export const MAX_RESULTS = 100; // matches the server-side limit cap

function str(v: unknown): string | undefined {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s : undefined;
}

// Search reaches only mailboxes the user may read; a send-only one is no filter.
export function searchableMailboxes<M extends { perms: number }>(mailboxes: M[]): M[] {
  return mailboxes.filter((m) => has(m.perms, Perm.READ));
}

// `mailboxId` is a comma-separated list of ids ("" / "all" = every readable mailbox).
export function parseMailboxIds(v: string | undefined): string[] {
  if (!v || v === ALL_MAILBOXES) return [];
  return v.split(",").flatMap((s) => {
    const t = s.trim();
    return t ? [t] : [];
  });
}

// Normalize raw URL params into a typed, default-stripped filter object.
export function cleanSearchParams(s: Record<string, unknown>): SearchParams {
  const out: SearchParams = {};
  if (str(s.q)) out.q = str(s.q);
  if (s.searchIn === "subject" || s.searchIn === "from" || s.searchIn === "body")
    out.searchIn = s.searchIn;
  for (const k of ["from", "to", "subject", "exclude", "after", "before", "mailboxId"] as const) {
    const v = str(s[k]);
    if (v) out[k] = v;
  }
  if (s.direction === "in" || s.direction === "out") out.direction = s.direction;
  if (s.hasAttachment === true || s.hasAttachment === "true") out.hasAttachment = true;
  if (
    s.folder === "inbox" ||
    s.folder === "sent" ||
    s.folder === "marked" ||
    s.folder === "spam" ||
    s.folder === "trash"
  )
    out.folder = s.folder;
  if (s.sort === "oldest" || s.sort === "relevance") out.sort = s.sort;
  const page = Number(s.page);
  if (Number.isInteger(page) && page > 0) out.page = page;
  return out;
}

export interface Chip {
  key: keyof SearchParams;
  label: string;
  // Set for per-mailbox chips so removing one only drops that id, not the whole scope.
  mailboxId?: string;
}

export function buildChips(
  form: SearchParams,
  mailboxes?: { id: string; address: string }[],
): Chip[] {
  const chips: Chip[] = [];
  if (form.searchIn) chips.push({ key: "searchIn", label: `in: ${form.searchIn}` });
  if (form.from) chips.push({ key: "from", label: `from: ${form.from}` });
  if (form.to) chips.push({ key: "to", label: `to: ${form.to}` });
  if (form.subject) chips.push({ key: "subject", label: `subject: ${form.subject}` });
  if (form.exclude) chips.push({ key: "exclude", label: `exclude: ${form.exclude}` });
  if (form.direction)
    chips.push({ key: "direction", label: form.direction === "in" ? "received" : "sent" });
  if (form.hasAttachment) chips.push({ key: "hasAttachment", label: "has attachment" });
  if (form.folder) chips.push({ key: "folder", label: `folder: ${form.folder}` });
  if (form.after) chips.push({ key: "after", label: `after: ${form.after}` });
  if (form.before) chips.push({ key: "before", label: `before: ${form.before}` });
  const addrById = new Map((mailboxes ?? []).map((m) => [m.id, m.address]));
  for (const id of parseMailboxIds(form.mailboxId)) {
    const addr = addrById.get(id) ?? "mailbox";
    chips.push({ key: "mailboxId", label: addr, mailboxId: id });
  }
  return chips;
}
