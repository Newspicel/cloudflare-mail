import type { DB } from "@cfmail/db";
import { domain, mailbox, message, redirect, thread } from "@cfmail/db/schema";
import { normalizeSubject, REPLY_PREFIX } from "@cfmail/shared/subject";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { chunk } from "./thread-ops.ts";

const SUBJECT_WINDOW_SECONDS = 60 * 60 * 24 * 7;
// In-Reply-To/References are attacker-controlled, so a header match into an
// existing thread is only honored when the thread is still recent. Beyond this
// a leaked Message-ID can't be replayed to graft into a dormant conversation.
const HEADER_MATCH_WINDOW_SECONDS = 60 * 60 * 24 * 180;

export interface ResolveThreadInput {
  mailboxId: string;
  subject: string;
  // An out-of-office reply: joins its thread but never names it.
  autoReply?: boolean;
  inReplyTo?: string | null;
  references?: string[] | null;
  participants: { name?: string; address: string }[];
  // Sender of the message, used to corroborate a header-based join.
  fromAddr: string;
  // Skip the anti-spoofing corroboration check. Set for our own outbound mail,
  // whose In-Reply-To/References we generate and therefore trust.
  trustHeaders?: boolean;
}

export interface ResolveThreadResult {
  threadId: string;
  // The message was spliced into a pre-existing thread on an In-Reply-To /
  // References header match, or into the existing thread keyed by the chain
  // root. These are attacker-influenced, so callers must not suppress spam
  // filing for such joins.
  joinedByHeader: boolean;
  // Joined an existing thread on a matching subject alone, equally forgeable.
  joinedBySubject: boolean;
}

