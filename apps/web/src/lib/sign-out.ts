import type { QueryClient } from "@tanstack/react-query";
import { authClient } from "./auth-client.ts";
import { disablePush } from "./push.ts";

// Every sign-out goes through here: drop this device's push subscription while
// the session still exists, end the session, drop this user's cached mail, then
// replace the entry so the mailbox isn't one Back away.
// `keepPush` is for signing straight back in as the same person (a step-up),
// where dropping this device's push subscription would silently mute it;
// `next` is where that sign-in lands.
export async function signOut(qc: QueryClient, opts?: { keepPush?: boolean; next?: string }) {
  if (!opts?.keepPush) await disablePush().catch(() => {});
  await authClient.signOut();
  qc.clear();
  window.location.replace(opts?.next ? `/login?next=${encodeURIComponent(opts.next)}` : "/login");
}
