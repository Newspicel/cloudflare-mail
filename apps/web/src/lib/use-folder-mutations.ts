import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { rpc, unwrap } from "./api.ts";
import {
  invalidateThreadChange,
  removeThreadsFromFolder,
  removeThreadsFromLists,
} from "./invalidate.ts";
import { ALL_MAILBOXES } from "./queries.ts";

interface FileInput {
  folderId: string;
  threadIds: string[];
  /** Every mailbox the threads belong to (in All Mail, possibly several). */
  mailboxIds: string[];
}

// File conversations into a custom folder (a "move"): optimistically drop them
// from the source mailbox lists; `invalidateThreadChange` reconciles the real
// counts and lists afterwards (also restoring on error).
export function useFileThread() {
  const qc = useQueryClient();
  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- onSettled invalidateThreadChange refreshes all affected lists/counts
  return useMutation({
    mutationFn: (v: FileInput) =>
      unwrap(
        rpc.folders[":id"].threads.$post({
          param: { id: v.folderId },
          json: { threadIds: v.threadIds },
        }),
      ),
    onMutate: (v) => {
      for (const id of new Set([...v.mailboxIds, ALL_MAILBOXES]))
        removeThreadsFromLists(qc, id, v.threadIds);
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed to move"),
    onSettled: (_d, _e, v) => {
      for (const mailboxId of v.mailboxIds)
        invalidateThreadChange(qc, { mailboxId, counts: true, folders: true });
    },
  });
}

// Remove a conversation from a folder, returning it to its mailbox views.
export function useUnfileThread() {
  const qc = useQueryClient();
  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- onSettled invalidateThreadChange refreshes all affected lists/counts
  return useMutation({
    mutationFn: (v: { folderId: string; threadId: string; mailboxId: string }) =>
      unwrap(
        rpc.folders[":id"].threads[":threadId"].$delete({
          param: { id: v.folderId, threadId: v.threadId },
        }),
      ),
    onMutate: (v) => removeThreadsFromFolder(qc, v.folderId, [v.threadId]),
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
    onSettled: (_d, _e, v) =>
      invalidateThreadChange(qc, {
        mailboxId: v.mailboxId,
        threadId: v.threadId,
        counts: true,
        folders: true,
      }),
  });
}
