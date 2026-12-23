import { has, Perm } from "@cfmail/shared/permissions";
import type { MailboxSummary } from "./queries.ts";

// Where the settings screen is, as URL params: one of the account-wide pages, or
// one mailbox and the tab open on it.

export const SETTINGS_GROUPS = [
  {
    label: "Account",
    pages: [
      ["profile", "Profile"],
      ["security", "Security"],
      ["apps", "Apps & IMAP"],
    ],
  },
  {
    label: "Preferences",
    pages: [
      ["display", "Display"],
      ["compose", "Compose"],
      ["folders", "Folders"],
      ["notifications", "Notifications"],
    ],
  },
] as const;

export type SettingsPage = (typeof SETTINGS_GROUPS)[number]["pages"][number][0];

const PAGES = new Set<string>(SETTINGS_GROUPS.flatMap((g) => g.pages.map(([id]) => id)));

export const MAILBOX_TABS = [
  ["general", "General"],
  ["rules", "Rules"],
  ["notifications", "Notifications"],
  ["import", "Import"],
] as const;

export type MailboxTab = (typeof MAILBOX_TABS)[number][0];

export interface SettingsSearch {
  page?: SettingsPage;
  mailbox?: string;
  tab?: MailboxTab;
}

export function parseSettingsSearch(s: Record<string, unknown>): SettingsSearch {
  if (typeof s.mailbox === "string" && s.mailbox) {
    const tab = MAILBOX_TABS.find(([id]) => id === s.tab)?.[0];
    return tab ? { mailbox: s.mailbox, tab } : { mailbox: s.mailbox };
  }
  return typeof s.page === "string" && PAGES.has(s.page) ? { page: s.page as SettingsPage } : {};
}

/** The tabs of a mailbox the user can do something on; none keeps it out of the menu. */
export function mailboxTabs(m: Pick<MailboxSummary, "type" | "perms">): MailboxTab[] {
  const receives = m.type !== "service";
  const lasting = m.type !== "temp";
  const manages = lasting && has(m.perms, Perm.MANAGE);
  const can: Record<MailboxTab, boolean> = {
    general: manages,
    rules: manages && receives,
    notifications: receives,
    import: lasting && receives && has(m.perms, Perm.WRITE),
  };
  return MAILBOX_TABS.flatMap(([id]) => (can[id] ? [id] : []));
}
