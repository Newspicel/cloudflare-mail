import { useNavigate } from "@tanstack/react-router";
import { MailboxSettingsForm } from "@/components/mailbox-settings-form.tsx";
import { RulesSection } from "@/components/rules-settings.tsx";
import { Tabs, TabsIndicator, TabsList, TabsTab } from "@/components/ui/tabs.tsx";
import type { MailboxSummary } from "@/lib/queries.ts";
import { MAILBOX_TABS, type MailboxTab, mailboxTabs } from "@/lib/settings-nav.ts";
import { MailboxImportSection } from "./mailbox-import-section.tsx";
import { MailboxNotificationsSection } from "./notifications-section.tsx";

/** Everything about one mailbox: identity, rules, notifications, import. */
export function MailboxPage({
  mailbox,
  tab: wanted,
  mailboxes,
}: {
  mailbox: MailboxSummary;
  tab: MailboxTab | undefined;
  mailboxes: MailboxSummary[];
}) {
  const nav = useNavigate();
  const tabs = mailboxTabs(mailbox);
  const tab = wanted && tabs.includes(wanted) ? wanted : tabs[0];

  return (
    <>
      <Tabs
        value={tab}
        onValueChange={(v) =>
          nav({
            to: "/app/settings",
            search: { mailbox: mailbox.id, tab: v as MailboxTab },
            replace: true,
          })
        }
      >
        <TabsList>
          {MAILBOX_TABS.map(
            ([id, label]) =>
              tabs.includes(id) && (
                <TabsTab key={id} value={id}>
                  {label}
                </TabsTab>
              ),
          )}
          <TabsIndicator />
        </TabsList>
      </Tabs>
      {tab === "general" && (
        <MailboxSettingsForm mailboxId={mailbox.id} address={mailbox.address} type={mailbox.type} />
      )}
      {tab === "rules" && (
        <RulesSection
          mailbox={mailbox}
          cloneTargets={mailboxes.filter((m) => mailboxTabs(m).includes("rules"))}
        />
      )}
      {tab === "notifications" && <MailboxNotificationsSection mailboxId={mailbox.id} />}
      {tab === "import" && <MailboxImportSection mailboxId={mailbox.id} />}
    </>
  );
}
