import { useQuery } from "@tanstack/react-query";
import { meQuery } from "@/lib/queries.ts";
import { AdminMailboxes } from "./admin-mailboxes.tsx";
import { OwnMailboxes } from "./own-mailboxes.tsx";

export function MailboxesSection() {
  const { data: meData } = useQuery(meQuery);
  const isAdmin = meData?.user?.role === "admin";
  return isAdmin ? <AdminMailboxes meId={meData?.user?.id ?? ""} /> : <OwnMailboxes />;
}