export async function resolveThreadId(
  db: DB,
  input: ResolveThreadInput,
): Promise<ResolveThreadResult> {
  const norm = input.autoReply ? "" : normalizeSubject(input.subject);
  const threadSubject = input.autoReply ? "" : input.subject.trim();
  const headerIds = [
    ...new Set(
      [...(input.references ?? []), ...(input.inReplyTo ? [input.inReplyTo] : [])].filter(Boolean),
    ),
  ];

  if (headerIds.length) {
    const headerHits = (
      await Promise.all(
        chunk(headerIds).map((ids) =>
          db.query.message.findMany({
            where: and(eq(message.mailboxId, input.mailboxId), inArray(message.messageIdHdr, ids)),
            columns: { messageIdHdr: true, threadId: true },
          }),
        ),
      )
    ).flat();
    // A header match alone is forgeable: anyone who learns a Message-ID (from a
    // reply, NDR, or list archive) can send In-Reply-To: <that-id> to graft
    // into the thread. Require a corroborating signal — the sender is already a
    // participant of the matched thread and the thread is recent — before
    // trusting the splice. Otherwise fall through and treat it as new mail.
    const byHeader = new Map(headerHits.map((h) => [h.messageIdHdr, h.threadId]));
    // Keep header order so the earliest-referenced thread wins the tie.
    const candidates = [
      ...new Set(headerIds.map((mid) => byHeader.get(mid)).filter((t): t is string => !!t)),
    ];
    if (candidates.length) {
      // Our own outbound mail is trusted; inbound must be corroborated.
      const corroborated = input.trustHeaders
        ? new Set(candidates)
        : await corroboratedThreadIds(db, candidates, input);
      const hit = candidates.find((tid) => corroborated.has(tid));
      if (hit) {
        await adoptSubject(db, hit, input);
        return { threadId: hit, joinedByHeader: true, joinedBySubject: false };
      }
    }
  }

  // When we have a header chain, derive a deterministic thread id from the
  // chain root. Two concurrent inbounds with the same parent then collide on
  // the same id instead of each inserting a fresh random-UUID thread. The root
  // id is forgeable and every conversation first seen mid-chain (a list, a Cc)
  // lives under its derived id, so landing in one that already existed is a
  // header join like any other.
  const rootHeader = input.references?.[0] ?? input.inReplyTo ?? null;
  if (rootHeader) {
    const id = await deriveThreadId(input.mailboxId, rootHeader);
    const created = await db
      .insert(thread)
      .values({
        id,
        mailboxId: input.mailboxId,
        subject: threadSubject,
        subjectNorm: norm,
        lastMsgAt: new Date(),
        msgCount: 0,
        participants: input.participants,
        unreadCount: 0,
      })
      .onConflictDoNothing()
      .returning({ id: thread.id });
    await adoptSubject(db, id, input);
    return { threadId: id, joinedByHeader: created.length === 0, joinedBySubject: false };
  }

  // Subject is the weakest, most error-prone signal: it only ever rescues a
  // reply whose client stripped In-Reply-To/References. Gate it so it can only
  // *join* when the message actually looks like a reply — it carries reply
  // headers, or its raw subject had a Re:/Fwd: prefix. Otherwise a bare
  // first-contact email (e.g. two separate "Welcome to Bitwarden!" signups)
  // would wrongly merge with an unrelated message that shares a subject.
  const looksLikeReply =
    !!input.inReplyTo || !!input.references?.length || REPLY_PREFIX.test(input.subject);
  if (norm && looksLikeReply) {
    const since = new Date(Date.now() - SUBJECT_WINDOW_SECONDS * 1000);
    const hits = await db.query.thread.findMany({
      where: and(
        eq(thread.mailboxId, input.mailboxId),
        eq(thread.subjectNorm, norm),
        gte(thread.lastMsgAt, since),
      ),
      orderBy: desc(thread.lastMsgAt),
      columns: { id: true, participants: true },
    });
    // Require a shared participant so two unrelated "Re: meeting" threads from
    // different people in the same week don't collapse into one. The mailbox's
    // own addresses are on every thread, so they don't count.
    if (hits.length) {
      const own = await ownAddressMatcher(db, input.mailboxId);
      const addrs = new Set(
        input.participants.map((p) => p.address.trim().toLowerCase()).filter((a) => a && !own(a)),
      );
      const hit = hits.find((h) =>
        (h.participants ?? []).some((p) => addrs.has(p.address.trim().toLowerCase())),
      );
      if (hit) return { threadId: hit.id, joinedByHeader: false, joinedBySubject: true };
    }
  }

  const id = crypto.randomUUID();
  await db.insert(thread).values({
    id,
    mailboxId: input.mailboxId,
    subject: threadSubject,
    subjectNorm: norm,
    lastMsgAt: new Date(),
    msgCount: 0,
    participants: input.participants,
    unreadCount: 0,
  });
  return { threadId: id, joinedByHeader: false, joinedBySubject: false };
}

// Whether an address reaches this mailbox: its own address (with any +tag) or a
// redirect onto it, where a catch-all redirect claims its whole domain.
async function ownAddressMatcher(db: DB, mailboxId: string): Promise<(addr: string) => boolean> {
  const [mb, reds] = await Promise.all([
    db
      .select({ localPart: mailbox.localPart, domain: domain.name })
      .from(mailbox)
      .innerJoin(domain, eq(domain.id, mailbox.domainId))
      .where(eq(mailbox.id, mailboxId)),
    db
      .select({ localPart: redirect.localPart, domain: domain.name })
      .from(redirect)
      .innerJoin(domain, eq(domain.id, redirect.domainId))
      .where(eq(redirect.targetMailboxId, mailboxId)),
  ]);
  const own = [...mb, ...reds].map((r) => ({
    local: r.localPart.toLowerCase(),
    domain: r.domain.toLowerCase(),
  }));
  return (addr) => {
    const at = addr.lastIndexOf("@");
    if (at < 1) return false;
    const local = addr.slice(0, at);
    const base = local.split("+")[0] || local;
    const dom = addr.slice(at + 1);
    return own.some((o) => o.domain === dom && (o.local === "*" || o.local === base));
  };
}

