import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import {
  type AdminMailbox,
  type AdminUser,
  KindBadge,
  Select,
} from "@/components/admin/shared.tsx";
import { MailboxSettingsForm } from "@/components/mailbox-settings-form.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { rpc, unwrap } from "@/lib/api.ts";
import { MembersPanel } from "./members-panel.tsx";

export function AdminMailboxRow({
  mailbox: m,
  users,
  allMailboxes,
  manageable,
  invalidate,
}: {
  mailbox: AdminMailbox;
  users: Pick<AdminUser, "id" | "email">[];
  allMailboxes: AdminMailbox[];
  manageable: boolean;
  invalidate: () => void;
}) {
  const [migrateOpen, setMigrateOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [emptyOpen, setEmptyOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [newOwner, setNewOwner] = useState(() => m.ownerUserId);
  const [newType, setNewType] = useState(() => m.type);
  const [redirectTo, setRedirectTo] = useState("");

  // Only personal⇄group are interchangeable; temp/service have no type toggle.
  const canRetype = m.type === "personal" || m.type === "group";
  const ownerChanged = newOwner !== m.ownerUserId;
  const typeChanged = canRetype && newType !== m.type;

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in injected invalidate
  const migrate = useMutation({
    mutationFn: () =>
      unwrap(
        rpc.admin.mailboxes[":id"].$patch({
          param: { id: m.id },
          json: {
            ...(ownerChanged ? { ownerUserId: newOwner } : {}),
            // canRetype already restricts to personal⇄group; narrow for the wire type.
            ...(typeChanged && (newType === "personal" || newType === "group")
              ? { type: newType }
              : {}),
          },
        }),
      ),
    onSuccess: () => {
      setMigrateOpen(false);
      invalidate();
      toast.success(
        ownerChanged && typeChanged
          ? "Mailbox migrated"
          : typeChanged
            ? "Type changed"
            : "Owner changed",
      );
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in injected invalidate
  const remove = useMutation({
    mutationFn: () =>
      unwrap(
        rpc.admin.mailboxes[":id"].$delete({
          param: { id: m.id },
          json: redirectTo ? { redirectToMailboxId: redirectTo } : {},
        }),
      ),
    onSuccess: () => {
      setDeleteOpen(false);
      invalidate();
      toast.success(redirectTo ? "Mailbox deleted, redirect created" : "Mailbox deleted");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in injected invalidate
  const empty = useMutation({
    mutationFn: () => unwrap(rpc.admin.mailboxes[":id"].empty.$post({ param: { id: m.id } })),
    onSuccess: () => {
      setEmptyOpen(false);
      invalidate();
      toast.success("Mailbox emptied");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const redirectTargets = allMailboxes.filter(
    (x) => x.id !== m.id && x.type !== "temp" && x.type !== "service",
  );

  return (
    <li className="px-3 py-2.5 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium">{m.address}</span>
            <KindBadge kind={m.type} />
          </div>
          <div className="truncate text-[11px] text-muted-foreground">owner {m.ownerEmail}</div>
        </div>
        <div className="flex items-center gap-2">
          {manageable && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setMembersOpen((v) => !v);
                setMigrateOpen(false);
                setDeleteOpen(false);
                setSettingsOpen(false);
              }}
            >
              {membersOpen ? "Hide members" : "Members"}
            </Button>
          )}
          {m.type !== "temp" && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setSettingsOpen((v) => !v);
                setMigrateOpen(false);
                setDeleteOpen(false);
                setMembersOpen(false);
              }}
            >
              {settingsOpen ? "Hide settings" : "Settings"}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setNewOwner(m.ownerUserId);
              setNewType(m.type);
              setMigrateOpen((v) => !v);
              setDeleteOpen(false);
              setMembersOpen(false);
              setSettingsOpen(false);
            }}
          >
            Migrate
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => {
              setEmptyOpen(true);
              setMigrateOpen(false);
              setDeleteOpen(false);
              setMembersOpen(false);
              setSettingsOpen(false);
            }}
          >
            Empty
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => {
              setRedirectTo("");
              setDeleteOpen(true);
              setMigrateOpen(false);
              setMembersOpen(false);
              setSettingsOpen(false);
            }}
          >
            Delete
          </Button>
        </div>
      </div>

      {membersOpen && <MembersPanel mailboxId={m.id} />}

      {settingsOpen && (
        <div className="mt-3">
          <MailboxSettingsForm mailboxId={m.id} address={m.address} type={m.type} admin />
        </div>
      )}

      {migrateOpen && (
        <div className="mt-3 flex flex-col gap-2 rounded-md border bg-muted/30 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="w-16 text-[11px] text-muted-foreground">Owner</span>
            <Select
              value={newOwner}
              onValueChange={setNewOwner}
              className="flex-1"
              ariaLabel="Owner"
              options={users.map((u) => ({ value: u.id, label: u.email }))}
            />
          </div>
          {canRetype && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-16 text-[11px] text-muted-foreground">Type</span>
              <Select
                value={newType}
                onValueChange={(v) => setNewType(v as AdminMailbox["type"])}
                className="flex-1"
                ariaLabel="Type"
                options={[
                  { value: "personal", label: "personal" },
                  { value: "group", label: "group" },
                ]}
              />
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {typeChanged && newType === "personal"
                ? "Switching to personal removes shared members."
                : ""}
            </span>
            <Button
              variant="primary"
              onClick={() => migrate.mutate()}
              disabled={(!ownerChanged && !typeChanged) || migrate.isPending}
            >
              Migrate
            </Button>
          </div>
        </div>
      )}

      <Dialog open={emptyOpen} onOpenChange={setEmptyOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Empty {m.address}?</DialogTitle>
            <DialogDescription>
              Permanently deletes all threads, messages, and attachments in this mailbox. The
              mailbox itself is kept. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline">Cancel</Button>} />
            <Button variant="destructive" onClick={() => empty.mutate()} disabled={empty.isPending}>
              {empty.isPending ? "Emptying…" : "Empty mailbox"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {m.address}?</DialogTitle>
            <DialogDescription>
              Optionally keep receiving mail sent to this address by redirecting it to another
              mailbox. Otherwise the mailbox and its messages are removed permanently.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1 text-[11px]">
            <span className="text-muted-foreground">Redirect inbound mail</span>
            <Select
              ariaLabel="Redirect inbound mail"
              value={redirectTo}
              onValueChange={setRedirectTo}
              options={[
                { value: "", label: "No redirect — delete permanently" },
                ...redirectTargets.map((t) => ({ value: t.id, label: `→ ${t.address}` })),
              ]}
            />
          </div>
          <DialogFooter>
            <DialogClose render={<Button variant="outline">Cancel</Button>} />
            <Button
              variant="destructive"
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
            >
              {remove.isPending ? "Deleting…" : redirectTo ? "Delete + redirect" : "Delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}
