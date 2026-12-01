import { parseUserPrefs } from "@cfmail/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { Mailbox } from "lucide-react";
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "@/components/ui/empty.tsx";
import { ALL_MAILBOXES, mailboxesQuery, meQuery } from "@/lib/queries.ts";

export const Route = createFileRoute("/app/")({
  component: AppIndex,
});

function AppIndex() {
  const { data: mailboxes } = useQuery(mailboxesQuery);
  const { data: me } = useQuery(meQuery);
  if (mailboxes?.mailboxes.length) {
    const view = parseUserPrefs(me?.user?.preferences).defaultView ?? "inbox";
    return (
      <Navigate to="/app/m/$mailboxId" params={{ mailboxId: ALL_MAILBOXES }} search={{ view }} />
    );
  }
  if (!mailboxes) return null;
  return (
    <Empty className="h-full">
      <EmptyMedia>
        <Mailbox />
      </EmptyMedia>
      <EmptyTitle>No mailboxes yet</EmptyTitle>
      <EmptyDescription>
        {me?.user?.role === "admin"
          ? "Create a domain and mailbox from the admin page to start sending and receiving."
          : "Ask your administrator for a mailbox, or for access to a shared one."}
      </EmptyDescription>
    </Empty>
  );
}
