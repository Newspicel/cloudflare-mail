import {
  type QueryClient,
  type UseMutationOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { invalidateThreadChange, restoreSnapshot, snapshotMailboxThreads } from "./invalidate.ts";
import { keys } from "./query-keys.ts";

interface Config<V, R> {
  mailboxId: string;
  mutationFn: (vars: V) => Promise<R>;
  /**
   * Apply the optimistic change to the cached lists. When provided, the lists
   * are snapshotted first and restored automatically if the request fails;
   * omit it for fire-and-reconcile mutations.
   */
  optimistic?: (vars: V, qc: QueryClient) => void;
  /**
   * Further mailbox roots `optimistic` writes to, cancelled and snapshotted
   * with `mailboxId`'s: in All Mail a thread is also cached under its own mailbox.
   */
  alsoMailboxIds?: (vars: V) => string[];
  /** Extra thread id to invalidate on settle (the open detail view). */
  threadId?: string;
  /**
   * Side effect to run alongside the optimistic update, e.g. clear selection.
   * It runs in `onMutate`, so the re-render it triggers lands *before*
   * `mutationFn` — React Query swaps the fresh options into the in-flight
   * mutation. Whatever the request needs must therefore arrive in `vars`, never
   * off a closure this side effect just invalidated.
   */
  onApply?: (vars: V) => void;
  errorMessage?: string;
}

// The cancel → snapshot → mutate → restore-on-error → toast → settle dance,
// in one place so every thread mutation gets the same optimistic UX.
export function useThreadListMutation<V, R = unknown>(config: Config<V, R>) {
  return useMutation(threadListMutationOptions(useQueryClient(), config));
}

export function threadListMutationOptions<V, R>(
  qc: QueryClient,
  {
    mailboxId,
    mutationFn,
    optimistic,
    alsoMailboxIds,
    threadId,
    onApply,
    errorMessage = "Failed",
  }: Config<V, R>,
) {
  return {
    mutationFn,
    onMutate: async (vars: V) => {
      if (!optimistic) {
        onApply?.(vars);
        return {};
      }
      const roots = [...new Set([mailboxId, ...(alsoMailboxIds?.(vars) ?? [])])];
      await Promise.all(roots.map((id) => qc.cancelQueries({ queryKey: keys.threadsRoot(id) })));
      const snapshot = roots.flatMap((id) => snapshotMailboxThreads(qc, id));
      optimistic(vars, qc);
      onApply?.(vars);
      return { snapshot };
    },
    onError: (e: unknown, _vars, ctx) => {
      if (ctx?.snapshot) restoreSnapshot(qc, ctx.snapshot);
      toast.error(e instanceof Error ? e.message : errorMessage);
    },
    // Every list mutation (trash/spam/read/delete) moves threads or flips unread
    // state, so mailbox badges and folder membership are always in scope.
    onSettled: () =>
      invalidateThreadChange(qc, { mailboxId, threadId, counts: true, folders: true }),
  } satisfies UseMutationOptions<
    R,
    unknown,
    V,
    { snapshot?: ReturnType<typeof snapshotMailboxThreads> }
  >;
}
