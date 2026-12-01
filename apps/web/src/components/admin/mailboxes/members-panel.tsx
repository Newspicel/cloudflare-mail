import {
  ALL_PERMS,
  describe as describePerms,
  has,
  Perm,
  type PermBit,
} from "@cfmail/shared/permissions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Select } from "@/components/admin/shared.tsx";
import { optimisticOn } from "@/components/settings-ui.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useConfirmHelpers } from "@/components/ui/confirm.tsx";
import { type RpcData, rpc, unwrap } from "@/lib/api.ts";
import { InviteForm } from "./invite-form.tsx";
import { PermToggle } from "./perm-toggle.tsx";

type MembersData = RpcData<(typeof rpc.mailboxes)[":id"]["members"]["$get"]>;
type Member = MembersData["members"][number];

// Who the add list offers: nobody until the member list is in, then everyone
// but the owner and existing members.
export function addableUsers<U extends { id: string }>(users: U[], data?: MembersData): U[] {
  if (!data) return [];
  const taken = new Set<string | null>([data.ownerUserId, ...data.members.map((m) => m.userId)]);
  return users.filter((u) => !taken.has(u.id));
}

// A member keeps at least one permission; taking all access away is Remove.
export function isLastPerm(perms: number, bit: PermBit): boolean {
  return has(perms, bit) && (perms & ALL_PERMS & ~bit) === 0;
}

export function userPickerPlaceholder(loading: boolean, count: number): string {
  if (loading) return "Loading users…";
  return count === 0 ? "No users available" : "Select a user…";
}

