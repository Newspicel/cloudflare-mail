import { has, Perm } from "@cfmail/shared/permissions";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { CREATABLE_MASK, Mono, Section, Select } from "@/components/admin/shared.tsx";
import { Input } from "@/components/ui/input.tsx";
import { rpc, unwrap } from "@/lib/api.ts";
import { mailboxesQuery } from "@/lib/queries.ts";
import { AdminCreateForm } from "./admin-create-form.tsx";
import { AdminMailboxRow } from "./admin-mailbox-row.tsx";
import { type EntrySort, type KindFilter, listEntries } from "./entries.ts";
import { RedirectRow } from "./redirect-row.tsx";

// Admin: one combined list of every mailbox and redirect, plus a create form
// that toggles between the two.
export function AdminMailboxes({ meId }: { meId: string }) {
  const qc = useQueryClient();
  const { data: domainsData } = useQuery({
    queryKey: ["domains"],
    queryFn: () => unwrap(rpc.domains.$get()),
  });
  const { data: usersData } = useQuery({
    queryKey: ["admin-users"],
    queryFn: () => unwrap(rpc.users.$get()),
  });
  const { data: mailboxesData } = useQuery({
    queryKey: ["admin-mailboxes"],
    queryFn: () => unwrap(rpc.admin.mailboxes.$get()),
  });
  const { data: redirectsData } = useQuery({
    queryKey: ["admin-redirects"],
    queryFn: () => unwrap(rpc.admin.redirects.$get()),
  });
  // Owned mailboxes carry permission bits; used to enable group member management.
  const { data: ownData } = useQuery(mailboxesQuery);
  const ownById = new Map((ownData?.mailboxes ?? []).map((m) => [m.id, m]));

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["admin-mailboxes"] });
    qc.invalidateQueries({ queryKey: ["admin-redirects"] });
    qc.invalidateQueries({ queryKey: ["mailboxes"] });
  };

  const mailboxes = mailboxesData?.mailboxes ?? [];
  const redirects = redirectsData?.redirects ?? [];

  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [sort, setSort] = useState<EntrySort>("address");
  const { entries, total } = listEntries(mailboxes, redirects, { query, kind: kindFilter, sort });

  const eligibleDomains = (domainsData?.domains ?? []).filter(
    (d) => (d.allowedKinds & CREATABLE_MASK) !== 0,
  );

  return (
    <Section
      title="Mailboxes & redirects"
      description={
        <>
          Every mailbox and inbound redirect in this deployment. A redirect is an inbound-only alias
          — mail to it lands in the target mailbox; it can't send. A catch-all <Mono>*@domain</Mono>{" "}
          receives anything with no matching mailbox or specific redirect.
        </>
      }
    >
      {total > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search address or owner…"
            className="h-8 min-w-[12rem] flex-1 text-[13px]"
          />
          <Select
            value={kindFilter}
            onValueChange={(v) => setKindFilter(v as typeof kindFilter)}
            className="h-8 w-auto text-[13px]"
            ariaLabel="Filter by kind"
            options={[
              { value: "all", label: "All kinds" },
              { value: "personal", label: "Personal" },
              { value: "group", label: "Group" },
              { value: "service", label: "Service" },
              { value: "temp", label: "Temp" },
              { value: "redirect", label: "Redirect" },
            ]}
          />
          <Select
            value={sort}
            onValueChange={(v) => setSort(v as typeof sort)}
            className="h-8 w-auto text-[13px]"
            ariaLabel="Sort"
            options={[
              { value: "address", label: "Address A–Z" },
              { value: "address-desc", label: "Address Z–A" },
              { value: "type", label: "Kind" },
            ]}
          />
          <span className="text-[12px] text-muted-foreground">
            {entries.length === total ? total : `${entries.length} / ${total}`}
          </span>
        </div>
      )}
      <ul className="divide-y rounded-md border">
        {entries.map((e) =>
          e.kind === "mailbox" ? (
            <AdminMailboxRow
              key={`m:${e.mb.id}`}
              mailbox={e.mb}
              users={usersData?.users ?? []}
              allMailboxes={mailboxes}
              manageable={(() => {
                const own = ownById.get(e.mb.id);
                return own?.type === "group" && has(own.perms, Perm.MANAGE);
              })()}
              invalidate={invalidate}
            />
          ) : (
            <RedirectRow
              key={`r:${e.rd.id}`}
              redirect={e.rd}
              allMailboxes={mailboxes}
              invalidate={invalidate}
            />
          ),
        )}
        {entries.length === 0 && (
          <li className="px-3 py-8 text-center text-[12px] text-muted-foreground">
            {total === 0 ? "No mailboxes or redirects yet." : "No matches."}
          </li>
        )}
      </ul>

      <div className="mt-4 border-t pt-4">
        {eligibleDomains.length === 0 ? (
          <p className="text-[12px] text-muted-foreground">
            Add a domain and enable at least one mailbox kind to create mailboxes here.
          </p>
        ) : (
          <AdminCreateForm
            meId={meId}
            eligibleDomains={eligibleDomains}
            allDomains={domainsData?.domains ?? []}
            users={usersData?.users ?? []}
            mailboxes={mailboxes}
            onCreated={invalidate}
          />
        )}
      </div>
    </Section>
  );
}
