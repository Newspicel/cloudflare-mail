// The one mutation layer for thread and message state. HTTP (api/threads.ts,
// api/messages.ts, api/labels.ts, api/folders.ts), MCP (mcp/store.ts) and IMAP
// (imap/store.ts) parse their input, resolve access through permissions.ts,
// call in here, and render the result — none of them writes thread/message
// state or broadcasts on its own. It also owns the view predicates every list
// and count shares, so "the inbox" means one thing everywhere.
//
// Events: shared state (read, star, trash, spam, labels, deletes) goes to the
// mailbox's whole audience (owner + READ members); per-user filing goes to the
// acting user only. Nothing here touches IMAP tables (invariant 12) and
// everything throws AppError (invariant 9).
/* eslint-disable no-await-in-loop -- chunked writes stay sequential to bound D1 statement size */

import type { DB } from "@cfmail/db";
import {
  folder,
  label,
  mailbox,
  message,
  messageLabel,
  thread,
  threadFolder,
  threadSummary,
} from "@cfmail/db/schema";
import type { HubEvent } from "@cfmail/shared/events";
import { Flag } from "@cfmail/shared/flags";
import { CHANGE_STATE, has, Perm } from "@cfmail/shared/permissions";
import { and, count, eq, gt, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Env } from "../env.ts";
import { AppError } from "../errors.ts";
import { broadcastToMailbox, broadcastToUsers, collapse, type WaitUntil } from "../hub.ts";
import { requirePerm } from "../permissions.ts";
import {
  collectMessageBlobKeys,
  collectThreadBlobKeys,
  deleteBlobs,
  deleteThreadsByIds,
} from "./blobs.ts";

// waitUntil, when the transport has an execution context, takes best-effort
// work (APNs) off the request or command that caused it.
export interface OpsCtx {
  env: Env;
  db: DB;
  waitUntil?: WaitUntil;
}

// Who acts, in which mailbox, holding which perms — what requirePerm returns
// (MailboxAccess), an MCP McpMailbox, or an IMAP Account all fit.
export interface Actor {
  userId: string;
  mailboxId: string;
  perms: number;
}

// ─── View predicates ────────────────────────────────────────────────────────

// Message-level flag predicates. LIVE excludes individually-trashed messages so
// the active folders ignore them; TRASHED surfaces a thread in the Trash view.
export const LIVE_MSG = sql`(${message.flags} & ${Flag.TRASH}) = 0`;
export const TRASHED_MSG = sql`(${message.flags} & ${Flag.TRASH}) = ${Flag.TRASH}`;
export const STARRED_MSG = sql`(${message.flags} & ${Flag.STARRED}) = ${Flag.STARRED}`;

// When a message happened, for conversation order. Imported or backfilled mail
// is created long after it was sent, so createdAt only breaks ties.
export const MSG_DATE = sql`coalesce(${message.sentAt}, ${message.receivedAt}, ${message.createdAt})`;

// Neither trashed nor spam.
export const ACTIVE_THREAD = and(eq(thread.trashed, false), eq(thread.spam, false))!;
export const SPAM_THREAD = and(eq(thread.spam, true), eq(thread.trashed, false))!;

// Correlated EXISTS over a thread's messages (sent/starred live on rows, not
// the thread) — lets the sent/marked folders filter by message-level state.
export function hasMessage(cond: SQL | undefined): SQL {
  return sql`exists (select 1 from ${message} where ${message.threadId} = ${thread.id}${cond ? sql` and ${cond}` : sql``})`;
}

// Trash view: a whole-thread trash, or an otherwise-active thread that holds at
// least one individually-deleted message (shown in Trash for just that message).
export const TRASH_THREAD = or(
  eq(thread.trashed, true),
  and(ACTIVE_THREAD, hasMessage(TRASHED_MSG)),
)!;

// True when the user has NOT filed this thread into a custom folder — filed
// threads are hidden from the active mailbox views (a true "move").
export function notFiledBy(userId: string): SQL {
  return sql`not exists (select 1 from ${threadFolder} where ${threadFolder.threadId} = ${thread.id} and ${threadFolder.userId} = ${userId})`;
}

