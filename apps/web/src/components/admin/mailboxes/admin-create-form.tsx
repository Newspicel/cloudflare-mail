import { useMutation } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import {
  type AdminMailbox,
  type AdminUser,
  CREATABLE_KINDS,
  type Domain,
  Select,
} from "@/components/admin/shared.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { Input } from "@/components/ui/input.tsx";
import { ToggleGroup, ToggleItem } from "@/components/ui/toggle-group.tsx";
import { rpc, unwrap } from "@/lib/api.ts";
import type { MailboxSummary } from "@/lib/queries.ts";

// Admin create form: toggle between creating a mailbox or a redirect.
export function AdminCreateForm({
  meId,
  eligibleDomains,
  allDomains,
  users,
  mailboxes,
  onCreated,
}: {
  meId: string;
  eligibleDomains: Domain[];
  allDomains: Domain[];
  users: Pick<AdminUser, "id" | "email">[];
  mailboxes: AdminMailbox[];
  onCreated: () => void;
}) {
  const [mode, setMode] = useState<"mailbox" | "redirect">("mailbox");

  // Mailbox fields
  const [local, setLocal] = useState("");
  const [domain, setDomain] = useState("");
  const [type, setType] = useState<MailboxSummary["type"]>("personal");
  const [owner, setOwner] = useState("");
  const ownerId = owner || meId;

  // Redirect fields
  const [rLocal, setRLocal] = useState("");
  const [rDomain, setRDomain] = useState("");
  const [target, setTarget] = useState("");
  const [rCatchAll, setRCatchAll] = useState(false);
  const catchAllId = useId();
  const effLocal = rCatchAll ? "*" : rLocal;

  const dom = eligibleDomains.find((d) => d.id === domain);
  const typeOptions = CREATABLE_KINDS.filter((k) => dom && (dom.allowedKinds & k.bit) === k.bit);
  const redirectTargets = mailboxes.filter((m) => m.type !== "temp" && m.type !== "service");

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in onCreated
  const createMailbox = useMutation({
    mutationFn: () =>
      unwrap(
        rpc.admin.mailboxes.$post({
          json: { domainId: domain, localPart: local, type, ownerUserId: ownerId },
        }),
      ),
    onSuccess: () => {
      setLocal("");
      onCreated();
      toast.success("Mailbox created");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in onCreated
  const createRedirect = useMutation({
    mutationFn: () =>
      unwrap(
        rpc.admin.redirects.$post({
          json: { domainId: rDomain, localPart: effLocal, targetMailboxId: target },
        }),
      ),
    onSuccess: () => {
      setRLocal("");
      setRCatchAll(false);
      onCreated();
      toast.success("Redirect created");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  return (
    <div className="space-y-3">
      <ToggleGroup value={mode} onValueChange={setMode}>
        <ToggleItem value="mailbox">New mailbox</ToggleItem>
        <ToggleItem value="redirect">New redirect</ToggleItem>
      </ToggleGroup>

      {mode === "mailbox" ? (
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
              const first = d && CREATABLE_KINDS.find((k) => (d.allowedKinds & k.bit) === k.bit);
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
            className="w-auto min-w-[120px]"
            title="Mailbox kind"
            ariaLabel="Mailbox kind"
            placeholder="Type…"
            options={typeOptions.map((k) => ({
              value: k.type,
              label: k.label.charAt(0).toUpperCase() + k.label.slice(1),
            }))}
          />
          <Select
            value={ownerId}
            onValueChange={setOwner}
            title="Owner"
            ariaLabel="Owner"
            className="w-auto min-w-[160px]"
            options={users.map((u) => ({
              value: u.id,
              label: `${u.email}${u.id === meId ? " (you)" : ""}`,
            }))}
          />
          <Button
            variant="primary"
            onClick={() => createMailbox.mutate()}
            disabled={!domain || !local || !ownerId || createMailbox.isPending}
          >
            Add mailbox
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={rCatchAll ? "*" : rLocal}
            onChange={(e) => setRLocal(e.target.value)}
            placeholder="local-part"
            disabled={rCatchAll}
            className="min-w-[120px] flex-1"
          />
          <label
            htmlFor={catchAllId}
            className="flex cursor-pointer items-center gap-1.5 text-[13px] text-muted-foreground select-none"
          >
            <Checkbox
              id={catchAllId}
              checked={rCatchAll}
              onCheckedChange={setRCatchAll}
              className="size-3.5"
            />
            catch-all
          </label>
          <span className="text-[13px] text-muted-foreground">@</span>
          <Select
            value={rDomain}
            onValueChange={setRDomain}
            className="min-w-[150px] flex-1"
            placeholder="Select domain…"
            ariaLabel="Domain"
            options={allDomains.map((d) => ({ value: d.id, label: d.name }))}
          />
          <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <Select
            value={target}
            onValueChange={setTarget}
            className="min-w-[150px] flex-1"
            placeholder="Target mailbox…"
            ariaLabel="Target mailbox"
            options={redirectTargets.map((m) => ({ value: m.id, label: m.address }))}
          />
          <Button
            variant="primary"
            onClick={() => createRedirect.mutate()}
            disabled={!rDomain || !effLocal || !target || createRedirect.isPending}
          >
            Add redirect
          </Button>
        </div>
      )}
    </div>
  );
}
