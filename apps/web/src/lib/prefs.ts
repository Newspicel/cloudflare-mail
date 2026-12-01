import { parseUserPrefs, type UserPrefs } from "@cfmail/shared";
import {
  type QueryClient,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { rpc, unwrap } from "./api.ts";
import { type MeUser, meQuery } from "./queries.ts";
import { type DateTimeFmt, resolveDateTimeFmt } from "./time.ts";

type MeData = { user: MeUser | null };

const PREFS_MUTATION = ["user-prefs"] as const;

function cachedPrefs(qc: QueryClient): UserPrefs {
  return parseUserPrefs(qc.getQueryData<MeData>(meQuery.queryKey)?.user?.preferences);
}

function writeCachedPrefs(qc: QueryClient, prefs: UserPrefs): void {
  const json = JSON.stringify(prefs);
  qc.setQueryData<MeData>(meQuery.queryKey, (old) =>
    old?.user ? { ...old, user: { ...old.user, preferences: json } } : old,
  );
}

/**
 * Read/write the current user's app preferences. Reads come from `meQuery`;
 * writes send only the changed keys to PATCH /api/me/preferences, which merges
 * them into the stored blob, so a tab or device holding older prefs can't
 * overwrite keys it didn't touch.
 */
export function useUserPrefs() {
  const qc = useQueryClient();
  const { data: meData } = useQuery(meQuery);
  const prefs = parseUserPrefs(meData?.user?.preferences);
  const saving = useIsMutating({ mutationKey: PREFS_MUTATION }) > 0;

  // Saves share one scope so they reach the server in click order (last click wins).
  const mutation = useMutation({
    mutationKey: PREFS_MUTATION,
    scope: { id: "user-prefs" },
    onMutate: (patch: Partial<UserPrefs>) => {
      const before = cachedPrefs(qc);
      writeCachedPrefs(qc, { ...before, ...patch });
      return { before };
    },
    mutationFn: (patch: Partial<UserPrefs>) => unwrap(rpc.me.preferences.$patch({ json: patch })),
    onSuccess: ({ preferences }) => {
      // The server's merged blob, with saves still queued behind this one kept on top.
      const pending = qc
        .getMutationCache()
        .findAll({ mutationKey: PREFS_MUTATION, status: "pending" })
        .map((m) => m.state.variables as Partial<UserPrefs>);
      writeCachedPrefs(qc, Object.assign(parseUserPrefs(preferences), ...pending));
    },
    onError: (err, patch, ctx) => {
      if (ctx) {
        const undo = Object.fromEntries(
          Object.keys(patch).map((k) => [k, ctx.before[k as keyof UserPrefs]]),
        );
        writeCachedPrefs(qc, { ...cachedPrefs(qc), ...undo });
      }
      toast.error(err instanceof Error ? err.message : "Failed to save preferences");
    },
  });
  /** Merge a partial change into the current prefs and persist. */
  const setPrefs = (patch: Partial<UserPrefs>) => mutation.mutate(patch);

  return { prefs, setPrefs, saving };
}

/** The current user's resolved date/time formatting prefs (see lib/time.ts). */
export function useDateTimeFmt(): DateTimeFmt {
  const { dateFormat, timeFormat } = useUserPrefs().prefs;
  return resolveDateTimeFmt({ dateFormat, timeFormat });
}
