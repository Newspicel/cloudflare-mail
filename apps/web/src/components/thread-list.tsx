import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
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
  bulkActions,
  canMarkAllRead,
  listSearch,
  type MailView,
  type MessageLabel,
  mailboxesQuery,
  readOnlyMailboxIds,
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
import { MailboxThreadRow } from "./mailbox-thread-row.tsx";
import { MoveToFolderMenu } from "./move-to-folder-menu.tsx";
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
  const readOnlyIds = readOnlyMailboxIds(mailboxesData?.mailboxes);
  const offered = bulkActions(
    view,
    selectedMailboxIds.some((id) => readOnlyIds.has(id)),
    selectedMailboxIds.length,
  );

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
    optimistic: (_v, qc) => markListRead(qc, mailboxId, view, readOnlyIds),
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

  // Filing is personal, so read-only members get it too.
  const moveMenu = (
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
  );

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
              {offered.has("restore") && (
                <IconButton
                  icon={Inbox}
                  label="Restore"
                  size="icon-sm"
                  disabled={bulk.isPending}
                  onClick={() => bulkPatch({ trashed: false })}
                />
              )}
              {offered.has("purge") && (
                <IconButton
                  icon={Trash2}
                  label="Delete permanently"
                  size="icon-sm"
                  disabled={bulkDel.isPending}
                  onClick={deleteSelected}
                />
              )}
              {offered.has("read") && (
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
                </>
              )}
              {offered.has("labels") && (
                <BulkLabelsMenu
                  mailboxId={selectedMailboxIds[0]!}
                  threadIds={[...selected]}
                  size="icon-sm"
                />
              )}
              {offered.has("move") && moveMenu}
              {offered.has("notSpam") && (
                <IconButton
                  icon={Inbox}
                  label="Not spam"
                  size="icon-sm"
                  disabled={bulk.isPending}
                  onClick={() => bulkPatch({ spam: false })}
                />
              )}
              {offered.has("spam") && (
                <IconButton
                  icon={ShieldAlert}
                  label="Mark as spam"
                  size="icon-sm"
                  disabled={bulk.isPending}
                  onClick={() => bulkPatch({ spam: true })}
                />
              )}
              {offered.has("trash") && (
                <IconButton
                  icon={Trash2}
                  label="Trash"
                  size="icon-sm"
                  disabled={bulk.isPending}
                  onClick={() => bulkPatch({ trashed: true })}
                />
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
                {canMarkAllRead(mailboxId, mailboxesData?.mailboxes) && (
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
                  <MailboxThreadRow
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
