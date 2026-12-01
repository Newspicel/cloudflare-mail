import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArchiveRestore,
  EllipsisVertical,
  Inbox,
  ListFilter,
  Loader2,
  Mail,
  MailOpen,
  ShieldAlert,
  Timer,
  Trash2,
  X,
} from "lucide-react";
import { type CSSProperties, useRef, useState } from "react";
import { toast } from "sonner";
import { rpc, unwrap } from "@/lib/api.ts";
import { cn } from "@/lib/cn.ts";
import { markListRead, patchThreadsInLists, removeThreadsFromLists } from "@/lib/invalidate.ts";
import {
  ALL_MAILBOXES,
  isReadOnly,
  listSearch,
  type MailView,
  type MessageLabel,
  mailboxesQuery,
  type ThreadRow,
  threadLabelsQuery,
} from "@/lib/queries.ts";
import { keys } from "@/lib/query-keys.ts";
import { useThreadListMutation } from "@/lib/thread-mutations.ts";
import { formatRemaining, useNow } from "@/lib/time.ts";
import { useListVirtualizer, visibleBlock } from "@/lib/use-list-virtualizer.ts";
import { usePullToRefresh } from "@/lib/use-pull-to-refresh.ts";
import { FOLDER_META, MailListHeader } from "./folder-tabs.tsx";
import { BulkLabelsMenu } from "./labels-menu.tsx";
import { MoveToFolderMenu } from "./move-to-folder-menu.tsx";
import { ThreadActionSheet } from "./thread-action-sheet.tsx";
import {
  FolderSubmenu,
  LabelsSubmenu,
  ReminderSubmenu,
  type RowAction,
  RowContextMenu,
} from "./thread-context-menu.tsx";
import { type RowSwipe, ThreadRowView } from "./thread-row.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirmHelpers } from "./ui/confirm.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Tooltip, TooltipProvider } from "./ui/tooltip.tsx";
import { EmptyState, ThreadListSkeleton } from "./ui.tsx";

interface Props {
  mailboxId: string;
  view: MailView;
  /** Unread-only filter (a search param, so it survives reloads and thread opens). */
  unread?: boolean;
  threads: ThreadRow[];
  loading?: boolean;
  selectedThreadId?: string;
  expiresAt?: string | null;
  hasMore?: boolean;
  loadingMore?: boolean;
  loadMore?: () => void;
}

