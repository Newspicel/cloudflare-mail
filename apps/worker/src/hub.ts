import { DurableObject } from "cloudflare:workers";
import type { DB } from "@cfmail/db";
import type { HubEvent } from "@cfmail/shared/events";
import type { Env } from "./env.ts";
import { sendApnsRead } from "./mail/apns.ts";
import { mailboxAudience } from "./permissions.ts";

const PING_INTERVAL_MS = 25_000;

export class UserHub extends DurableObject<Env> {
  private subscribers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/subscribe") {
      return this.subscribe();
    }
    if (url.pathname === "/broadcast" && req.method === "POST") {
      const evt = (await req.json()) as HubEvent;
      this.broadcast(evt);
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }

  private subscribe(): Response {
    const id = crypto.randomUUID();
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.subscribers.set(id, controller);
        controller.enqueue(encoder.encode(`: connected\n\n`));
        this.ensurePingTimer();
      },
      cancel: () => {
        this.subscribers.delete(id);
        this.maybeStopPingTimer();
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }

  broadcast(evt: HubEvent): void {
    const encoder = new TextEncoder();
    const payload = encoder.encode(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
    for (const [id, ctrl] of this.subscribers) {
      try {
        ctrl.enqueue(payload);
      } catch {
        this.subscribers.delete(id);
      }
    }
    this.maybeStopPingTimer();
  }

  private ensurePingTimer(): void {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      this.broadcast({ type: "ping", ts: Date.now() });
    }, PING_INTERVAL_MS);
  }

  private maybeStopPingTimer(): void {
    if (this.subscribers.size === 0 && this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}

// Best-effort realtime fan-out: a hub hiccup must never fail the action that
// triggered it (delivery, read-marking, sending…). Each stub is fired
// independently and failures are logged, not thrown.
export async function broadcastToUsers(env: Env, userIds: string[], evt: HubEvent): Promise<void> {
  await Promise.all(
    userIds.map(async (uid) => {
      try {
        const stub = env.USER_HUB.get(env.USER_HUB.idFromName(uid));
        await stub.fetch("https://hub/broadcast", {
          method: "POST",
          body: JSON.stringify(evt),
          headers: { "content-type": "application/json" },
        });
      } catch (err) {
        console.error("hub broadcast failed", err);
      }
    }),
  );
}

export type WaitUntil = (work: Promise<unknown>) => void;

// Past this many per-thread events one coarse mailbox event says the same for
// less: clients refetch the mailbox either way, IMAP re-reconciles. Never
// mailbox_read — that dismisses every notification of the mailbox, and a batch
// of threads read says nothing about the rest of it.
const COLLAPSE_AT = 10;
export function collapse(mailboxId: string, evts: HubEvent[]): HubEvent[] {
  if (evts.length <= COLLAPSE_AT) return evts;
  return [{ type: "mailbox_changed", mailboxId }];
}

// Which delivered alerts a batch of events clears: the whole mailbox's, or
// those of the threads it marked read. Read before collapsing, which keeps
// neither.
function readTarget(mailboxId: string, evts: HubEvent[]) {
  if (evts.some((e) => e.type === "mailbox_read")) return { mailboxId };
  const threadIds = evts.flatMap((e) => (e.type === "thread_read" && e.read ? [e.threadId] : []));
  return threadIds.length > 0 ? { mailboxId, threadIds } : null;
}

// Fan events about a mailbox's shared state out to its whole audience (owner +
// READ members), collapsed past COLLAPSE_AT. Best-effort like broadcastToUsers:
// an audience lookup failure is logged, never thrown. Reads also go to the
// audience's iOS devices as one background push, so their delivered alerts are
// removed; it runs under waitUntil when the caller has one, else it is awaited
// (bounded by the APNs request timeout).
export async function broadcastToMailbox(
  env: Env,
  db: DB,
  mailboxId: string,
  evts: HubEvent | HubEvent[],
  waitUntil?: WaitUntil,
): Promise<void> {
  const list = Array.isArray(evts) ? evts : [evts];
  if (list.length === 0) return;
  let userIds: string[];
  try {
    userIds = await mailboxAudience(db, mailboxId);
  } catch (err) {
    console.error("hub audience lookup failed", err);
    return;
  }
  const read = readTarget(mailboxId, list);
  const push = read ? sendApnsRead(db, userIds, read) : null;
  if (push && waitUntil) waitUntil(push);
  // eslint-disable-next-line no-await-in-loop -- events keep their order per stream
  for (const evt of collapse(mailboxId, list)) await broadcastToUsers(env, userIds, evt);
  if (push && !waitUntil) await push;
}
