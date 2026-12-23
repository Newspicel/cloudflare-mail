import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { MailboxPgpCard } from "@/components/settings/mailbox-pgp-card.tsx";
import { CardHeader, cardClass, Region, Row } from "@/components/settings-ui.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { LabeledField as Field } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { type RpcData, rpc, unwrap } from "@/lib/api.ts";
import { ALL_MAILBOXES } from "@/lib/queries.ts";
import { keys } from "@/lib/query-keys.ts";

type MailboxSettings =
  | RpcData<(typeof rpc.mailboxes)[":id"]["settings"]["$get"]>
  | RpcData<(typeof rpc.admin.mailboxes)[":id"]["settings"]["$get"]>;
type SpamLevel = MailboxSettings["spamFilter"];

// Same settings document behind two mounts: the admin endpoint additionally
// accepts the admin-only fields (spam level, budgets).
function settingsApi(admin: boolean) {
  return admin ? rpc.admin.mailboxes[":id"].settings : rpc.mailboxes[":id"].settings;
}

const SPAM_LEVELS: { value: SpamLevel; label: string; hint: string }[] = [
  { value: "off", label: "Off", hint: "No spam filtering." },
  { value: "auth", label: "Authentication only", hint: "Flag mail that fails SPF/DKIM/DMARC." },
  {
    value: "standard",
    label: "Standard",
    hint: "Authentication + content heuristics + IP blocklist.",
  },
  { value: "ai", label: "AI", hint: "Standard plus AI review of uncertain mail." },
];

/**
 * Per-mailbox settings form. Identity fields (display name, reply-to, signature)
 * are always editable by anyone with MANAGE; the spam filter level + AI budget are
 * admin-only, so they render read-only unless `admin` is set (which also routes
 * reads/writes through the admin endpoint).
 */
export function MailboxSettingsForm({
  mailboxId,
  address,
  type,
  admin = false,
}: {
  mailboxId: string;
  address: string;
  type: MailboxSettings["type"];
  admin?: boolean;
}) {
  const queryKey = [admin ? "admin-mailbox-settings" : "mailbox-settings", mailboxId];
  const { data, isError, refetch, isFetching } = useQuery({
    queryKey,
    queryFn: () => unwrap(settingsApi(admin).$get({ param: { id: mailboxId } })),
  });
  const failed = isError && !data;

  return (
    <section className={cardClass}>
      <CardHeader
        title={admin ? address : "General"}
        action={
          <Badge variant="outline" className="uppercase tracking-wider">
            {type}
          </Badge>
        }
      />
      {failed ? (
        <div className="flex items-center justify-between gap-2 px-5 py-4 text-[13px]">
          <span className="text-destructive">Couldn't load this mailbox's settings.</span>
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}>
            Retry
          </Button>
        </div>
      ) : (
        <MailboxSettingsFields
          key={data ? "ready" : "loading"}
          settings={data}
          mailboxId={mailboxId}
          queryKey={queryKey}
          admin={admin}
          type={type}
        />
      )}
      {!admin && !failed && type !== "service" && type !== "temp" && (
        <>
          <MailboxAllMailRegion mailboxId={mailboxId} settingsKey={queryKey} />
          <MailboxPgpCard mailboxId={mailboxId} settingsKey={queryKey} />
        </>
      )}
    </section>
  );
}

