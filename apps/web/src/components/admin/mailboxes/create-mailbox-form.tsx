import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { CREATABLE_KINDS, type Domain, Select } from "@/components/admin/shared.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { rpc, unwrap } from "@/lib/api.ts";
import type { MailboxSummary } from "@/lib/queries.ts";

// Shared mailbox-creation row (local-part @ domain · type), used by non-admins.
export function CreateMailboxForm({
  eligibleDomains,
  allowedKindsFor,
  onCreated,
}: {
  eligibleDomains: Domain[];
  allowedKindsFor: (d: Domain) => number;
  onCreated: () => void;
}) {
  const [local, setLocal] = useState("");
  const [domain, setDomain] = useState("");
  const [type, setType] = useState<MailboxSummary["type"]>("personal");

  const dom = eligibleDomains.find((d) => d.id === domain);
  const kinds = dom ? allowedKindsFor(dom) : 0;
  const typeOptions = CREATABLE_KINDS.filter((k) => (kinds & k.bit) === k.bit);

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in onCreated
  const create = useMutation({
    mutationFn: () =>
      unwrap(rpc.mailboxes.$post({ json: { domainId: domain, localPart: local, type } })),
    onSuccess: () => {
      setLocal("");
      onCreated();
      toast.success("Mailbox created");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        value={local}
        onChange={(e) => setLocal(e.target.value)}
        placeholder="local-part"
        className="min-w-[140px] flex-1"
      />
      <span className="text-[13px] text-muted-foreground">@</span>
      <Select
        value={domain}
        onValueChange={(v) => {
          setDomain(v);
          const d = eligibleDomains.find((x) => x.id === v);
          const first = d && CREATABLE_KINDS.find((k) => (allowedKindsFor(d) & k.bit) === k.bit);
          if (first) setType(first.type);
        }}
        className="min-w-[160px] flex-1"
        placeholder="Select domain…"
        ariaLabel="Domain"
        options={eligibleDomains.map((d) => ({ value: d.id, label: d.name }))}
      />
      <Select
        value={typeOptions.length === 0 ? "" : type}
        onValueChange={(v) => setType(v as MailboxSummary["type"])}
        disabled={typeOptions.length === 0}
        className="min-w-[110px]"
        placeholder="type"
        ariaLabel="Mailbox kind"
        options={typeOptions.map((k) => ({ value: k.type, label: k.label }))}
      />
      <Button
        variant="primary"
        onClick={() => create.mutate()}
        disabled={!domain || !local || create.isPending}
      >
        Add mailbox
      </Button>
    </div>
  );
}
