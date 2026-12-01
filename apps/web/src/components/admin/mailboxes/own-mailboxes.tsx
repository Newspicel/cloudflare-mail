import { has, Perm } from "@cfmail/shared/permissions";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { CREATABLE_MASK, KindBadge, Section } from "@/components/admin/shared.tsx";
import { Button } from "@/components/ui/button.tsx";
import { rpc, unwrap } from "@/lib/api.ts";
import { type MailboxSummary, mailboxesQuery, meQuery } from "@/lib/queries.ts";
import { CreateMailboxForm } from "./create-mailbox-form.tsx";
import { MembersPanel } from "./members-panel.tsx";

// Non-admin: only the mailboxes the user owns or was granted access to.
export function OwnMailboxes() {
  const qc = useQueryClient();
  const { data: meData } = useQuery(meQuery);
  const { data: domainsData } = useQuery({
    queryKey: ["domains"],
    queryFn: () => unwrap(rpc.domains.$get()),
  });
  const { data: mailboxesData } = useQuery(mailboxesQuery);
  const { data: grantsData } = useQuery({
    queryKey: ["user-grants", meData?.user?.id],
    queryFn: () => unwrap(rpc.me["domain-grants"].$get()),
    enabled: Boolean(meData?.user?.id),
  });

  const grantByDomain = new Map(
    (grantsData?.grants ?? []).map((g) => [g.domainId, g.allowedKinds]),
  );
  const eligibleDomains = (domainsData?.domains ?? []).filter(
    (d) => (d.allowedKinds & (grantByDomain.get(d.id) ?? 0) & CREATABLE_MASK) !== 0,
  );

  return (
    <Section title="Mailboxes">
      <ul className="divide-y rounded-md border">
        {(mailboxesData?.mailboxes ?? []).map((m) => (
          <MailboxRow key={m.id} mailbox={m} />
        ))}
        {mailboxesData?.mailboxes.length === 0 && (
          <li className="px-3 py-8 text-center text-[12px] text-muted-foreground">
            No mailboxes yet.
          </li>
        )}
      </ul>
      <div className="mt-4 border-t pt-4">
        {eligibleDomains.length === 0 ? (
          <p className="text-[12px] text-muted-foreground">
            No domains available to you. Ask an administrator for a grant.
          </p>
        ) : (
          <CreateMailboxForm
            eligibleDomains={eligibleDomains}
            allowedKindsFor={(d) => d.allowedKinds & (grantByDomain.get(d.id) ?? 0)}
            onCreated={() => qc.invalidateQueries({ queryKey: ["mailboxes"] })}
          />
        )}
      </div>
    </Section>
  );
}

function MailboxRow({ mailbox: m }: { mailbox: MailboxSummary }) {
  const canManage = m.type === "group" && has(m.perms, Perm.MANAGE);
  const [open, setOpen] = useState(false);
  return (
    <li className="px-3 py-2.5 text-[13px]">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium">{m.address}</span>
            <KindBadge kind={m.type} />
          </div>
          <div className="text-[11px] text-muted-foreground">
            {m.role}
            {m.expiresAt && ` · expires ${new Date(m.expiresAt).toLocaleString()}`}
          </div>
        </div>
        {canManage && (
          <Button variant="outline" size="sm" onClick={() => setOpen((v) => !v)}>
            {open ? "Hide members" : "Members"}
          </Button>
        )}
      </div>
      {canManage && open && <MembersPanel mailboxId={m.id} />}
    </li>
  );
}
