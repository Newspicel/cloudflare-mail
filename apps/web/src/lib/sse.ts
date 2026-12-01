import { type HubEvent, STREAM_RECONNECT } from "@cfmail/shared/events";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { ApiError, rpc, unwrap } from "./api.ts";
import { loginUrl } from "./auth-client.ts";
import {
  bumpMailboxUnread,
  bumpThreadToTop,
  createThreadChangeCoalescer,
  patchThreadsInLists,
  type ThreadChangeCoalescer,
} from "./invalidate.ts";
import { dismissMailboxNotifications, dismissThreadNotification } from "./push.ts";
import { type MailboxSummary, mailboxesQuery } from "./queries.ts";
import { keys } from "./query-keys.ts";

type Navigate = (to: { mailboxId: string; threadId: string }) => void;

// ── Connection status ────────────────────────────────────────────────────────
// Tiny module-level store so the UI can surface "reconnecting" without owning
// the EventSource. EventSource reconnects on its own; this only reports it.

export type StreamStatus = "connected" | "reconnecting";

let streamStatus: StreamStatus = "connected";
const statusListeners = new Set<() => void>();

function setStreamStatus(next: StreamStatus): void {
  if (streamStatus === next) return;
  streamStatus = next;
  for (const l of statusListeners) l();
}

function subscribeStatus(cb: () => void): () => void {
  statusListeners.add(cb);
  return () => statusListeners.delete(cb);
}

export function useStreamStatus(): StreamStatus {
  return useSyncExternalStore(subscribeStatus, () => streamStatus);
}

// EventSource can't see the HTTP status behind a failure, so on error we probe
// the session. /api/me answers an expired or revoked session with
// `{user:null}` (a 401 only if that ever changes) — either way bounce to login
// with a full load, which also drops the cached mail; anything else is a
// transient outage and the stream keeps retrying. Throttled because the browser
// fires onerror on every failed reconnect attempt.
const PROBE_MIN_INTERVAL_MS = 10_000;
let lastProbeAt = 0;

async function probeSession(): Promise<void> {
  const now = Date.now();
  if (now - lastProbeAt < PROBE_MIN_INTERVAL_MS) return;
  lastProbeAt = now;
  try {
    const me = await unwrap(rpc.me.$get());
    if (!me.user) window.location.assign(loginUrl());
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) window.location.assign(loginUrl());
  }
}

const STALE_AFTER_MS = 60_000;

const EVENT_TYPES = [
  "new_message",
  "message_sent",
  "thread_updated",
  "thread_read",
  "mailbox_read",
  "mailbox_expired",
  "mailbox_changed",
  "scheduled_send_failed",
  "reminder_fired",
  "ping",
] as const;

/**
 * What one hub event does to the cache: optimistic bumps where the event says
 * enough, a coalesced refetch of everything it can have touched, and the toast
 * or notification dismissal that goes with it.
 */
export function handleHubEvent(
  qc: QueryClient,
  evt: HubEvent,
  coalescer: ThreadChangeCoalescer,
  navigate?: Navigate,
): void {
  switch (evt.type) {
    case "new_message": {
      // Spam, and mail a rule already read or sent to Spam, arrives quiet: no
      // optimistic bump or toast, only the refetch (Spam's count still moves).
      const quiet = evt.notify === false;
      if (!quiet) {
        bumpThreadToTop(qc, evt.mailboxId, evt.threadId, new Date().toISOString(), true);
        bumpMailboxUnread(qc, evt.mailboxId, 1);
      }
      // New mail changes unread badges and can be auto-filed by rules.
      coalescer.push({
        mailboxId: evt.mailboxId,
        threadId: evt.threadId,
        counts: true,
        folders: true,
      });
      if (!quiet) notifyNewMessage(qc, evt.mailboxId, evt.threadId, navigate);
      break;
    }
    case "message_sent": {
      const nowIso = new Date().toISOString();
      bumpThreadToTop(qc, evt.mailboxId, evt.threadId, nowIso, false);
      // A sent message bumps msgCount/lastMsgAt (also visible in folder
      // lists) but never touches unread badges.
      coalescer.push({ mailboxId: evt.mailboxId, threadId: evt.threadId, folders: true });
      // A scheduled send the cron just dispatched deletes its draft — drop it
      // from the Drafts list too (harmless for ordinary sends, which already
      // clear their own draft client-side).
      qc.invalidateQueries({ queryKey: keys.drafts(evt.mailboxId) });
      qc.invalidateQueries({ queryKey: keys.drafts("all") });
      break;
    }
    case "thread_updated": {
      // Metadata, trash/spam, star, label or filing changed (any device or
      // peer): unread badges and folder views can shift with it.
      coalescer.push({
        mailboxId: evt.mailboxId,
        threadId: evt.threadId,
        counts: true,
        folders: true,
      });
      break;
    }
    case "thread_read": {
      // A peer device changed the thread's read state. Mirror its unread
      // badge locally and reconcile counts; on read, dismiss its push.
      patchThreadsInLists(qc, evt.mailboxId, [evt.threadId], {
        unreadCount: evt.read ? 0 : 1,
      });
      coalescer.push({
        mailboxId: evt.mailboxId,
        threadId: evt.threadId,
        counts: true,
        folders: true,
      });
      if (evt.read) dismissThreadNotification(evt.threadId);
      break;
    }
    case "mailbox_read": {
      // A whole view was marked read on another device. The affected set
      // isn't enumerated, so refetch lists/counts (open thread included —
      // its cards show read state) and clear the mailbox's notifications.
      coalescer.push({ mailboxId: evt.mailboxId, counts: true, folders: true });
      qc.invalidateQueries({ queryKey: ["thread"] });
      dismissMailboxNotifications(evt.mailboxId);
      break;
    }
    case "mailbox_expired": {
      qc.invalidateQueries({ queryKey: keys.mailboxes() });
      break;
    }
    case "mailbox_changed": {
      // An IMAP client changed flags/placement somewhere in the mailbox —
      // no per-thread detail, so refresh lists, counts, and folders.
      coalescer.push({ mailboxId: evt.mailboxId, counts: true, folders: true });
      qc.invalidateQueries({ queryKey: ["thread"] });
      break;
    }
    case "scheduled_send_failed": {
      // The send was reverted to a draft — refresh the drafts list and warn.
      qc.invalidateQueries({ queryKey: keys.drafts(evt.mailboxId) });
      qc.invalidateQueries({ queryKey: keys.drafts("all") });
      qc.invalidateQueries({ queryKey: keys.folderCounts(evt.mailboxId) });
      toast.error(`Scheduled send failed: ${evt.error}`);
      break;
    }
    case "reminder_fired": {
      // A reminder's time arrived (on any device). Refresh the bell and
      // surface a toast that jumps to the thread.
      qc.invalidateQueries({ queryKey: keys.reminders() });
      toast(evt.subject || "Reminder", {
        description: evt.note || undefined,
        action: navigate
          ? {
              label: "Open",
              onClick: () => navigate({ mailboxId: evt.mailboxId, threadId: evt.threadId }),
            }
          : undefined,
      });
      break;
    }
    case "ping":
      break;
  }
}

