import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { GroupLabel, Region } from "@/components/settings-ui.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useConfirmHelpers } from "@/components/ui/confirm.tsx";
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
import { keys } from "@/lib/query-keys.ts";

type PgpMode = NonNullable<RpcData<(typeof rpc.mailboxes)[":id"]["settings"]["$get"]>["pgpMode"]>;

const PGP_MODES: { value: PgpMode; label: string; hint: string }[] = [
  { value: "off", label: "Off", hint: "No signing or encryption." },
  { value: "sign", label: "Sign", hint: "Sign outgoing mail so recipients can verify it." },
  {
    value: "sign_encrypt",
    label: "Sign + encrypt",
    hint: "Encrypt to recipients with a known key; sign-only (and warn) when a key is missing.",
  },
];

// Same settings document behind two mounts: the admin endpoint additionally

/**
 * Per-mailbox gateway PGP: enable signing/encryption, generate or import the
 * mailbox keypair, and manage correspondent public keys. The private key is held
 * server-side (wrapped at rest) — this is not end-to-end. All routes are owner
 * (Perm.MANAGE) endpoints under /api/mailboxes/:id.
 */
export function MailboxPgpCard({
  mailboxId,
  settingsKey,
}: {
  mailboxId: string;
  settingsKey: unknown[];
}) {
  const qc = useQueryClient();
  const { confirm, confirmDelete } = useConfirmHelpers();
  const mbx = rpc.mailboxes[":id"];
  const param = { id: mailboxId };
  const { data: s, isLoading: settingsLoading } = useQuery({
    queryKey: settingsKey,
    queryFn: () => unwrap(mbx.settings.$get({ param })),
  });
  const contactsKey = ["mailbox-contacts", mailboxId];
  const { data: contactsData, dataUpdatedAt: contactsAt } = useQuery({
    queryKey: contactsKey,
    queryFn: () => unwrap(mbx.contacts.$get({ param })),
  });

  const [importKey, setImportKey] = useState("");
  const [importPass, setImportPass] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [contactEmail, setContactEmail] = useState("");
  const [contactKey, setContactKey] = useState("");

  const configured = !!s?.pgpConfigured;

  const refreshSettings = () => {
    qc.invalidateQueries({ queryKey: settingsKey });
    qc.invalidateQueries({ queryKey: keys.mailboxes() });
  };

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidates via refreshSettings()
  const setMode = useMutation({
    mutationFn: (mode: PgpMode) => unwrap(mbx.settings.$patch({ param, json: { pgpMode: mode } })),
    onSuccess: refreshSettings,
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidates via refreshSettings()
  const generate = useMutation({
    mutationFn: () => unwrap(mbx.pgp.generate.$post({ param })),
    onSuccess: (r) => {
      refreshSettings();
      toast.success(`Keypair generated (${shortFp(r.fingerprint)})`);
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Generate failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidates via refreshSettings()
  const doImport = useMutation({
    mutationFn: () =>
      unwrap(
        mbx.pgp.import.$post({
          param,
          json: { privateKey: importKey, passphrase: importPass || undefined },
        }),
      ),
    onSuccess: (r) => {
      refreshSettings();
      setImportKey("");
      setImportPass("");
      setShowImport(false);
      toast.success(`Key imported (${shortFp(r.fingerprint)})`);
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Import failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidates via refreshSettings()
  const removeKey = useMutation({
    mutationFn: () => unwrap(mbx.pgp.$delete({ param })),
    onSuccess: () => {
      refreshSettings();
      toast.success("PGP key removed");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const addContact = useMutation({
    mutationFn: () =>
      unwrap(
        mbx.contacts.$post({
          param,
          json: { publicKey: contactKey, email: contactEmail.trim() || undefined },
        }),
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: contactsKey });
      setContactEmail("");
      setContactKey("");
      toast.success("Contact key added");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const removeContact = useMutation({
    mutationFn: (id: string) =>
      unwrap(mbx.contacts[":contactId"].$delete({ param: { ...param, contactId: id } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: contactsKey }),
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const setVerified = useMutation({
    mutationFn: ({ id, verified }: { id: string; verified: boolean }) =>
      unwrap(
        mbx.contacts[":contactId"].$patch({
          param: { ...param, contactId: id },
          json: { verified },
        }),
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: contactsKey }),
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidates via refreshSettings()
  const setAutoFetch = useMutation({
    mutationFn: (pgpAutoFetch: boolean) =>
      unwrap(mbx.settings.$patch({ param, json: { pgpAutoFetch } })),
    onSuccess: refreshSettings,
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const contacts = contactsData?.keys ?? [];

  return (
    <Region
      label="Encryption (PGP)"
      description="Sign and encrypt mail for this mailbox. Keys are held on the server — this protects mail in transit, not from the server itself."
    >
      <div className="space-y-4">
        <Field
          label="Mode"
          hint={
            configured
              ? PGP_MODES.find((m) => m.value === (s?.pgpMode ?? "off"))?.hint
              : "Generate or import a keypair below to enable signing or encryption."
          }
        >
          <Select
            items={PGP_MODES}
            value={s?.pgpMode ?? "off"}
            disabled={!configured || setMode.isPending || settingsLoading}
            onValueChange={(v) => setMode.mutate(v as PgpMode)}
          >
            <SelectTrigger aria-label="PGP mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PGP_MODES.map((m) => (
                <SelectItem key={m.value} value={m.value}>
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>

        {configured ? (
          <Field label="Mailbox key">
            <div className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-2.5 py-1.5">
              <code className="truncate text-[12px]">{s?.pgpFingerprint}</code>
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  if (
                    await confirm({
                      title: "Remove the mailbox PGP key?",
                      description:
                        "Signing and encryption turn off, and encrypted mail can no longer be decrypted.",
                      confirmLabel: "Remove",
                      destructive: true,
                    })
                  )
                    removeKey.mutate();
                }}
                disabled={removeKey.isPending}
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                Remove
              </Button>
            </div>
            {s?.pgpPublicKey && (
              <details className="text-[12px] text-muted-foreground">
                <summary className="cursor-pointer select-none">Public key</summary>
                <Textarea
                  readOnly
                  value={s.pgpPublicKey}
                  rows={6}
                  onFocus={(e) => e.currentTarget.select()}
                  className="mt-1.5 resize-y font-mono text-[10px] leading-tight"
                />
              </details>
            )}
          </Field>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                disabled={generate.isPending}
                onClick={() => generate.mutate()}
              >
                {generate.isPending ? "Generating…" : "Generate keypair"}
              </Button>
              <Button variant="outline" onClick={() => setShowImport((v) => !v)}>
                Import existing
              </Button>
            </div>
            {showImport && (
              <div className="space-y-2 rounded-md border bg-muted/30 p-3">
                <Textarea
                  value={importKey}
                  onChange={(e) => setImportKey(e.target.value)}
                  rows={5}
                  placeholder="-----BEGIN PGP PRIVATE KEY BLOCK-----"
                  className="resize-y bg-background font-mono text-[10px] leading-tight"
                />
                <Input
                  type="password"
                  value={importPass}
                  onChange={(e) => setImportPass(e.target.value)}
                  placeholder="Passphrase (if the key is protected)"
                />
                <div className="flex justify-end">
                  <Button
                    variant="primary"
                    disabled={!importKey.trim() || doImport.isPending}
                    onClick={() => doImport.mutate()}
                  >
                    {doImport.isPending ? "Importing…" : "Import key"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="flex items-start justify-between gap-3 border-t pt-4">
          <div className="min-w-0">
            <GroupLabel>Auto-discover keys (WKD)</GroupLabel>
            <p className="mt-1 text-[12px] leading-snug text-muted-foreground">
              Fetch a recipient's key from their provider when encrypting, and verify signed mail
              from senders you don't have a key for. Outbound lookups reveal who you email to their
              provider.
            </p>
          </div>
          <Switch
            checked={s?.pgpAutoFetch ?? true}
            disabled={setAutoFetch.isPending || settingsLoading}
            onCheckedChange={(v) => setAutoFetch.mutate(v)}
            aria-label="Auto-discover keys via WKD"
          />
        </div>

        <div className="space-y-2 border-t pt-4">
          <GroupLabel>Recipient keys</GroupLabel>
          <p className="text-[12px] leading-snug text-muted-foreground">
            Public keys of people you email. Needed to encrypt to them; captured automatically when
            a signed message includes one or via WKD.
          </p>
          {contacts.length > 0 && (
            <ul className="divide-y overflow-hidden rounded-md border">
              {contacts.map((k) => {
                const expired = k.expiresAt != null && new Date(k.expiresAt).getTime() < contactsAt;
                return (
                  <li key={k.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-[12px]">
                        <span className="truncate">{k.email}</span>
                        <Badge variant={k.verified ? "success" : "outline"} className="shrink-0">
                          {k.verified ? "Verified" : "Unverified"}
                        </Badge>
                        {expired && (
                          <Badge variant="destructive" className="shrink-0">
                            Expired
                          </Badge>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                        {shortFp(k.fingerprint)} · {k.source}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setVerified.mutate({ id: k.id, verified: !k.verified })}
                        disabled={setVerified.isPending}
                      >
                        {k.verified ? "Unverify" : "Mark verified"}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          if (await confirmDelete(`recipient key for ${k.email}`))
                            removeContact.mutate(k.id);
                        }}
                        disabled={removeContact.isPending}
                      >
                        Remove
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="space-y-2 rounded-md border bg-muted/30 p-3">
            <Input
              type="email"
              value={contactEmail}
              onChange={(e) => setContactEmail(e.target.value)}
              placeholder="Email (optional — taken from the key if blank)"
              className="bg-background"
            />
            <Textarea
              value={contactKey}
              onChange={(e) => setContactKey(e.target.value)}
              rows={4}
              placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----"
              className="resize-y bg-background font-mono text-[10px] leading-tight"
            />
            <div className="flex justify-end">
              <Button
                variant="primary"
                disabled={!contactKey.trim() || addContact.isPending}
                onClick={() => addContact.mutate()}
              >
                {addContact.isPending ? "Adding…" : "Add recipient key"}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </Region>
  );
}

function shortFp(fp: string): string {
  return fp.length > 16 ? `${fp.slice(0, 4)}…${fp.slice(-8)}`.toUpperCase() : fp.toUpperCase();
}
