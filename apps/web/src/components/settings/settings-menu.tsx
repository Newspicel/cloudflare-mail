import { Link, useNavigate } from "@tanstack/react-router";
import { GroupLabel } from "@/components/settings-ui.tsx";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { cn } from "@/lib/cn.ts";
import type { MailboxSummary } from "@/lib/queries.ts";
import { SETTINGS_GROUPS, type SettingsPage, type SettingsSearch } from "@/lib/settings-nav.ts";

interface Entry {
  label: string;
  to: SettingsSearch;
  active: boolean;
}

/** The settings menu: account-wide pages, then every mailbox. A rail beside the
 * page on wide screens, a picker above it on narrow ones. */
export function SettingsMenu({
  page,
  mailboxId,
  mailboxes,
}: {
  page: SettingsPage | null;
  mailboxId: string | null;
  mailboxes: MailboxSummary[];
}) {
  const nav = useNavigate();
  const groups: { label: string; entries: Entry[] }[] = [
    ...SETTINGS_GROUPS.map((g) => ({
      label: g.label as string,
      entries: g.pages.map(([id, label]) => ({ label, to: { page: id }, active: page === id })),
    })),
    {
      label: "Mailboxes",
      entries: mailboxes.map((m) => ({
        label: m.address,
        to: { mailbox: m.id },
        active: mailboxId === m.id,
      })),
    },
  ].filter((g) => g.entries.length > 0);
  const entries = groups.flatMap((g) => g.entries);
  const keyOf = (e: Entry) => e.to.mailbox ?? e.to.page ?? "";
  const current = entries.find((e) => e.active);

  return (
    <>
      <nav
        aria-label="Settings"
        className="sticky top-8 hidden h-max w-48 shrink-0 flex-col gap-5 text-[13px] lg:flex"
      >
        {groups.map((g) => (
          <div key={g.label} className="flex flex-col gap-0.5">
            <GroupLabel className="mb-1 px-2.5">{g.label}</GroupLabel>
            {g.entries.map((e) => (
              <Link
                key={keyOf(e)}
                to="/app/settings"
                search={e.to}
                title={e.label}
                aria-current={e.active ? "page" : undefined}
                className={cn(
                  "truncate rounded-md px-2.5 py-1.5 transition-colors hover:bg-muted hover:text-foreground",
                  e.active ? "bg-muted font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {e.label}
              </Link>
            ))}
          </div>
        ))}
      </nav>

      <div className="lg:hidden">
        <Select
          items={entries.map((e) => ({ value: keyOf(e), label: e.label }))}
          value={current ? keyOf(current) : null}
          onValueChange={(v) => {
            const to = entries.find((e) => keyOf(e) === v)?.to;
            if (to) nav({ to: "/app/settings", search: to });
          }}
        >
          <SelectTrigger aria-label="Settings page">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {groups.map((g) => (
              <SelectGroup key={g.label}>
                <SelectGroupLabel>{g.label}</SelectGroupLabel>
                {g.entries.map((e) => (
                  <SelectItem key={keyOf(e)} value={keyOf(e)}>
                    {e.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      </div>
    </>
  );
}