export function ThreadList({
  mailboxId,
  view,
  unread = false,
  threads,
  loading,
  selectedThreadId,
  expiresAt,
  hasMore = false,
  loadingMore = false,
  loadMore,
}: Props) {
  const meta = FOLDER_META[view];
  const { confirmDelete } = useConfirmHelpers();
  const queryClient = useQueryClient();
  const nav = useNavigate();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selecting = selected.size > 0;

  // Flip the filter in place: stay on the open thread when there is one.
  const setUnread = (next: boolean) => {
    const search = listSearch(view, next);
    if (selectedThreadId) {
      nav({
        to: "/app/m/$mailboxId/t/$threadId",
        params: { mailboxId, threadId: selectedThreadId },
        search,
      });
    } else {
      nav({ to: "/app/m/$mailboxId", params: { mailboxId }, search });
    }
  };

  const scrollRef = useRef<HTMLDivElement>(null);
  const onRefresh = () => queryClient.invalidateQueries({ queryKey: keys.threadsRoot(mailboxId) });
  const ready = !loading && threads.length > 0;
  const pull = usePullToRefresh(scrollRef, onRefresh, ready);
  const virtualizer = useListVirtualizer(scrollRef, threads.length, {
    infinite: { hasMore, loadingMore, loadMore: () => loadMore?.() },
    cacheKey: `m:${mailboxId}:${view}${unread ? ":unread" : ""}`,
  });
  const vItems = virtualizer.getVirtualItems();
  const remeasure = (i: number, el: HTMLLIElement) => virtualizer.resizeItem(i, el.offsetHeight);

  // Labels only for the on-screen block — bounds the request and keeps its key
  // stable while scrolling within the block.
  const [from, to] = visibleBlock(vItems, threads.length);
  const visibleIds = threads.slice(from, to).map((t) => t.id);
  const { data: labelsData } = useQuery(threadLabelsQuery(visibleIds));
  const labelsByThread: Record<string, MessageLabel[]> | undefined = labelsData?.labels;

  // The real mailboxes behind `ids`. In All Mail every row has its own, and
  // that mailbox caches the thread too, so optimistic edits must reach both.
  const mailboxesOf = (ids: Iterable<string>) => {
    if (mailboxId !== ALL_MAILBOXES) return [mailboxId];
    const want = new Set(ids);
    return [...new Set(threads.flatMap((t) => (want.has(t.id) ? [t.mailboxId] : [])))];
  };
  const listRoots = (ids: string[]) => new Set([mailboxId, ...mailboxesOf(ids)]);
  const selectedMailboxIds = mailboxesOf(selected);

  // Read-only members get no shared-state actions the server would refuse.
  const { data: mailboxesData } = useQuery(mailboxesQuery);
  const readOnlyIds = new Set(
    (mailboxesData?.mailboxes ?? []).filter((m) => isReadOnly(m)).map((m) => m.id),
  );
  const selectionReadOnly = selectedMailboxIds.some((id) => readOnlyIds.has(id));

  // Every bulk action takes its ids as mutation *variables*, never off the
  // `selected` closure: clearing the selection re-renders this component, and
  // React Query hands the in-flight mutation the fresh `mutationFn` before it
  // runs — one that would see an already-emptied set and send nothing.
  const bulk = useThreadListMutation<{
    ids: string[];
    patch: { trashed?: boolean; spam?: boolean };
  }>({
    mailboxId,
    mutationFn: ({ ids, patch }) =>
      Promise.all(
        ids.map((id) => unwrap(rpc.threads[":id"].$patch({ param: { id }, json: patch }))),
      ),
    alsoMailboxIds: ({ ids }) => mailboxesOf(ids),
    optimistic: ({ ids }, qc) => {
      for (const root of listRoots(ids)) removeThreadsFromLists(qc, root, ids);
    },
    onApply: () => setSelected(new Set()),
  });
  const bulkPatch = (patch: { trashed?: boolean; spam?: boolean }) =>
    bulk.mutate({ ids: [...selected], patch });

  const bulkRead = useThreadListMutation<{ ids: string[]; read: boolean }>({
    mailboxId,
    mutationFn: ({ ids, read }) =>
      Promise.all(
        ids.map((id) => unwrap(rpc.threads[":id"].$patch({ param: { id }, json: { read } }))),
      ),
    alsoMailboxIds: ({ ids }) => mailboxesOf(ids),
    optimistic: ({ ids, read }, qc) => {
      for (const root of listRoots(ids))
        patchThreadsInLists(qc, root, ids, { unreadCount: read ? 0 : 1 });
    },
  });
  const bulkSetRead = (read: boolean) => bulkRead.mutate({ ids: [...selected], read });

  const bulkDel = useThreadListMutation<string[]>({
    mailboxId,
    mutationFn: (ids) =>
      Promise.all(ids.map((id) => unwrap(rpc.threads[":id"].$delete({ param: { id } })))),
    alsoMailboxIds: (ids) => mailboxesOf(ids),
    optimistic: (ids, qc) => {
      for (const root of listRoots(ids)) removeThreadsFromLists(qc, root, ids);
    },
    onApply: () => setSelected(new Set()),
  });

  // Whole-view "mark all as read": one server call scoped like the list itself.
  const readAll = useThreadListMutation<void, { threads: number }>({
    mailboxId,
    mutationFn: () => unwrap(rpc.threads["read-all"].$post({ json: { mailboxId, view } })),
    optimistic: (_v, qc) => markListRead(qc, mailboxId, view),
  });

  function markAllRead() {
    readAll.mutate(undefined, {
      onSuccess: ({ threads: n }) =>
        toast.success(
          n === 0
            ? "Nothing unread"
            : `Marked ${n} ${n === 1 ? "conversation" : "conversations"} as read`,
        ),
    });
  }

  async function deleteSelected() {
    // Only whole-thread-trashed threads can be bulk-purged. Threads surfaced in
    // Trash solely for an individually-deleted message are skipped — deleting the
    // whole thread would take its live messages with it; purge those from inside.
    const wholeTrashed = new Set(threads.flatMap((t) => (t.trashed ? [t.id] : [])));
    const ids = [...selected].filter((id) => wholeTrashed.has(id));
    if (ids.length === 0) {
      toast.message("Open the conversation to delete its message permanently.");
      return;
    }
    const subject = ids.length === 1 ? "this conversation" : `${ids.length} conversations`;
    if (!(await confirmDelete(subject))) return;
    bulkDel.mutate(ids);
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <TooltipProvider delay={400}>
      <div className="flex h-full flex-col bg-card">
        {selecting ? (
          <div className="flex h-11 shrink-0 items-center gap-1 border-b bg-accent/50 px-2">
            <IconButton
              icon={X}
              label="Clear selection"
              size="icon-sm"
              onClick={() => setSelected(new Set())}
            />
            <span className="font-medium text-[12px]">{selected.size} selected</span>
            <div className="ml-auto flex items-center gap-0.5">
              {selectionReadOnly ? null : view === "trash" ? (
                <>
                  <IconButton
                    icon={Inbox}
                    label="Restore"
                    size="icon-sm"
                    disabled={bulk.isPending}
                    onClick={() => bulkPatch({ trashed: false })}
                  />
                  <IconButton
                    icon={Trash2}
                    label="Delete permanently"
                    size="icon-sm"
                    disabled={bulkDel.isPending}
                    onClick={deleteSelected}
                  />
                </>
              ) : (
                <>
                  <IconButton
                    icon={MailOpen}
                    label="Mark as read"
                    size="icon-sm"
                    disabled={bulkRead.isPending}
                    onClick={() => bulkSetRead(true)}
                  />
                  <IconButton
                    icon={Mail}
                    label="Mark as unread"
                    size="icon-sm"
                    disabled={bulkRead.isPending}
                    onClick={() => bulkSetRead(false)}
                  />
                  {/* Labels belong to one mailbox: offer them only when the selection does. */}
                  {selectedMailboxIds.length === 1 && (
                    <BulkLabelsMenu
                      mailboxId={selectedMailboxIds[0]!}
                      threadIds={[...selected]}
                      size="icon-sm"
                    />
                  )}
                  <MoveToFolderMenu
                    mailboxId={mailboxId}
                    mailboxIds={selectedMailboxIds}
                    threadIds={[...selected]}
                    size="icon-sm"
                    onMoved={(folderName) => {
                      toast.success(`Moved to ${folderName}`);
                      setSelected(new Set());
                    }}
                  />
                  {view === "spam" ? (
                    <IconButton
                      icon={Inbox}
                      label="Not spam"
                      size="icon-sm"
                      disabled={bulk.isPending}
                      onClick={() => bulkPatch({ spam: false })}
                    />
                  ) : (
                    <IconButton
                      icon={ShieldAlert}
                      label="Mark as spam"
                      size="icon-sm"
                      disabled={bulk.isPending}
                      onClick={() => bulkPatch({ spam: true })}
                    />
                  )}
                  <IconButton
                    icon={Trash2}
                    label="Trash"
                    size="icon-sm"
                    disabled={bulk.isPending}
                    onClick={() => bulkPatch({ trashed: true })}
                  />
                </>
              )}
            </div>
          </div>
        ) : (
          <MailListHeader
            mailboxId={mailboxId}
            view={view}
            unread={unread}
            actions={
              <>
                <Tooltip label={unread ? "Show all conversations" : "Show unread only"}>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Unread only"
                    aria-pressed={unread}
                    className={cn(
                      unread && "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary",
                    )}
                    onClick={() => setUnread(!unread)}
                  >
                    <ListFilter />
                  </Button>
                </Tooltip>
                {!readOnlyIds.has(mailboxId) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={<IconButton icon={EllipsisVertical} label="More" size="icon-sm" />}
                    />
                    <DropdownMenuContent>
                      <DropdownMenuItem disabled={readAll.isPending} onClick={markAllRead}>
                        <MailOpen /> Mark all in {meta.label} as read
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </>
            }
          />
        )}
        {expiresAt && <ExpiryBanner expiresAt={expiresAt} />}
        {loading ? (
          <ThreadListSkeleton />
        ) : threads.length === 0 ? (
          unread ? (
            <EmptyState
              icon={MailOpen}
              title="No unread conversations."
              className="m-auto"
              action={
                <Button variant="outline" size="sm" onClick={() => setUnread(false)}>
                  Show all
                </Button>
              }
            />
          ) : (
            <EmptyState icon={meta.icon} title={meta.empty} className="m-auto" />
          )
        ) : (
          <div ref={scrollRef} className="relative flex-1 overflow-y-auto">
            {(pull.distance > 0 || pull.refreshing) && (
              <div
                className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center"
                style={{ transform: `translateY(${Math.max(pull.distance - 28, 4)}px)` }}
              >
                <span className="flex h-7 w-7 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-sm">
                  <Loader2
                    className={cn(
                      "h-4 w-4",
                      pull.refreshing ? "animate-spin" : "transition-transform",
                    )}
                    style={
                      pull.refreshing ? undefined : { transform: `rotate(${pull.distance * 3}deg)` }
                    }
                  />
                </span>
              </div>
            )}
            <ul className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
              {vItems.map((vi) => {
                const t = threads[vi.index]!;
                return (
                  <ThreadRowItem
                    key={t.id}
                    rowRef={virtualizer.measureElement}
                    remeasure={remeasure}
                    dataIndex={vi.index}
                    style={rowStyle(vi.start)}
                    mailboxId={mailboxId}
                    view={view}
                    unread={unread}
                    thread={t}
                    labels={labelsByThread?.[t.id]}
                    active={t.id === selectedThreadId}
                    selected={selected.has(t.id)}
                    selecting={selecting}
                    readOnly={readOnlyIds.has(t.mailboxId)}
                    onToggleSelect={() => toggle(t.id)}
                    onRequestSelect={() => setSelected(new Set([t.id]))}
                  />
                );
              })}
            </ul>
            {loadingMore && (
              <div className="py-3 text-center text-[11px] text-muted-foreground">
                Loading more…
              </div>
            )}
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}

// Absolute placement for a virtualized row at `start` px down the spacer.
function rowStyle(start: number): CSSProperties {
  return {
    position: "absolute",
    top: 0,
    left: 0,
    width: "100%",
    transform: `translateY(${start}px)`,
  };
}

function ThreadRowItem({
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

function ExpiryBanner({ expiresAt }: { expiresAt: string }) {
  useNow(60_000);
  const remaining = formatRemaining(expiresAt);
  if (!remaining) return null;
  const expired = remaining === "expired";
  return (
    <div
      className={cn(
        "flex items-center gap-2 border-b px-4 py-1.5 text-[11px]",
        expired ? "bg-destructive/10 text-destructive" : "bg-warning/15 text-warning-foreground",
      )}
      title={`Expires ${new Date(expiresAt).toLocaleString()}`}
    >
      <Timer className="h-3 w-3" />
      <span>{expired ? "Mailbox expired" : `Temp mailbox · expires in ${remaining}`}</span>
    </div>
  );
}