export function filedBy(userId: string, folderId: string): SQL {
  return sql`exists (select 1 from ${threadFolder} where ${threadFolder.threadId} = ${thread.id} and ${threadFolder.userId} = ${userId} and ${threadFolder.folderId} = ${folderId})`;
}

// Active and still in this user's mailbox views (not filed away).
export function activeFor(userId: string): SQL {
  return and(ACTIVE_THREAD, notFiledBy(userId))!;
}

// Which threads a list view shows. Unknown views read as inbox.
export function viewFilter(view: string, userId: string): SQL | undefined {
  switch (view) {
    case "trash":
      return TRASH_THREAD;
    case "spam":
      return SPAM_THREAD;
    case "all":
      return undefined;
    case "sent":
      return and(activeFor(userId), hasMessage(and(eq(message.direction, "out"), LIVE_MSG)));
    case "marked":
      return and(activeFor(userId), hasMessage(and(STARRED_MSG, LIVE_MSG)));
    default:
      return and(activeFor(userId), hasMessage(and(eq(message.direction, "in"), LIVE_MSG)));
  }
}

// A thread with unread inbound mail (the cached badge already excludes trashed
// messages), and the recount expression that refreshes that cache in place.
export const UNREAD_THREAD = gt(thread.unreadCount, 0);
const UNREAD_RECOUNT = sql<number>`(select count(*) from ${message} m where m.thread_id = ${thread.id} and m.direction = 'in' and (m.flags & ${Flag.SEEN}) = 0 and (m.flags & ${Flag.TRASH}) = 0)`;

// ─── Plumbing ───────────────────────────────────────────────────────────────

// D1 caps bound parameters per statement; keep every IN list under it.
const CHUNK = 90;
export function chunk<T>(arr: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

const uniq = <T>(xs: Iterable<T>): T[] => [...new Set(xs)];
const nowSec = () => Math.floor(Date.now() / 1000);

const forbidden = () => new AppError("forbidden", "You don't have permission to do that.");

function need(actor: Actor, bits: number): void {
  if (!has(actor.perms, bits)) throw forbidden();
}

async function emitShared(ctx: OpsCtx, mailboxId: string, evts: HubEvent[]): Promise<void> {
  await broadcastToMailbox(ctx.env, ctx.db, mailboxId, evts, ctx.waitUntil);
}

async function emitPersonal(
  ctx: OpsCtx,
  userId: string,
  byMailbox: Map<string, string[]>,
): Promise<void> {
  for (const [mailboxId, threadIds] of byMailbox) {
    const evts = collapse(
      mailboxId,
      threadIds.map((threadId) => ({ type: "thread_updated", mailboxId, threadId })),
    );
    for (const evt of evts) await broadcastToUsers(ctx.env, [userId], evt);
  }
}

// ─── Cached aggregates ──────────────────────────────────────────────────────

// Refresh each thread's cached unread badge from its messages: inbound, unseen,
// not individually trashed. Returns the new count per thread.
export async function recountUnread(db: DB, threadIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const part of chunk(uniq(threadIds))) {
    const rows = await db
      .update(thread)
      .set({ unreadCount: UNREAD_RECOUNT })
      .where(inArray(thread.id, part))
      .returning({ id: thread.id, unreadCount: thread.unreadCount });
    for (const r of rows) out.set(r.id, r.unreadCount);
  }
  return out;
}

// Bring threads (at most one chunk) in line after messages left them: empty
// ones go, survivors get their count, last activity (mirrors bumpThread's
// sent/received timestamp) and unread badge, and lose their AI summary (its
// cache key is the message count, which a later arrival could bring back to the
// same number). Set-based, so a chunk costs the same few statements however many
// threads it touches. Emptiness is checked in the delete itself: a reply landing
// in between would otherwise be cascaded away with the thread.
function reconcileThreads(db: DB, threadIds: string[]) {
  const ofThread = sql`from ${message} m where m.thread_id = ${thread.id}`;
  return [
    db
      .delete(thread)
      .where(and(inArray(thread.id, threadIds), sql`not exists (select 1 ${ofThread})`))
      .returning({ id: thread.id }),
    db
      .update(thread)
      .set({
        msgCount: sql`(select count(*) ${ofThread})`,
        lastMsgAt: sql`coalesce((select coalesce(m.sent_at, m.received_at, m.created_at) ${ofThread} order by m.created_at desc limit 1), ${thread.lastMsgAt})`,
        unreadCount: UNREAD_RECOUNT,
      })
      .where(inArray(thread.id, threadIds)),
    db.delete(threadSummary).where(inArray(threadSummary.threadId, threadIds)),
  ] as const;
}