export function connectStream(qc: QueryClient, navigate?: Navigate): () => void {
  const coalescer = createThreadChangeCoalescer(qc);
  let es: EventSource | null = null;
  let closed = false;
  let everOpened = false;
  let lastEventAt = Date.now();
  let resyncTimer: ReturnType<typeof setTimeout> | null = null;

  // The hub keeps no backlog: whatever it broadcast while the stream was down is
  // gone. After a reconnect, refetch everything events would have touched —
  // batched so a flapping connection costs one refetch.
  const resync = () => {
    resyncTimer = null;
    for (const queryKey of [
      ["threads"],
      ["thread"],
      keys.mailboxes(),
      keys.folders(),
      keys.folderThreadsRoot(),
      ["drafts"],
      keys.reminders(),
    ]) {
      qc.invalidateQueries({ queryKey });
    }
  };

  const onEvent = (raw: MessageEvent<string>) => {
    let evt: HubEvent;
    try {
      evt = JSON.parse(raw.data) as HubEvent;
    } catch (err) {
      console.warn("Malformed SSE event", raw.data, err);
      return;
    }
    lastEventAt = Date.now();
    handleHubEvent(qc, evt, coalescer, navigate);
  };

  function open(): void {
    if (closed) return;
    const source = new EventSource("/api/stream", { withCredentials: true });
    es = source;
    // The server ended this stream on purpose: reopen now, with no error to report.
    source.addEventListener(STREAM_RECONNECT, () => {
      source.close();
      open();
    });
    es.addEventListener("open", () => {
      setStreamStatus("connected");
      lastEventAt = Date.now();
      if (everOpened) resyncTimer ??= setTimeout(resync, 1500);
      everOpened = true;
    });
    es.addEventListener("error", () => {
      setStreamStatus("reconnecting");
      void probeSession();
    });
    for (const t of EVENT_TYPES) es.addEventListener(t, onEvent);
  }

  // EventSource retries CONNECTING failures itself but gives up for good once
  // CLOSED; regaining the network or returning to the tab is the moment to
  // force a fresh connection either way. The socket can also be dead while
  // still reading OPEN (a sleep, a dropped proxy) — the hub pings every 25s, so
  // silence past STALE_AFTER_MS means reopen; the watchdog catches that in a
  // tab that stays visible.
  const onWake = () => {
    if (closed || document.visibilityState === "hidden") return;
    if (es && (es.readyState !== EventSource.OPEN || Date.now() - lastEventAt > STALE_AFTER_MS)) {
      es.close();
      open();
    }
  };
  window.addEventListener("online", onWake);
  document.addEventListener("visibilitychange", onWake);
  const watchdog = setInterval(onWake, STALE_AFTER_MS / 2);

  open();

  return () => {
    closed = true;
    window.removeEventListener("online", onWake);
    document.removeEventListener("visibilitychange", onWake);
    clearInterval(watchdog);
    es?.close();
    if (resyncTimer) clearTimeout(resyncTimer);
    coalescer.dispose();
    setStreamStatus("connected");
  };
}

function notifyNewMessage(
  qc: QueryClient,
  mailboxId: string,
  threadId: string,
  navigate?: Navigate,
): void {
  const cached = qc.getQueryData<{ mailboxes: MailboxSummary[] }>(mailboxesQuery.queryKey);
  const mailbox = cached?.mailboxes.find((m) => m.id === mailboxId);
  // Don't interrupt if the user is already looking at this mailbox, or at an All that lists it.
  const here = window.location.pathname;
  if (here.includes(`/m/${mailboxId}`) || (/\/m\/all(\/|$)/.test(here) && !mailbox?.excludeFromAll))
    return;
  const where = mailbox ? (mailbox.displayName ?? mailbox.address) : "a mailbox";
  toast(`New message in ${where}`, {
    action: navigate
      ? { label: "Open", onClick: () => navigate({ mailboxId, threadId }) }
      : undefined,
  });
}
