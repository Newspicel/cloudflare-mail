import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { type RpcData, rpc, unwrap } from "@/lib/api.ts";
import { PermToggle } from "./perm-toggle.tsx";

type InviteResult = RpcData<(typeof rpc.mailboxes)[":id"]["invites"]["$post"]>;

export function inviteSaved(res: InviteResult): string {
  return res.status === "member"
    ? `${res.member.email} has an account and was added as a member.`
    : `Invite saved. ${res.invite.email} gets access once their account is created.`;
}

/** A refusal (already a member, yourself) is the server's own sentence, shown as given. */
export function inviteRefused(e: unknown): string {
  return e instanceof Error && e.message ? e.message : "Couldn't save the invite.";
}

// Invite by email: an address with an account becomes a member at once; any
// other waits for sign-up.
export function InviteForm({ mailboxId, onInvited }: { mailboxId: string; onInvited: () => void }) {
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRead, setInviteRead] = useState(true);
  const [inviteWrite, setInviteWrite] = useState(false);
  const [inviteManage, setInviteManage] = useState(false);

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in onInvited
  const invite = useMutation({
    mutationFn: () =>
      unwrap(
        rpc.mailboxes[":id"].invites.$post({
          param: { id: mailboxId },
          json: {
            email: inviteEmail.trim(),
            read: inviteRead,
            write: inviteWrite,
            manage: inviteManage,
          },
        }),
      ),
    onSuccess: (res) => {
      setInviteEmail("");
      setInviteRead(true);
      setInviteWrite(false);
      setInviteManage(false);
      onInvited();
      toast.success(inviteSaved(res));
    },
    onError: (e: unknown) => toast.error(inviteRefused(e)),
  });

  return (
    <>
      <div className="mt-4 mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        Invite by email
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (inviteEmail.trim()) invite.mutate();
        }}
      >
        <Input
          type="email"
          value={inviteEmail}
          onChange={(e) => setInviteEmail(e.target.value)}
          placeholder="name@example.com"
          aria-label="Email to invite"
          autoComplete="off"
          className="min-w-[200px] flex-1"
        />
        <div className="flex items-center gap-2 text-[11px]">
          <PermToggle label="read" checked={inviteRead} onChange={() => setInviteRead((v) => !v)} />
          <PermToggle
            label="write"
            checked={inviteWrite}
            onChange={() => setInviteWrite((v) => !v)}
          />
          <PermToggle
            label="manage"
            checked={inviteManage}
            onChange={() => setInviteManage((v) => !v)}
          />
        </div>
        <Button
          type="submit"
          variant="primary"
          disabled={
            !inviteEmail.trim() || !(inviteRead || inviteWrite || inviteManage) || invite.isPending
          }
        >
          Invite
        </Button>
      </form>
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        No email is sent. Someone without an account gets access as soon as their account is
        created.
      </p>
    </>
  );
}