export function MembersPanel({ mailboxId }: { mailboxId: string }) {
  const qc = useQueryClient();
  const { confirm } = useConfirmHelpers();
  const { data: membersData } = useQuery({
    queryKey: ["mailbox-members", mailboxId],
    queryFn: () => unwrap(rpc.mailboxes[":id"].members.$get({ param: { id: mailboxId } })),
  });
  const { data: invitesData } = useQuery({
    queryKey: ["mailbox-invites", mailboxId],
    queryFn: () => unwrap(rpc.mailboxes[":id"].invites.$get({ param: { id: mailboxId } })),
  });

  const { data: directoryData, isLoading: directoryLoading } = useQuery({
    queryKey: ["user-directory"],
    queryFn: () => unwrap(rpc.users.directory.$get()),
  });

  const [selectedUserId, setSelectedUserId] = useState("");
  const [read, setRead] = useState(true);
  const [write, setWrite] = useState(false);
  const [manage, setManage] = useState(false);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["mailbox-members", mailboxId] });
    qc.invalidateQueries({ queryKey: ["mailbox-invites", mailboxId] });
  };

  const candidates = addableUsers(directoryData?.users ?? [], membersData);
  const usersLoading = directoryLoading || !membersData;

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in local invalidate
  const addMember = useMutation({
    mutationFn: () =>
      unwrap(
        rpc.mailboxes[":id"].members.$post({
          param: { id: mailboxId },
          json: { mailboxId, userId: selectedUserId, read, write, manage },
        }),
      ),
    onSuccess: () => {
      setSelectedUserId("");
      setRead(true);
      setWrite(false);
      setManage(false);
      invalidate();
      toast.success("Member added");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in local invalidate
  const removeInvite = useMutation({
    mutationFn: (inviteId: string) =>
      unwrap(
        rpc.mailboxes[":id"].invites[":inviteId"].$delete({ param: { id: mailboxId, inviteId } }),
      ),
    onSuccess: invalidate,
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in optimisticOn
  const updatePerms = useMutation({
    mutationFn: ({ userId, perms }: { userId: string; perms: number }) =>
      unwrap(
        rpc.mailboxes[":id"].members.$post({
          param: { id: mailboxId },
          json: {
            mailboxId,
            userId,
            read: has(perms, Perm.READ),
            write: has(perms, Perm.WRITE),
            manage: has(perms, Perm.MANAGE),
          },
        }),
      ),
    ...optimisticOn(
      qc,
      ["mailbox-members", mailboxId],
      (old: { members: Member[] }, { userId, perms }: { userId: string; perms: number }) => ({
        ...old,
        members: old.members.map((m) => (m.userId === userId ? { ...m, perms } : m)),
      }),
    ),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in local invalidate
  const removeMember = useMutation({
    mutationFn: (userId: string) =>
      unwrap(rpc.mailboxes[":id"].members[":userId"].$delete({ param: { id: mailboxId, userId } })),
    onSuccess: invalidate,
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const toggle = (member: Member, bit: PermBit) => {
    const next = has(member.perms, bit) ? member.perms & ~bit : member.perms | bit;
    updatePerms.mutate({ userId: member.userId, perms: next });
  };

  return (
    <div className="mt-3 rounded-md border bg-muted/30 p-3">
      <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        Members
      </div>
      <ul className="mb-3 divide-y rounded-md border bg-card">
        {(membersData?.members ?? []).map((member) => (
          <li
            key={member.userId}
            className="flex items-center justify-between gap-3 px-3 py-2 text-[13px]"
          >
            <div className="min-w-0 flex-1 truncate">
              <div className="truncate font-medium">{member.email}</div>
              {member.name && (
                <div className="truncate text-[11px] text-muted-foreground">{member.name}</div>
              )}
            </div>
            <div className="flex items-center gap-3 text-[11px]">
              {(
                [
                  ["read", Perm.READ],
                  ["write", Perm.WRITE],
                  ["manage", Perm.MANAGE],
                ] as const
              ).map(([label, bit]) => (
                <PermToggle
                  key={label}
                  label={label}
                  checked={has(member.perms, bit)}
                  disabled={isLastPerm(member.perms, bit)}
                  title={
                    isLastPerm(member.perms, bit)
                      ? "A member needs at least one permission. Use Remove to take all access away."
                      : undefined
                  }
                  onChange={() => toggle(member, bit)}
                />
              ))}
              <Button
                variant="outline"
                size="sm"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Remove ${member.email}?`,
                      description: "They lose access to this mailbox immediately.",
                      confirmLabel: "Remove",
                      destructive: true,
                    })
                  )
                    removeMember.mutate(member.userId);
                }}
              >
                Remove
              </Button>
            </div>
          </li>
        ))}
        {membersData?.members.length === 0 &&
          (!invitesData || invitesData.invites.length === 0) && (
            <li className="px-3 py-4 text-center text-[11px] text-muted-foreground">
              No members yet.
            </li>
          )}
        {(invitesData?.invites ?? []).map((inv) => (
          <li
            key={inv.id}
            className="flex items-center justify-between gap-3 px-3 py-2 text-[13px]"
          >
            <div className="min-w-0 flex-1 truncate">
              <div className="truncate font-medium text-muted-foreground">
                {inv.email} <span className="text-[11px]">(pending)</span>
              </div>
              <div className="truncate text-[11px] text-muted-foreground">
                Invited {new Date(inv.createdAt).toLocaleString()} ·{" "}
                {describePerms(inv.perms).join(", ") || "no permissions"}
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={async () => {
                if (
                  await confirm({
                    title: `Revoke invite for ${inv.email}?`,
                    description: "The invite stops working immediately.",
                    confirmLabel: "Revoke",
                    destructive: true,
                  })
                )
                  removeInvite.mutate(inv.id);
              }}
            >
              Revoke
            </Button>
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={selectedUserId}
          onValueChange={setSelectedUserId}
          className="min-w-[200px] flex-1"
          disabled={usersLoading}
          ariaLabel="User"
          placeholder={userPickerPlaceholder(usersLoading, candidates.length)}
          options={candidates.map((u) => ({
            value: u.id,
            label: u.name ? `${u.name} (${u.email})` : u.email,
          }))}
        />
        <div className="flex items-center gap-2 text-[11px]">
          <PermToggle label="read" checked={read} onChange={() => setRead((v) => !v)} />
          <PermToggle label="write" checked={write} onChange={() => setWrite((v) => !v)} />
          <PermToggle label="manage" checked={manage} onChange={() => setManage((v) => !v)} />
        </div>
        <Button
          variant="primary"
          onClick={() => addMember.mutate()}
          disabled={!selectedUserId || !(read || write || manage) || addMember.isPending}
        >
          Add
        </Button>
      </div>

      <InviteForm mailboxId={mailboxId} onInvited={invalidate} />
    </div>
  );
}