function MailboxSettingsFields({
  settings,
  mailboxId,
  queryKey,
  admin,
  type,
}: {
  settings: MailboxSettings | undefined;
  mailboxId: string;
  queryKey: unknown[];
  admin: boolean;
  type: MailboxSettings["type"];
}) {
  const qc = useQueryClient();
  const [displayName, setDisplayName] = useState(() => settings?.displayName ?? "");
  const [replyTo, setReplyTo] = useState(() => settings?.replyTo ?? "");
  const [signature, setSignature] = useState(() => settings?.signature ?? "");
  const [spamFilter, setSpamFilter] = useState<SpamLevel>(() => settings?.spamFilter ?? "standard");
  const [aiCap, setAiCap] = useState(() =>
    settings?.spamAiTokenCap ? String(settings.spamAiTokenCap) : "",
  );
  const [aiFeatures, setAiFeatures] = useState(() => settings?.aiFeatures ?? false);
  const [aiFeatureCap, setAiFeatureCap] = useState(() =>
    settings?.aiTokenCap ? String(settings.aiTokenCap) : "",
  );

  const save = useMutation({
    mutationFn: async () => {
      const param = { id: mailboxId };
      const identity = {
        displayName: displayName.trim() || null,
        replyTo: replyTo.trim() || null,
        signature: signature.trim() ? signature : null,
      };
      if (!admin) {
        await unwrap(rpc.mailboxes[":id"].settings.$patch({ param, json: identity }));
        return;
      }
      await unwrap(
        rpc.admin.mailboxes[":id"].settings.$patch({
          param,
          json: {
            ...identity,
            spamFilter,
            spamAiTokenCap: aiCap.trim() ? Number(aiCap) : null,
            aiFeatures,
            aiTokenCap: aiFeatureCap.trim() ? Number(aiFeatureCap) : null,
          },
        }),
      );
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey });
      qc.invalidateQueries({ queryKey: keys.mailboxes() });
      toast.success("Settings saved");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Save failed"),
  });

  const spamLabel = SPAM_LEVELS.find((l) => l.value === spamFilter);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (settings) save.mutate();
      }}
    >
      <Region label="Identity">
        <div className="space-y-4">
          <Field label="Display name" hint="Shown as the sender name on outgoing mail.">
            <Input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="e.g. Support"
              maxLength={200}
            />
          </Field>
          <Field label="Reply-to address">
            <Input
              type="email"
              value={replyTo}
              onChange={(e) => setReplyTo(e.target.value)}
              placeholder="replies@example.com"
              maxLength={320}
            />
          </Field>
          <Field label="Signature" hint="Appended to every outgoing message.">
            <Textarea
              value={signature}
              onChange={(e) => setSignature(e.target.value)}
              rows={4}
              placeholder="Your name, role, links…"
              className="min-h-[6rem] resize-y"
              maxLength={5000}
            />
          </Field>
          {type !== "service" && admin && (
            <Field label="Spam filter" hint={spamLabel?.hint}>
              <Select
                items={SPAM_LEVELS}
                value={spamFilter}
                onValueChange={(v) => setSpamFilter(v as SpamLevel)}
              >
                <SelectTrigger aria-label="Spam filter">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SPAM_LEVELS.map((l) => (
                    <SelectItem key={l.value} value={l.value}>
                      {l.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
          {type !== "service" && !admin && (
            <Field label="Spam filter" hint={`Set by your administrator. ${spamLabel?.hint}`}>
              <div className="rounded-md border bg-muted/40 px-2.5 py-1.5 text-[13px] text-muted-foreground">
                {spamLabel?.label ?? spamFilter}
              </div>
            </Field>
          )}
          {admin && spamFilter === "ai" && type !== "service" && (
            <Field
              label="AI monthly token budget"
              hint={
                settings?.spamUsage
                  ? `Used ${settings.spamUsage.tokens.toLocaleString()} tokens across ${settings.spamUsage.calls} checks this month (${settings.spamUsage.period}). AI falls back to Standard when the budget is reached.`
                  : "Leave empty for unlimited. AI runs only on uncertain mail to keep usage low."
              }
            >
              <Input
                type="number"
                min={0}
                value={aiCap}
                onChange={(e) => setAiCap(e.target.value)}
                placeholder="Unlimited"
              />
            </Field>
          )}
          {type !== "service" && admin && (
            <Field
              label="AI features"
              hint="Summarise & categorise inbound mail in the list, plus smart replies and thread summaries. Uses Workers AI."
            >
              <Select
                items={[
                  { value: "off", label: "Off" },
                  { value: "on", label: "On" },
                ]}
                value={aiFeatures ? "on" : "off"}
                onValueChange={(v) => setAiFeatures(v === "on")}
              >
                <SelectTrigger aria-label="AI features">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">Off</SelectItem>
                  <SelectItem value="on">On</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}
          {type !== "service" && !admin && (
            <Field label="AI features" hint="Set by your administrator.">
              <div className="rounded-md border bg-muted/40 px-2.5 py-1.5 text-[13px] text-muted-foreground">
                {settings?.aiFeatures ? "On" : "Off"}
              </div>
            </Field>
          )}
          {admin && aiFeatures && type !== "service" && (
            <Field
              label="AI monthly token budget"
              hint={
                settings?.aiUsage
                  ? `Used ${settings.aiUsage.tokens.toLocaleString()} tokens across ${settings.aiUsage.calls} calls this month (${settings.aiUsage.period}). Features pause when the budget is reached; mail still delivers.`
                  : "Leave empty for unlimited. Summaries run once per inbound message; replies and thread summaries only when requested."
              }
            >
              <Input
                type="number"
                min={0}
                value={aiFeatureCap}
                onChange={(e) => setAiFeatureCap(e.target.value)}
                placeholder="Unlimited"
              />
            </Field>
          )}
          <div className="flex justify-end pt-1">
            <Button type="submit" variant="primary" disabled={save.isPending || !settings}>
              {save.isPending ? "Saving…" : "Save changes"}
            </Button>
          </div>
        </div>
      </Region>
    </form>
  );
}

/**
 * Whether this mailbox feeds the combined "All Mail" view (its thread list,
 * folder counts, drafts and the sidebar badge). Opting out hides nothing — the
 * mailbox still lists everything when opened directly. Saves on toggle so the
 * sidebar follows immediately.
 */
function MailboxAllMailRegion({
  mailboxId,
  settingsKey,
}: {
  mailboxId: string;
  settingsKey: unknown[];
}) {
  const qc = useQueryClient();
  const { data: settings } = useQuery({
    queryKey: settingsKey,
    queryFn: () => unwrap(rpc.mailboxes[":id"].settings.$get({ param: { id: mailboxId } })),
  });
  const save = useMutation({
    mutationFn: (include: boolean) =>
      unwrap(
        rpc.mailboxes[":id"].settings.$patch({
          param: { id: mailboxId },
          json: { excludeFromAll: !include },
        }),
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: settingsKey });
      qc.invalidateQueries({ queryKey: keys.mailboxes() });
      qc.invalidateQueries({ queryKey: keys.threadsRoot(ALL_MAILBOXES) });
      qc.invalidateQueries({ queryKey: keys.drafts(ALL_MAILBOXES) });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  return (
    <Region label="All Mail">
      <Row
        label="Include in All Mail"
        hint="Off keeps this mailbox out of the combined view, its counts and the unread badge. Opening the mailbox still shows everything."
      >
        <Switch
          checked={!(settings?.excludeFromAll ?? false)}
          disabled={!settings || save.isPending}
          onCheckedChange={(v) => save.mutate(v)}
          aria-label="Include in All Mail"
        />
      </Row>
    </Region>
  );
}
