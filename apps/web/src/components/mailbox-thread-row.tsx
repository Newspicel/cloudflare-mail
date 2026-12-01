import { ArchiveRestore, Mail, MailOpen, ShieldAlert, Trash2 } from "lucide-react";
import { type CSSProperties, useState } from "react";
import { toast } from "sonner";
import { rpc, unwrap } from "@/lib/api.ts";
import { patchThreadsInLists, removeThreadsFromLists } from "@/lib/invalidate.ts";
import type { MailView, MessageLabel, ThreadRow } from "@/lib/queries.ts";
import { useThreadListMutation } from "@/lib/thread-mutations.ts";
import { ThreadActionSheet } from "./thread-action-sheet.tsx";
import {
  FolderSubmenu,
  LabelsSubmenu,
  ReminderSubmenu,
  type RowAction,
  RowContextMenu,
} from "./thread-context-menu.tsx";
import { type RowSwipe, ThreadRowView } from "./thread-row.tsx";
import { useConfirmHelpers } from "./ui/confirm.tsx";
import { IconButton } from "./ui/icon-button.tsx";

// A mailbox list row with its own thread actions: hover cluster, swipe,
// long-press sheet and right-click menu. Read-only rows only file and remind.
export function MailboxThreadRow({
  mailboxId,
  view,
  unread: unreadOnly,
  thread,
  labels,
  active,
  selected,
  selecting,
  readOnly,
  onToggleSelect,
  onRequestSelect,
  rowRef,
  remeasure,
  style,
  dataIndex,
}: {
  mailboxId: string;
  view: MailView;
  unread: boolean;
  thread: ThreadRow;
  labels?: MessageLabel[];
  active: boolean;
  selected: boolean;
  selecting: boolean;
  readOnly: boolean;
  onToggleSelect: () => void;
  onRequestSelect: () => void;
  rowRef: (el: HTMLLIElement | null) => void;
  remeasure: (index: number, el: HTMLLIElement) => void;
  style: CSSProperties;
  dataIndex: number;
}) {
  const unread = thread.unreadCount > 0;
  const { confirmDelete } = useConfirmHelpers();
  const [sheetOpen, setSheetOpen] = useState(false);
  const roots = new Set([mailboxId, thread.mailboxId]);

  const patch = useThreadListMutation<{ trashed?: boolean; read?: boolean; spam?: boolean }>({
    mailboxId,
    threadId: thread.id,
    mutationFn: (body) =>
      unwrap(rpc.threads[":id"].$patch({ param: { id: thread.id }, json: body })),
    alsoMailboxIds: () => [thread.mailboxId],
    optimistic: (body, qc) => {
      for (const root of roots) {
        if (body.trashed !== undefined || body.spam !== undefined)
          removeThreadsFromLists(qc, root, [thread.id]);
        else if (body.read !== undefined)
          patchThreadsInLists(qc, root, [thread.id], { unreadCount: body.read ? 0 : 1 });
      }
    },
  });

  const del = useThreadListMutation<void>({
    mailboxId,
    threadId: thread.id,
    mutationFn: () => unwrap(rpc.threads[":id"].$delete({ param: { id: thread.id } })),
    alsoMailboxIds: () => [thread.mailboxId],
    optimistic: (_v, qc) => {
      for (const root of roots) removeThreadsFromLists(qc, root, [thread.id]);
    },
  });

  async function remove() {
    if (await confirmDelete("this conversation")) del.mutate();
  }

  // Swipe-to-trash is reversible, so confirm-free: offer an Undo toast instead,
  // once the server agrees. Awaited, not an onSuccess: the optimistic removal
  // unmounts this row, which drops per-call callbacks.
  function trashWithUndo() {
    patch
      .mutateAsync({ trashed: true })
      .then(() =>
        toast.success("Moved to Trash", {
          action: { label: "Undo", onClick: () => patch.mutate({ trashed: false }) },
        }),
      )
      .catch(() => {});
  }

  // Touch gestures (mailbox lists only). Suspended while multi-selecting so a
  // swipe can't fight the selection bar.
  const swipe: RowSwipe | undefined =
    selecting || readOnly
      ? undefined
      : {
          onLongPress: () => setSheetOpen(true),
          right:
            view === "trash"
              ? thread.trashed
                ? {
                    icon: ArchiveRestore,
                    label: "Restore",
                    className: "bg-emerald-600",
                    onCommit: () => patch.mutate({ trashed: false }),
                  }
                : undefined
              : {
                  icon: unread ? MailOpen : Mail,
                  label: unread ? "Mark read" : "Mark unread",
                  className: "bg-sky-600",
                  onCommit: () => patch.mutate({ read: unread }),
                },
          left:
            view === "trash"
              ? thread.trashed
                ? { icon: Trash2, label: "Delete", className: "bg-destructive", onCommit: remove }
                : undefined
              : {
                  icon: Trash2,
                  label: "Trash",
                  className: "bg-destructive",
                  onCommit: trashWithUndo,
                },
        };

  // Right-click actions mirror the hover cluster + long-press sheet.
  const menuActions: RowAction[] = [];
  if (!readOnly) {
    menuActions.push({
      icon: unread ? MailOpen : Mail,
      label: unread ? "Mark as read" : "Mark as unread",
      onClick: () => patch.mutate({ read: unread }),
    });
    if (view === "trash") {
      if (thread.trashed) {
        menuActions.push({
          icon: ArchiveRestore,
          label: "Restore",
          onClick: () => patch.mutate({ trashed: false }),
        });
        menuActions.push({
          icon: Trash2,
          label: "Delete permanently",
          variant: "destructive",
          separatorBefore: true,
          onClick: remove,
        });
      }
    } else {
      menuActions.push({
        icon: ShieldAlert,
        label: view === "spam" ? "Not spam" : "Mark as spam",
        onClick: () => patch.mutate({ spam: view !== "spam" }),
      });
      menuActions.push({
        icon: Trash2,
        label: "Trash",
        variant: "destructive",
        separatorBefore: true,
        onClick: trashWithUndo,
      });
    }
  }

  return (
    <>
      {!readOnly && (
        <ThreadActionSheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          thread={thread}
          view={view}
          onToggleRead={() => patch.mutate({ read: unread })}
          onTrash={trashWithUndo}
          onRestore={() => patch.mutate({ trashed: false })}
          onDelete={remove}
          onSpam={(spam) => patch.mutate({ spam })}
          onSelect={onRequestSelect}
        />
      )}
      <RowContextMenu
        leading={
          view === "trash" ? undefined : (
            <>
              {!readOnly && (
                <LabelsSubmenu
                  mailboxId={thread.mailboxId}
                  threadId={thread.id}
                  applied={new Set((labels ?? []).map((l) => l.id))}
                />
              )}
              <FolderSubmenu mailboxId={thread.mailboxId} threadId={thread.id} />
              <ReminderSubmenu mailboxId={thread.mailboxId} threadId={thread.id} />
            </>
          )
        }
        actions={menuActions}
      >
        <ThreadRowView
          swipe={swipe}
          thread={thread}
          link={{ kind: "mailbox", mailboxId, view, unread: unreadOnly }}
          active={active}
          selected={selected}
          labels={labels}
          rowRef={rowRef}
          remeasure={remeasure}
          style={style}
          dataIndex={dataIndex}
          select={{ selecting, onToggle: onToggleSelect }}
          actions={
            selecting || readOnly ? undefined : (
              <>
                <IconButton
                  icon={unread ? MailOpen : Mail}
                  label={unread ? "Mark as read" : "Mark as unread"}
                  size="icon-sm"
                  className="h-6 w-6 hover:text-foreground"
                  disabled={patch.isPending}
                  onClick={() => patch.mutate({ read: unread })}
                />
                {view === "trash" ? (
                  // Whole-thread restore/delete only apply when the thread itself is
                  // trashed. A thread surfaced here only for an individually-deleted
                  // message is managed inside the thread (per-message restore/delete),
                  // so the destructive whole-thread shortcuts are withheld.
                  thread.trashed ? (
                    <>
                      <IconButton
                        icon={ArchiveRestore}
                        label="Restore"
                        size="icon-sm"
                        className="h-6 w-6 hover:text-foreground"
                        disabled={patch.isPending}
                        onClick={() => patch.mutate({ trashed: false })}
                      />
                      <IconButton
                        icon={Trash2}
                        label="Delete permanently"
                        size="icon-sm"
                        className="h-6 w-6 hover:text-foreground"
                        disabled={del.isPending}
                        onClick={remove}
                      />
                    </>
                  ) : null
                ) : (
                  <IconButton
                    icon={Trash2}
                    label="Trash"
                    size="icon-sm"
                    className="h-6 w-6 hover:text-foreground"
                    disabled={patch.isPending}
                    onClick={trashWithUndo}
                  />
                )}
              </>
            )
          }
        />
      </RowContextMenu>
    </>
  );
}
