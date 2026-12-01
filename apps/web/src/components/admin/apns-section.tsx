import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { Mono, Section } from "@/components/admin/shared.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useConfirm } from "@/components/ui/confirm.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Label } from "@/components/ui/label.tsx";
import { rpc, unwrap } from "@/lib/api.ts";

// The APNs token-signing key goes in once and never comes back out: the server
// only ever answers with the ids it was stored under.
export function ApnsSection() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const ids = useId();
  const { data: status } = useQuery({
    queryKey: ["admin-apns"],
    queryFn: () => unwrap(rpc.admin.apns.$get()),
  });
  const [keyP8, setKeyP8] = useState("");
  const [keyId, setKeyId] = useState("");
  const [teamId, setTeamId] = useState("");
  const [bundleId, setBundleId] = useState("");
  const [fileInput, setFileInput] = useState(0);

  const save = useMutation({
    mutationFn: () =>
      unwrap(
        rpc.admin.apns.$put({
          json: { keyP8, keyId: keyId.trim(), teamId: teamId.trim(), bundleId: bundleId.trim() },
        }),
      ),
    onSuccess: (res) => {
      qc.setQueryData(["admin-apns"], res);
      setKeyP8("");
      setKeyId("");
      setTeamId("");
      setBundleId("");
      setFileInput((n) => n + 1);
      toast.success("APNs key saved");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Couldn't save the key."),
  });

  const remove = useMutation({
    mutationFn: () => unwrap(rpc.admin.apns.$delete()),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-apns"] });
      toast.success("APNs key removed");
    },
    onError: (e: unknown) =>
      toast.error(e instanceof Error ? e.message : "Couldn't remove the key."),
  });

  const ready = Boolean(keyP8 && keyId.trim() && teamId.trim() && bundleId.trim());

  return (
    <Section
      title="iOS push (APNs)"
      description={
        <>
          The token-signing key (.p8) from your Apple Developer account lets the server alert the
          iOS app through Apple Push Notifications. Only message ids go through Apple; the app
          fetches the preview itself. Without a key the app falls back to checking for mail on its
          own.
        </>
      }
    >
      <p className="mb-3 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-muted-foreground">
        {status?.configured ? (
          <>
            <Check className="size-3.5 shrink-0 text-primary" />
            Configured — key <Mono>{status.keyId}</Mono>, team <Mono>{status.teamId}</Mono>, app{" "}
            <Mono>{status.bundleId}</Mono>
          </>
        ) : (
          "Not configured."
        )}
      </p>
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) save.mutate();
        }}
      >
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor={`${ids}-key`}>Signing key (.p8)</Label>
          <Input
            key={fileInput}
            id={`${ids}-key`}
            type="file"
            accept=".p8"
            className="pt-1"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void file.text().then(setKeyP8);
              else setKeyP8("");
            }}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${ids}-kid`}>Key ID</Label>
          <Input
            id={`${ids}-kid`}
            value={keyId}
            onChange={(e) => setKeyId(e.target.value)}
            placeholder="ABC123DEFG"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${ids}-team`}>Team ID</Label>
          <Input
            id={`${ids}-team`}
            value={teamId}
            onChange={(e) => setTeamId(e.target.value)}
            placeholder="DEF123GHIJ"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor={`${ids}-bundle`}>Bundle ID</Label>
          <Input
            id={`${ids}-bundle`}
            value={bundleId}
            onChange={(e) => setBundleId(e.target.value)}
            placeholder={status?.bundleId ?? "com.example.mail"}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="flex justify-end gap-2 sm:col-span-2">
          {status?.configured && (
            <Button
              type="button"
              variant="outline"
              disabled={remove.isPending}
              onClick={async () => {
                if (
                  await confirm({
                    title: "Remove the APNs key?",
                    description: "The iOS app stops getting push alerts from this server.",
                  })
                )
                  remove.mutate();
              }}
            >
              Remove
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={!ready || save.isPending}>
            {save.isPending ? "Checking…" : status?.configured ? "Replace" : "Save"}
          </Button>
        </div>
      </form>
    </Section>
  );
}
