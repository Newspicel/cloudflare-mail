import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AppPasswordsSection } from "@/components/settings/app-passwords-section.tsx";
import { AppearanceSection } from "@/components/settings/appearance-section.tsx";
import { ComposeSection } from "@/components/settings/compose-section.tsx";
import { ConnectedAppsSection } from "@/components/settings/connected-apps-section.tsx";
import { DateTimeSection } from "@/components/settings/datetime-section.tsx";
import { FoldersSection } from "@/components/settings/folders-section.tsx";
import { MailboxPage } from "@/components/settings/mailbox-page.tsx";
import { NotificationsSection } from "@/components/settings/notifications-section.tsx";
import { ProfileSection } from "@/components/settings/profile-section.tsx";
import { ReadingSection } from "@/components/settings/reading-section.tsx";
import { SecuritySection } from "@/components/settings/security-section.tsx";
import { SettingsMenu } from "@/components/settings/settings-menu.tsx";
import { TemplatesSection } from "@/components/settings/templates-section.tsx";
import { TwoFactorSection } from "@/components/settings/two-factor-section.tsx";
import { type MailboxSummary, mailboxesQuery, meQuery } from "@/lib/queries.ts";
import {
  mailboxTabs,
  type SettingsPage as Page,
  parseSettingsSearch,
  type SettingsSearch,
} from "@/lib/settings-nav.ts";

export const Route = createFileRoute("/app/settings")({
  validateSearch: (search: Record<string, unknown>): SettingsSearch => parseSettingsSearch(search),
  component: SettingsPage,
});

function SettingsPage() {
  const search = Route.useSearch();
  const { data } = useQuery(mailboxesQuery);
  const mailboxes = data?.mailboxes ?? [];
  const configurable = mailboxes.filter((m) => mailboxTabs(m).length > 0);
  const mailbox = configurable.find((m) => m.id === search.mailbox);
  // A mailbox that is gone (or no longer shared) falls back to the first page.
  const waiting = !!search.mailbox && !data;
  const page = mailbox || waiting ? null : (search.page ?? "profile");

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-5xl flex-col gap-4 px-4 py-6 sm:px-8 sm:py-8 lg:flex-row lg:gap-10">
        <SettingsMenu page={page} mailboxId={mailbox?.id ?? null} mailboxes={configurable} />
        <div className="min-w-0 flex-1 space-y-6">
          <h1 className="truncate text-[22px] font-semibold tracking-tight">
            {mailbox?.address ?? "Settings"}
          </h1>
          {page && <AccountPage page={page} mailboxes={mailboxes} />}
          {mailbox && (
            <MailboxPage
              key={mailbox.id}
              mailbox={mailbox}
              tab={search.tab}
              mailboxes={configurable}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function AccountPage({ page, mailboxes }: { page: Page; mailboxes: MailboxSummary[] }) {
  const { data: meData } = useQuery(meQuery);
  const user = meData?.user;
  switch (page) {
    case "profile":
      return (
        <ProfileSection
          key={`${user?.name ?? ""}|${user?.image ?? ""}`}
          name={user?.name ?? ""}
          email={user?.email ?? ""}
          image={user?.image ?? ""}
          role={user?.role}
        />
      );
    case "security":
      return (
        <>
          <SecuritySection />
          <TwoFactorSection enabled={!!user?.twoFactorEnabled} />
        </>
      );
    case "apps":
      return (
        <>
          <AppPasswordsSection mailboxes={mailboxes} />
          <ConnectedAppsSection />
        </>
      );
    case "display":
      return (
        <>
          <AppearanceSection />
          <ReadingSection />
          <DateTimeSection />
        </>
      );
    case "compose":
      return (
        <>
          <ComposeSection />
          <TemplatesSection />
        </>
      );
    case "folders":
      return <FoldersSection />;
    case "notifications":
      return <NotificationsSection mailboxes={mailboxes} />;
  }
}