// Permanently remove messages, one chunk at a time: R2 blobs first (no FK
// cascade reaches them), then the rows (attachments/labels cascade) in one
// batch with the reconcile of their threads, so no thread is ever left
// counting messages that are gone. No access check and no events — the cron
// and the scoped deleteMessages below build on it.
export async function removeMessages(
  env: Env,
  db: DB,
  messageIds: string[],
): Promise<{ threadIds: string[]; deletedThreadIds: string[] }> {
  const threadIds = new Set<string>();
  const deletedThreadIds = new Set<string>();
  for (const part of chunk(uniq(messageIds))) {
    const rows = await db
      .select({ threadId: message.threadId })
      .from(message)
      .where(inArray(message.id, part));
    if (rows.length === 0) continue;
    const touched = uniq(rows.map((r) => r.threadId));
    await deleteBlobs(env, await collectMessageBlobKeys(db, part));
    const [, dropped] = await db.batch([
      db.delete(message).where(inArray(message.id, part)),
      ...reconcileThreads(db, touched),
    ]);
    for (const id of touched) threadIds.add(id);
    for (const r of dropped) deletedThreadIds.add(r.id);
  }
  return { threadIds: [...threadIds], deletedThreadIds: [...deletedThreadIds] };
}

// ─── Thread state ───────────────────────────────────────────────────────────

export interface ThreadPatch {
  read?: boolean;
  trashed?: boolean;
  spam?: boolean;
}

export interface ThreadState {
  threadId: string;
  trashed: boolean;
  spam: boolean;
  unreadCount: number;
}

// Set read/trash/spam on threads of the actor's mailbox. Needs READ and WRITE:
// all of it is shared state every member sees. Trash and spam are exclusive buckets —
// entering one leaves the other — and trashedAt is set on entry (kept if the
// thread was already there) and cleared on every exit. read flips SEEN on
// every inbound message. Emits thread_read (read) and thread_updated
// (trash/spam) per thread to the mailbox audience. Unknown ids are skipped;
// none found is not_found.
export async function updateThreads(
  ctx: OpsCtx,
  actor: Actor,
  threadIds: string[],
  patch: ThreadPatch,
): Promise<ThreadState[]> {
  need(actor, CHANGE_STATE);
  const { db } = ctx;
  const ids = uniq(threadIds);
  if (ids.length === 0) return [];

  const set: Partial<{ trashed: boolean; trashedAt: SQL | null; spam: boolean }> = {};
  const enterTrash = sql`case when ${thread.trashed} = 1 then coalesce(${thread.trashedAt}, ${nowSec()}) else ${nowSec()} end`;
  if (patch.trashed !== undefined) {
    set.trashed = patch.trashed;
    set.trashedAt = patch.trashed ? enterTrash : null;
    if (patch.trashed && patch.spam === undefined) set.spam = false;
  }
  if (patch.spam !== undefined) {
    set.spam = patch.spam;
    if (patch.spam && patch.trashed === undefined) {
      set.trashed = false;
      set.trashedAt = null;
    }
  }

  const states: ThreadState[] = [];
  for (const part of chunk(ids)) {
    const scope = and(inArray(thread.id, part), eq(thread.mailboxId, actor.mailboxId));
    if (Object.keys(set).length > 0) await db.update(thread).set(set).where(scope);
    if (patch.read !== undefined) {
      await db
        .update(message)
        .set({
          flags: patch.read
            ? sql`${message.flags} | ${Flag.SEEN}`
            : sql`${message.flags} & ${~Flag.SEEN}`,
        })
        .where(
          and(
            inArray(message.threadId, part),
            eq(message.mailboxId, actor.mailboxId),
            eq(message.direction, "in"),
          ),
        );
    }
    const rows = await db
      .update(thread)
      .set({ unreadCount: UNREAD_RECOUNT })
      .where(scope)
      .returning({
        threadId: thread.id,
        trashed: thread.trashed,
        spam: thread.spam,
        unreadCount: thread.unreadCount,
      });
    states.push(...rows);
  }
  if (states.length === 0) throw new AppError("not_found", "This conversation no longer exists.");

  const evts: HubEvent[] = [];
  for (const s of states) {
    if (patch.read !== undefined) {
      evts.push({
        type: "thread_read",
        mailboxId: actor.mailboxId,
        threadId: s.threadId,
        read: patch.read,
      });
    }
    if (patch.trashed !== undefined || patch.spam !== undefined) {
      evts.push({ type: "thread_updated", mailboxId: actor.mailboxId, threadId: s.threadId });
    }
  }
  await emitShared(ctx, actor.mailboxId, evts);
  return states;
}