// A conversation that started without a subject takes the first one a later
// message brings, so it stops listing as "(no subject)". One that already has a
// subject keeps it, and an auto-reply's "Out of office: …" never names one.
async function adoptSubject(db: DB, threadId: string, input: ResolveThreadInput): Promise<void> {
  const subject = input.subject.trim();
  if (!subject || input.autoReply) return;
  await db
    .update(thread)
    .set({ subject, subjectNorm: normalizeSubject(subject) })
    .where(and(eq(thread.id, threadId), eq(thread.subject, "")));
}

// A header match is only trusted when the inbound sender is already a known
// participant of the matched thread (participant signal) and the thread is
// still recent (recency signal). Either missing → don't splice. Batched over
// all candidates so a long References chain stays one query, not one per row.
async function corroboratedThreadIds(
  db: DB,
  threadIds: string[],
  input: ResolveThreadInput,
): Promise<Set<string>> {
  const from = input.fromAddr.trim().toLowerCase();
  if (!from) return new Set();
  const rows = (
    await Promise.all(
      chunk(threadIds).map((ids) =>
        db.query.thread.findMany({
          where: inArray(thread.id, ids),
          columns: { id: true, participants: true, lastMsgAt: true },
        }),
      ),
    )
  ).flat();
  const cutoff = Date.now() - HEADER_MATCH_WINDOW_SECONDS * 1000;
  const ok = new Set<string>();
  for (const t of rows) {
    if (t.lastMsgAt.getTime() < cutoff) continue;
    if ((t.participants ?? []).some((p) => p.address.trim().toLowerCase() === from)) ok.add(t.id);
  }
  return ok;
}

async function deriveThreadId(mailboxId: string, rootHeader: string): Promise<string> {
  const data = new TextEncoder().encode(`${mailboxId}\u0000${rootHeader}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest, 0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function bumpThread(
  db: DB,
  threadId: string,
  at: Date,
  newParticipants: { name?: string; address: string }[],
  unreadDelta: number,
  // A live new message (inbound delivery or our own reply) resurfaces a trashed
  // thread: trash is thread-wide, so without this a reply to a trashed
  // conversation would stay buried in Trash. Off for historical import, which
  // must not resurrect previously-trashed threads on re-import.
  untrash = false,
): Promise<void> {
  const existing = await db.query.thread.findFirst({
    where: eq(thread.id, threadId),
    columns: { participants: true, trashed: true },
  });
  await bumpThreadQuery(db, threadId, existing, at, newParticipants, unreadDelta, untrash);
}

// bumpThread's UPDATE, unexecuted, for a caller that batches it with the message
// insert. `existing` is the thread as read before; the counters move in SQL so
// concurrent deliveries don't overwrite each other's bump. An older message
// (import, APPEND) never moves lastMsgAt back, except on the thread's first
// message, where it replaces the creation-time placeholder.
export function bumpThreadQuery(
  db: DB,
  threadId: string,
  existing:
    | { participants: { name?: string; address: string }[] | null; trashed: boolean }
    | undefined,
  at: Date,
  newParticipants: { name?: string; address: string }[],
  unreadDelta: number,
  untrash: boolean,
) {
  const prev = existing?.participants ?? [];
  const seen = new Set(prev.map((p) => p.address.toLowerCase()));
  const merged = [...prev];
  for (const p of newParticipants) {
    const key = p.address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(p);
    }
  }
  const secs = Math.floor(at.getTime() / 1000);
  return db
    .update(thread)
    .set({
      lastMsgAt: sql`CASE WHEN ${thread.msgCount} = 0 THEN ${secs} ELSE max(${thread.lastMsgAt}, ${secs}) END`,
      msgCount: sql`${thread.msgCount} + 1`,
      unreadCount: sql`max(0, ${thread.unreadCount} + ${unreadDelta})`,
      participants: merged,
      ...(untrash && existing?.trashed ? { trashed: false, trashedAt: null } : {}),
    })
    .where(eq(thread.id, threadId));
}
