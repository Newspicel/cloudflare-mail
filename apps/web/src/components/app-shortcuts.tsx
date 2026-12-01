import { Flag, hasFlag } from "@cfmail/shared/flags";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { rpc, unwrap } from "@/lib/api.ts";
import { invalidateThreadChange } from "@/lib/invalidate.ts";
import {
  isReadOnly,
  listSearch,
  type MessageRow,
  mailboxesQuery,
  parseMailView,
  threadQuery,
} from "@/lib/queries.ts";
import { useKeyboardShortcuts } from "@/lib/shortcuts.ts";
import { useThreadFeed } from "@/lib/use-feeds.ts";
import { openCompose } from "./compose-dock.tsx";
import { ShortcutsDialog } from "./shortcuts-dialog.tsx";

const latest = (msgs: MessageRow[]) => msgs.at(-1);
// Only live inbound mail counts toward unread (same pick as MessageView's button).
const latestInbound = (msgs: MessageRow[]) =>
  msgs.findLast((m) => m.direction === "in" && !hasFlag(m.flags, Flag.TRASH));

export function AppShortcuts() {
  const params = useParams({ strict: false }) as {
    mailboxId?: string;
    threadId?: string;
    folderId?: string;
  };
  const { mailboxId, threadId, folderId } = params;
  const search = useSearch({ strict: false }) as { view?: unknown; unread?: unknown };
  const view = parseMailView(search.view);
  const unread = search.unread === true;
  const listTo = listSearch(view, unread);
  const nav = useNavigate();
  const qc = useQueryClient();
  const [helpOpen, setHelpOpen] = useState(false);

  // Drafts is its own list; the thread feed has no such view.
  const feed = useThreadFeed(mailboxId ?? "", view, view !== "drafts", unread);

  // Folder routes carry no mailboxId: the open thread knows its own.
  const threadMailbox = (id: string) =>
    mailboxId ?? qc.getQueryData(threadQuery(id).queryKey)?.thread.mailboxId;
  // Not threadMailbox: on All the param is the sentinel, not the thread's mailbox.
  const readOnly = (id: string) => {
    const mb = qc.getQueryData(threadQuery(id).queryKey)?.thread.mailboxId ?? mailboxId;
    return isReadOnly(qc.getQueryData(mailboxesQuery.queryKey)?.mailboxes.find((m) => m.id === mb));
  };

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- onSuccess refreshes via invalidateThreadChange
  const setThreadState = useMutation({
    mutationFn: (input: { id: string; patch: { trashed?: boolean; spam?: boolean } }) =>
      unwrap(rpc.threads[":id"].$patch({ param: { id: input.id }, json: input.patch })),
    onSuccess: (_data, { id }) => {
      const mb = threadMailbox(id);
      if (mb)
        invalidateThreadChange(qc, { mailboxId: mb, threadId: id, counts: true, folders: true });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const moveThread = (
    patch: { trashed?: boolean; spam?: boolean },
    label: string,
    undo: typeof patch,
  ) => {
    if (!threadId) return;
    const id = threadId;
    setThreadState.mutate(
      { id, patch },
      {
        onSuccess: () => {
          toast.success(label, {
            action: { label: "Undo", onClick: () => setThreadState.mutate({ id, patch: undo }) },
          });
        },
      },
    );
    if (folderId) nav({ to: "/app/folder/$folderId", params: { folderId } });
    else if (mailboxId) nav({ to: "/app/m/$mailboxId", params: { mailboxId }, search: listTo });
  };

  const navigateThread = (delta: number) => {
    if (!mailboxId || view === "drafts") return;
    const threads = feed.items;
    if (threads.length === 0) return;
    const idx = threadId ? threads.findIndex((t) => t.id === threadId) : -1;
    const nextIdx =
      idx === -1
        ? delta > 0
          ? 0
          : threads.length - 1
        : Math.min(Math.max(idx + delta, 0), threads.length - 1);
    const target = threads[nextIdx];
    if (!target) return;
    nav({
      to: "/app/m/$mailboxId/t/$threadId",
      params: { mailboxId, threadId: target.id },
      search: listTo,
    });
  };

  const withMessage = async (
    pick: (msgs: MessageRow[]) => MessageRow | undefined,
    fn: (msg: MessageRow, threadId: string) => void,
  ) => {
    if (!threadId) return;
    const id = threadId;
    const data = await qc.ensureQueryData(threadQuery(id));
    const msg = pick(data?.messages ?? []);
    if (msg) fn(msg, id);
  };

  useKeyboardShortcuts((e) => {
    if (e.key === "?") {
      e.preventDefault();
      setHelpOpen((v) => !v);
      return;
    }
    if (e.key === "/") {
      const input = document.querySelector<HTMLInputElement>('input[aria-label="Search mail"]');
      if (input) {
        e.preventDefault();
        input.focus();
      }
      return;
    }
    if (e.key === "j") {
      e.preventDefault();
      navigateThread(1);
      return;
    }
    if (e.key === "k") {
      e.preventDefault();
      navigateThread(-1);
      return;
    }
    if (e.key === "c") {
      e.preventDefault();
      openCompose();
      return;
    }
    if (!threadId) return;
    const canWrite = !readOnly(threadId);
    if (e.key === "r" && canWrite) {
      e.preventDefault();
      void withMessage(latest, (last) => openCompose({ replyToMessage: last }));
      return;
    }
    if (e.key === "f" && canWrite) {
      e.preventDefault();
      void withMessage(latest, (last) => openCompose({ forwardMessage: last }));
      return;
    }
    if (e.key === "s" && canWrite) {
      e.preventDefault();
      void withMessage(latest, (last, id) =>
        unwrap(
          rpc.messages[":id"].$patch({
            param: { id: last.id },
            json: { starred: !hasFlag(last.flags, Flag.STARRED) },
          }),
        ).then(() => {
          const mb = threadMailbox(id);
          if (mb)
            invalidateThreadChange(qc, { mailboxId: mb, threadId: id, folders: Boolean(folderId) });
        }),
      );
      return;
    }
    if (e.key === "u" && canWrite) {
      e.preventDefault();
      void withMessage(latestInbound, (msg, id) =>
        unwrap(rpc.messages[":id"].$patch({ param: { id: msg.id }, json: { seen: false } })).then(
          () => {
            const mb = threadMailbox(id);
            if (mb)
              invalidateThreadChange(qc, {
                mailboxId: mb,
                threadId: id,
                counts: true,
                folders: true,
              });
          },
        ),
      );
      return;
    }
    if (e.key === "!" && view !== "spam" && canWrite) {
      e.preventDefault();
      moveThread({ spam: true }, "Marked as spam", { spam: false });
      return;
    }
    if (e.key === "!" && view === "spam" && canWrite) {
      e.preventDefault();
      moveThread({ spam: false }, "Moved to Inbox", { spam: true });
      return;
    }
    if (e.key === "#" && canWrite) {
      e.preventDefault();
      moveThread({ trashed: true }, "Moved to Trash", { trashed: false });
      return;
    }
  });

  return <ShortcutsDialog open={helpOpen} onClose={() => setHelpOpen(false)} />;
}