// Per mailbox, how many active threads (not filed away by the user) hold unread
// inbound mail: the sidebar badge, and summed over the All Mail mailboxes the
// app badge. An empty-pending mailbox counts only mail delivered after its
// cutoff, as its thread list shows.
export async function unreadByMailbox(
  db: DB,
  userId: string,
  mailboxIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const part of chunk(uniq(mailboxIds))) {
    const rows = await db
      .select({ mailboxId: thread.mailboxId, c: count() })
      .from(thread)
      .innerJoin(mailbox, eq(thread.mailboxId, mailbox.id))
      .where(
        and(
          inArray(thread.mailboxId, part),
          or(
            isNull(mailbox.pendingPurge),
            hasMessage(gt(message.createdAt, mailbox.pendingPurgeAt)),
          ),
          activeFor(userId),
          UNREAD_THREAD,
        ),
      )
      .groupBy(thread.mailboxId);
    for (const r of rows) out.set(r.mailboxId, r.c);
  }
  return out;
}

const NOT_INBOX_VIEWS = new Set(["sent", "marked", "trash", "spam"]);

// Mark every unread thread of one view read, across the given mailboxes. The
// caller has resolved CHANGE_STATE on each (requirePerm / accessibleMailboxIds
// with that perm). Flips SEEN on the targeted threads' unseen inbound messages in
// one statement, then lets each thread recount itself so a message landing
// between the two writes isn't clobbered to zero. One event per touched mailbox
// to its audience: mailbox_read (clients dismiss its notifications) when the
// view covers the inbox, mailbox_changed for one that doesn't. Returns how many
// threads it touched.
export async function markViewRead(
  ctx: OpsCtx,
  userId: string,
  mailboxIds: string[],
  view: string,
): Promise<number> {
  const { db } = ctx;
  if (mailboxIds.length === 0) return 0;
  const target = and(
    inArray(thread.mailboxId, mailboxIds),
    viewFilter(view, userId),
    UNREAD_THREAD,
  );
  const targetIds = db.select({ id: thread.id }).from(thread).where(target);
  await db
    .update(message)
    .set({ flags: sql`${message.flags} | ${Flag.SEEN}` })
    .where(
      and(
        inArray(message.mailboxId, mailboxIds),
        eq(message.direction, "in"),
        sql`(${message.flags} & ${Flag.SEEN}) = 0`,
        inArray(message.threadId, targetIds),
      ),
    );
  const rows = await db
    .update(thread)
    .set({ unreadCount: UNREAD_RECOUNT })
    .where(target)
    .returning({ mailboxId: thread.mailboxId });
  const type = NOT_INBOX_VIEWS.has(view) ? "mailbox_changed" : "mailbox_read";
  for (const mailboxId of uniq(rows.map((r) => r.mailboxId))) {
    await emitShared(ctx, mailboxId, [{ type, mailboxId }]);
  }
  return rows.length;
}

// Permanently delete threads of the actor's mailbox with all their messages
// and blobs. READ and WRITE. One mailbox_changed to the audience.
export async function deleteThreads(
  ctx: OpsCtx,
  actor: Actor,
  threadIds: string[],
): Promise<number> {
  need(actor, CHANGE_STATE);
  const { env, db } = ctx;
  const ids: string[] = [];
  for (const part of chunk(uniq(threadIds))) {
    const rows = await db
      .select({ id: thread.id })
      .from(thread)
      .where(and(inArray(thread.id, part), eq(thread.mailboxId, actor.mailboxId)));
    ids.push(...rows.map((r) => r.id));
  }
  if (ids.length === 0) throw new AppError("not_found", "This conversation no longer exists.");
  await deleteBlobs(env, await collectThreadBlobKeys(db, ids));
  await deleteThreadsByIds(db, ids);
  await emitShared(ctx, actor.mailboxId, [{ type: "mailbox_changed", mailboxId: actor.mailboxId }]);
  return ids.length;
}

// ─── Message state ──────────────────────────────────────────────────────────

// Bits to clear, then bits to set: flags = (flags & ~remove) | add. An IMAP
// STORE "replace" is remove = every client-visible bit, add = the new set.
export interface FlagChange {
  add?: number;
  remove?: number;
}

export interface MessageFlags {
  messageId: string;
  threadId: string;
  flags: number;
}

// Change flag bits on messages of the actor's mailbox. Every bit is state the
// whole mailbox shares, so changing any of them (seen and starred included)
// needs READ and WRITE; a call that would leave every row as it is only reads
// and needs READ (IMAP clearing a \Deleted nobody set while filing). Touching
// TRASH sets trashedAt with the flag (kept when it was already set) and clears
// it with the flag. SEEN/TRASH changes recount the thread badge. Emits per thread whose messages actually
// changed: thread_read when SEEN was asked for (read = the thread has no unread
// left), thread_updated when any other bit was. Unknown ids are skipped; none
// found is not_found.
export async function updateMessageFlags(
  ctx: OpsCtx,
  actor: Actor,
  messageIds: string[],
  change: FlagChange,
): Promise<MessageFlags[]> {
  const add = change.add ?? 0;
  const remove = change.remove ?? 0;
  const touched = add | remove;
  need(actor, Perm.READ);
  const write = touched !== 0 && has(actor.perms, CHANGE_STATE);
  const { db } = ctx;
  const ids = uniq(messageIds);
  if (ids.length === 0) return [];

  const next = sql`(${message.flags} & ${~remove}) | ${add}`;
  const set: { flags: SQL; trashedAt?: SQL | null } = { flags: next };
  // Only rows this write changes are written and announced: a no-op (IMAP
  // clearing a \Deleted that isn't set) would otherwise tell everyone.
  let differs = sql`${next} <> ${message.flags}`;
  if (add & Flag.TRASH) {
    set.trashedAt = sql`case when (${message.flags} & ${Flag.TRASH}) = 0 then ${nowSec()} else coalesce(${message.trashedAt}, ${nowSec()}) end`;
    differs = or(differs, isNull(message.trashedAt))!;
  } else if (remove & Flag.TRASH) {
    set.trashedAt = null;
    differs = or(differs, isNotNull(message.trashedAt))!;
  }

  const cols = { messageId: message.id, threadId: message.threadId, flags: message.flags };
  const rows: MessageFlags[] = [];
  const changed: MessageFlags[] = [];
  for (const part of chunk(ids)) {
    const scope = and(inArray(message.id, part), eq(message.mailboxId, actor.mailboxId));
    if (touched && !write) {
      const [would] = await db
        .select({ id: message.id })
        .from(message)
        .where(and(scope, differs))
        .limit(1);
      if (would) throw forbidden();
    }
    const out = write
      ? await db.update(message).set(set).where(and(scope, differs)).returning(cols)
      : [];
    changed.push(...out);
    rows.push(...out);
    if (out.length < part.length) {
      const done = new Set(out.map((r) => r.messageId));
      const rest = await db.select(cols).from(message).where(scope);
      rows.push(...rest.filter((r) => !done.has(r.messageId)));
    }
  }
  if (rows.length === 0) throw new AppError("not_found", "This message no longer exists.");
  if (changed.length === 0) return rows;

  const threadIds = uniq(changed.map((r) => r.threadId));
  const unread =
    touched & (Flag.SEEN | Flag.TRASH) ? await recountUnread(db, threadIds) : new Map();
  const evts: HubEvent[] = [];
  for (const threadId of threadIds) {
    if (touched & Flag.SEEN) {
      evts.push({
        type: "thread_read",
        mailboxId: actor.mailboxId,
        threadId,
        read: (unread.get(threadId) ?? 0) === 0,
      });
    }
    if (touched & ~Flag.SEEN) {
      evts.push({ type: "thread_updated", mailboxId: actor.mailboxId, threadId });
    }
  }
  await emitShared(ctx, actor.mailboxId, evts);
  return rows;
}

// Permanently delete messages of the actor's mailbox (removeMessages), READ
// and WRITE.
// One mailbox_changed to the audience.
export async function deleteMessages(
  ctx: OpsCtx,
  actor: Actor,
  messageIds: string[],
): Promise<{ deleted: number; deletedThreadIds: string[] }> {
  need(actor, CHANGE_STATE);
  const { env, db } = ctx;
  const ids: string[] = [];
  for (const part of chunk(uniq(messageIds))) {
    const rows = await db
      .select({ id: message.id })
      .from(message)
      .where(and(inArray(message.id, part), eq(message.mailboxId, actor.mailboxId)));
    ids.push(...rows.map((r) => r.id));
  }
  if (ids.length === 0) throw new AppError("not_found", "This message no longer exists.");
  const { deletedThreadIds } = await removeMessages(env, db, ids);
  await emitShared(ctx, actor.mailboxId, [{ type: "mailbox_changed", mailboxId: actor.mailboxId }]);
  return { deleted: ids.length, deletedThreadIds };
}

// ─── Labels ─────────────────────────────────────────────────────────────────

export type LabelTarget = { threadId: string } | { messageId: string };

// Attach or detach a label of the actor's mailbox on one message or on every
// message of a thread. READ and WRITE. A label outside the mailbox is not_found; a
// target in another mailbox is bad_request. thread_updated to the audience.
export async function setLabel(
  ctx: OpsCtx,
  actor: Actor,
  labelId: string,
  target: LabelTarget,
  attached: boolean,
): Promise<void> {
  need(actor, CHANGE_STATE);
  const { db } = ctx;
  const lab = await db.query.label.findFirst({
    where: and(eq(label.id, labelId), eq(label.mailboxId, actor.mailboxId)),
    columns: { id: true },
  });
  if (!lab) throw new AppError("not_found", "This label no longer exists.");

  let threadId: string;
  let messageIds: string[];
  if ("messageId" in target) {
    const msg = await db.query.message.findFirst({
      where: eq(message.id, target.messageId),
      columns: { id: true, mailboxId: true, threadId: true },
    });
    if (!msg) throw new AppError("not_found", "This message no longer exists.");
    if (msg.mailboxId !== actor.mailboxId) {
      throw new AppError(
        "bad_request",
        "That label belongs to a different mailbox than the message.",
      );
    }
    threadId = msg.threadId;
    messageIds = [msg.id];
  } else {
    const th = await db.query.thread.findFirst({
      where: eq(thread.id, target.threadId),
      columns: { id: true, mailboxId: true },
    });
    if (!th) throw new AppError("not_found", "This conversation no longer exists.");
    if (th.mailboxId !== actor.mailboxId) {
      throw new AppError(
        "bad_request",
        "That label belongs to a different mailbox than the conversation.",
      );
    }
    threadId = th.id;
    messageIds = (
      await db
        .select({ id: message.id })
        .from(message)
        .where(and(eq(message.threadId, th.id), eq(message.mailboxId, actor.mailboxId)))
    ).map((m) => m.id);
  }
  if (messageIds.length === 0) return;

  // Two binds per inserted row.
  for (const part of chunk(messageIds, 45)) {
    if (attached) {
      await db
        .insert(messageLabel)
        .values(part.map((messageId) => ({ messageId, labelId })))
        .onConflictDoNothing();
    } else {
      await db
        .delete(messageLabel)
        .where(and(eq(messageLabel.labelId, labelId), inArray(messageLabel.messageId, part)));
    }
  }
  await emitShared(ctx, actor.mailboxId, [
    { type: "thread_updated", mailboxId: actor.mailboxId, threadId },
  ]);
}

// Attach labels of the actor's mailbox to many of its messages at once. READ and
// WRITE. Labels and messages outside the mailbox are skipped. thread_updated to
// the audience for each thread that gained a label.
export async function labelMessages(
  ctx: OpsCtx,
  actor: Actor,
  labelIds: string[],
  messageIds: string[],
): Promise<void> {
  need(actor, CHANGE_STATE);
  const { db } = ctx;
  const labels = await db
    .select({ id: label.id })
    .from(label)
    .where(and(eq(label.mailboxId, actor.mailboxId), inArray(label.id, uniq(labelIds))));
  const touched = new Set<string>();
  for (const part of chunk(uniq(messageIds), 45)) {
    const rows = await db
      .select({ id: message.id, threadId: message.threadId })
      .from(message)
      .where(and(inArray(message.id, part), eq(message.mailboxId, actor.mailboxId)));
    if (rows.length === 0) continue;
    const threadOf = new Map(rows.map((r) => [r.id, r.threadId]));
    for (const { id: labelId } of labels) {
      const added = await db
        .insert(messageLabel)
        .values(rows.map((r) => ({ messageId: r.id, labelId })))
        .onConflictDoNothing()
        .returning({ messageId: messageLabel.messageId });
      for (const a of added) touched.add(threadOf.get(a.messageId)!);
    }
  }
  await emitShared(
    ctx,
    actor.mailboxId,
    [...touched].map((threadId) => ({
      type: "thread_updated",
      mailboxId: actor.mailboxId,
      threadId,
    })),
  );
}

// ─── Personal filing ────────────────────────────────────────────────────────

// File threads into one of the user's folders (a move: replaces any earlier
// folder of theirs). Filing is personal, so READ on each thread's mailbox is
// enough and only the user hears about it. A folder that isn't theirs is
// not_found; unknown threads are skipped.
export async function fileThreads(
  ctx: OpsCtx,
  userId: string,
  folderId: string,
  threadIds: string[],
): Promise<void> {
  const { db } = ctx;
  const f = await db.query.folder.findFirst({
    where: and(eq(folder.id, folderId), eq(folder.userId, userId)),
    columns: { id: true },
  });
  if (!f) throw new AppError("not_found", "Not found.");

  const byMailbox = new Map<string, string[]>();
  for (const part of chunk(uniq(threadIds))) {
    const rows = await db
      .select({ id: thread.id, mailboxId: thread.mailboxId })
      .from(thread)
      .where(inArray(thread.id, part));
    for (const r of rows) byMailbox.set(r.mailboxId, [...(byMailbox.get(r.mailboxId) ?? []), r.id]);
  }
  for (const mailboxId of byMailbox.keys()) await requirePerm(db, userId, mailboxId, Perm.READ);

  // Four binds per row plus two for the update; one batch, so it all lands or none.
  const filedAt = new Date();
  const [first, ...rest] = chunk([...byMailbox.values()].flat(), 20).map((part) =>
    db
      .insert(threadFolder)
      .values(part.map((threadId) => ({ userId, threadId, folderId, filedAt })))
      .onConflictDoUpdate({
        target: [threadFolder.userId, threadFolder.threadId],
        set: { folderId, filedAt },
      }),
  );
  if (first) await db.batch([first, ...rest]);
  await emitPersonal(ctx, userId, byMailbox);
}

// Take threads out of the user's folders (out of `folderId` only, when given),
// back into their mailbox views. Only the user hears about it.
export async function unfileThreads(
  ctx: OpsCtx,
  userId: string,
  threadIds: string[],
  folderId?: string,
): Promise<void> {
  const { db } = ctx;
  const byMailbox = new Map<string, string[]>();
  for (const part of chunk(uniq(threadIds))) {
    const rows = await db
      .delete(threadFolder)
      .where(
        and(
          eq(threadFolder.userId, userId),
          inArray(threadFolder.threadId, part),
          folderId ? eq(threadFolder.folderId, folderId) : undefined,
        ),
      )
      .returning({ threadId: threadFolder.threadId });
    if (rows.length === 0) continue;
    const owners = await db
      .select({ id: thread.id, mailboxId: thread.mailboxId })
      .from(thread)
      .where(
        inArray(
          thread.id,
          rows.map((r) => r.threadId),
        ),
      );
    for (const r of owners)
      byMailbox.set(r.mailboxId, [...(byMailbox.get(r.mailboxId) ?? []), r.id]);
  }
  await emitPersonal(ctx, userId, byMailbox);
}
