import { type DB, makeDB } from "@cfmail/db";
import {
  domain,
  draft,
  mailbox,
  message,
  rateLimitCounter,
  reminder,
  thread,
  user,
} from "@cfmail/db/schema";
import { has, isBanActive, Perm } from "@cfmail/shared/permissions";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, not, or } from "drizzle-orm";
import type { Env } from "./env.ts";
import { AppError } from "./errors.ts";
import { broadcastToMailbox, broadcastToUsers } from "./hub.ts";
import { backfillRfc822Size } from "./imap/store.ts";
import { collectThreadBlobKeys, deleteBlobs, deleteThreadsByIds } from "./mail/blobs.ts";
import { checkDomainHealth } from "./mail/dns.ts";
import { pushToUsers } from "./mail/push.ts";
import { buildQuote } from "./mail/quote.ts";
import { sendFromMailbox } from "./mail/send.ts";
import { hasMessage, removeMessages, TRASHED_MSG } from "./mail/thread-ops.ts";
import { refreshTrackerList } from "./mail/trackers.ts";
import { markMailboxPurge } from "./mailbox-purge.ts";
import { resolveAccess } from "./permissions.ts";
import { enforceRateLimit } from "./rate-limit.ts";

const DNS_RECHECK_INTERVAL_MS = 60 * 60 * 1000;
const DNS_BATCH_LIMIT = 10;
// Threads trashed longer than this are permanently purged by the cron.
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TRASH_PURGE_LIMIT = 500;
// Service mailboxes keep mail for a fixed window, then the cron purges it —
// there is no user inbox, so retention is automatic rather than user-driven.
const SERVICE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SERVICE_PURGE_LIMIT = 500;
// Background mailbox purge (admin empty/delete). A synchronous cascade-delete of
// a large mailbox exceeds D1's per-statement limits, so the cron drains it over
// many ticks. Stay well within the Worker's per-invocation budgets:
//  - BATCH < 100 keeps each delete (ids plus the empty cutoff) under D1's
//    100-param cap and keeps the per-statement cascade (messages/attachments +
//    FTS triggers) small.
//  - PER_TICK is a GLOBAL drain budget (threads or messages) shared across all
//    pending mailboxes, so the whole pass costs ~PER_TICK/BATCH * ~5 subrequests
//    regardless of how many mailboxes are pending — far below the
//    1000-subrequest limit, alongside the rest of the cron.
const MAILBOX_PURGE_MAILBOXES = 5;
const MAILBOX_PURGE_BATCH = 90;
const MAILBOX_PURGE_PER_TICK = 1000;
// How many due scheduled sends to dispatch per cron tick.
const SCHEDULED_SEND_LIMIT = 50;
// A dispatching send holds its row this long (scheduledFor pushed ahead), so an
// overlapping tick skips it; a tick that dies mid-send leaves it to a later one.
const SCHEDULED_SEND_LEASE_MS = 15 * 60 * 1000;
// How many due reminders to fire per cron tick.
const REMINDER_LIMIT = 100;
// A failing scheduled send is retried on subsequent ticks up to this many times
// before it's marked failed.
const SCHEDULED_SEND_MAX_ATTEMPTS = 3;

// Each top-level cron job is isolated: one throwing must not silently skip the
// rest of the tick (the whole run sits under a single waitUntil).
async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error(`cron step failed: ${name}`, err);
  }
}

export async function runCron(env: Env, now: Date): Promise<void> {
  const db = makeDB(env.DB);

  await step("scheduled-sends", () => dispatchScheduledSends(env, db, now));
  await step("reminders", () => dispatchReminders(env, db, now));
  await step("expire-temp-mailboxes", () => expireTempMailboxes(env, db, now));
  await step("purge-trash", () => purgeStaleTrash(env, db, now));
  await step("purge-service-retention", () => purgeStaleServiceThreads(env, db, now));
  await step("purge-pending-mailboxes", () => purgePendingMailboxes(env, db, now));
  await step("prune-rate-limit-counters", () => pruneRateLimitCounters(db, now));
  await step("dns-recheck", () => recheckDomains(db, now));
  await step("tracker-list", () => refreshTrackerList(db, now));
  await step("rfc822-size-backfill", () => backfillRfc822Size(env, db));
}

// Expired temp mailboxes go through the same background purge as admin/owner
// deletes: mark pending (the mailbox reads as gone at once), let the cron's
// purgePendingMailboxes drain threads/blobs in bounded batches. The pending
// filter keeps a mailbox from being re-marked (and re-broadcast) every tick.
async function expireTempMailboxes(env: Env, db: DB, now: Date): Promise<void> {
  const expired = await db
    .select({ id: mailbox.id })
    .from(mailbox)
    .where(
      and(
        eq(mailbox.type, "temp"),
        isNotNull(mailbox.expiresAt),
        lte(mailbox.expiresAt, now),
        isNull(mailbox.pendingPurge),
      ),
    )
    .limit(100);

  await Promise.all(
    expired.map(async (mb) => {
      await markMailboxPurge(db, mb.id, "delete");
      await broadcastToMailbox(env, db, mb.id, { type: "mailbox_expired", mailboxId: mb.id });
    }),
  );
}

// Purge trash past the retention window: whole trashed threads (deleting the
// thread cascades to its messages/attachments; R2 blobs have no cascade, so
// they go first), then messages trashed on their own inside a thread that
// stayed out of the trash.
async function purgeStaleTrash(env: Env, db: DB, now: Date): Promise<void> {
  const trashCutoff = new Date(now.getTime() - TRASH_RETENTION_MS);
  const staleTrash = await db
    .select({ id: thread.id })
    .from(thread)
    .where(and(eq(thread.trashed, true), lte(thread.trashedAt, trashCutoff)))
    .limit(TRASH_PURGE_LIMIT);
  if (staleTrash.length) {
    const ids = staleTrash.map((t) => t.id);
    await deleteBlobs(env, await collectThreadBlobKeys(db, ids));
    await deleteThreadsByIds(db, ids);
  }

  const staleMessages = await db
    .select({ id: message.id })
    .from(message)
    .innerJoin(thread, eq(message.threadId, thread.id))
    .where(and(lte(message.trashedAt, trashCutoff), TRASHED_MSG, eq(thread.trashed, false)))
    .limit(TRASH_PURGE_LIMIT);
  if (staleMessages.length) {
    await removeMessages(
      env,
      db,
      staleMessages.map((m) => m.id),
    );
  }
}

// Purge service-mailbox threads older than the retention window. Threads
// whose newest message predates the cutoff are fully aged out.
async function purgeStaleServiceThreads(env: Env, db: DB, now: Date): Promise<void> {
  const svcCutoff = new Date(now.getTime() - SERVICE_RETENTION_MS);
  const staleSvc = await db
    .select({ id: thread.id })
    .from(thread)
    .innerJoin(mailbox, eq(thread.mailboxId, mailbox.id))
    .where(and(eq(mailbox.type, "service"), lte(thread.lastMsgAt, svcCutoff)))
    .limit(SERVICE_PURGE_LIMIT);
  if (!staleSvc.length) return;

  const ids = staleSvc.map((t) => t.id);
  const keys = await collectThreadBlobKeys(db, ids);
  await deleteBlobs(env, keys);
  await deleteThreadsByIds(db, ids);
}

// App rate-limit counters (rate-limit.ts) are one row per key; drop rows whose
// window ended over a day ago so IP-keyed rows don't accumulate forever.
async function pruneRateLimitCounters(db: DB, now: Date): Promise<void> {
  const cutoff = now.getTime() - 24 * 60 * 60 * 1000;
  await db.delete(rateLimitCounter).where(lt(rateLimitCounter.windowStart, cutoff));
}

async function recheckDomains(db: DB, now: Date): Promise<void> {
  const stale = new Date(now.getTime() - DNS_RECHECK_INTERVAL_MS);
  const dueDomains = await db
    .select({ id: domain.id, name: domain.name })
    .from(domain)
    .where(or(isNull(domain.lastCheckedAt), lte(domain.lastCheckedAt, stale)))
    .limit(DNS_BATCH_LIMIT);

  await Promise.all(
    dueDomains.map(async (d) => {
      try {
        const health = await checkDomainHealth(d.name);
        await db
          .update(domain)
          .set({ ...health, lastCheckedAt: now })
          .where(eq(domain.id, d.id));
      } catch (err) {
        console.error(`dns check failed for ${d.name}`, err);
      }
    }),
  );
}

// Drain mailboxes an admin marked for background purge (empty/delete). Each tick
// spends a bounded budget across the pending mailboxes; blobs go first (no FK
// cascade), then the rows. When a mailbox is fully drained it's finalized: an
// "empty" clears the flag, a "delete" drops the row — each only if the mark is
// still the one this pass drained. The rest carry over to the next tick.
// Awaits here are intentionally sequential: each batch is bounded by a shared
// per-tick budget and a batch must commit before the next select runs.
/* eslint-disable no-await-in-loop */
async function purgePendingMailboxes(env: Env, db: DB, now: Date): Promise<void> {
  const pending = await db
    .select({
      id: mailbox.id,
      pendingPurge: mailbox.pendingPurge,
      pendingPurgeAt: mailbox.pendingPurgeAt,
    })
    .from(mailbox)
    .where(isNotNull(mailbox.pendingPurge))
    .limit(MAILBOX_PURGE_MAILBOXES);

  let budget = MAILBOX_PURGE_PER_TICK;
  for (const mb of pending) {
    const cutoff = mb.pendingPurgeAt ?? now;
    const spent =
      mb.pendingPurge === "delete"
        ? await drainMailbox(env, db, mb.id, budget)
        : await drainMailboxBefore(env, db, mb.id, cutoff, budget);
    // Ran out of this tick's budget mid-mailbox: leave it flagged, resume next tick.
    if (spent === null) break;
    budget -= spent;

    if (mb.pendingPurge === "delete") {
      await db
        .delete(mailbox)
        .where(and(eq(mailbox.id, mb.id), eq(mailbox.pendingPurge, "delete")));
    } else {
      // A re-mark during the drain moved the cutoff (or "delete" took over):
      // leave the flag for the pass that covers it.
      await db
        .update(mailbox)
        .set({ pendingPurge: null, pendingPurgeAt: null })
        .where(
          and(
            eq(mailbox.id, mb.id),
            eq(mailbox.pendingPurge, "empty"),
            or(isNull(mailbox.pendingPurgeAt), lte(mailbox.pendingPurgeAt, cutoff)),
          ),
        );
    }
  }
}

// Delete every thread of a mailbox (cascading to messages/attachments). Returns
// what it spent, or null when the budget ran out first.
async function drainMailbox(
  env: Env,
  db: DB,
  mailboxId: string,
  budget: number,
): Promise<number | null> {
  let spent = 0;
  while (spent < budget) {
    const batch = await db
      .select({ id: thread.id })
      .from(thread)
      .where(eq(thread.mailboxId, mailboxId))
      .limit(MAILBOX_PURGE_BATCH);
    if (!batch.length) return spent;
    const ids = batch.map((t) => t.id);
    await deleteBlobs(env, await collectThreadBlobKeys(db, ids));
    await deleteThreadsByIds(db, ids);
    spent += ids.length;
  }
  return null;
}

// Empty a mailbox of the mail created by the cutoff, keeping what delivery
// added since: threads with nothing newer go whole (cheap, the bulk of it), then
// the older messages of threads that got new mail are removed one by one and
// those threads reconciled. Returns what it spent, or null when out of budget.
async function drainMailboxBefore(
  env: Env,
  db: DB,
  mailboxId: string,
  cutoff: Date,
  budget: number,
): Promise<number | null> {
  const olderOnly = and(
    eq(thread.mailboxId, mailboxId),
    not(hasMessage(gt(message.createdAt, cutoff))),
  );
  let spent = 0;
  while (spent < budget) {
    const batch = await db
      .select({ id: thread.id })
      .from(thread)
      .where(olderOnly)
      .limit(MAILBOX_PURGE_BATCH);
    if (!batch.length) break;
    const ids = batch.map((t) => t.id);
    // Only the older mail's blobs, and the delete re-checks the thread: a reply
    // landing in between keeps its thread (and blobs) for the per-message pass.
    await deleteBlobs(env, await collectThreadBlobKeys(db, ids, cutoff));
    await db.delete(thread).where(and(inArray(thread.id, ids), olderOnly));
    spent += ids.length;
  }
  while (spent < budget) {
    const batch = await db
      .select({ id: message.id })
      .from(message)
      .where(and(eq(message.mailboxId, mailboxId), lte(message.createdAt, cutoff)))
      .limit(MAILBOX_PURGE_BATCH);
    if (!batch.length) return spent;
    await removeMessages(
      env,
      db,
      batch.map((m) => m.id),
    );
    spent += batch.length;
  }
  return null;
}
/* eslint-enable no-await-in-loop */

// Fire reminders whose time has arrived: mark them fired, push a notification to
// the owner's devices, and broadcast over SSE so the bell updates live. The claim
// only takes a row still pending at the time selected, so a dismissal, a
// reschedule or an overlapping tick wins; a user who lost read access to the
// mailbox gets the reminder dismissed silently. A per-row failure is logged but
// never aborts the batch.
async function dispatchReminders(env: Env, db: DB, now: Date): Promise<void> {
  const due = await db
    .select()
    .from(reminder)
    .where(and(eq(reminder.status, "pending"), lte(reminder.remindAt, now)))
    .orderBy(asc(reminder.remindAt))
    .limit(REMINDER_LIMIT);

  await Promise.all(
    due.map(async (row) => {
      try {
        const access = await resolveAccess(db, row.userId, row.mailboxId);
        const readable = !!access && has(access.perms, Perm.READ);
        const [claimed] = await db
          .update(reminder)
          .set(
            readable
              ? { status: "fired", firedAt: now, updatedAt: now }
              : { status: "done", updatedAt: now },
          )
          .where(
            and(
              eq(reminder.id, row.id),
              eq(reminder.status, "pending"),
              eq(reminder.remindAt, row.remindAt),
            ),
          )
          .returning({ id: reminder.id });
        if (!claimed || !readable) return;

        await broadcastToUsers(env, [row.userId], {
          type: "reminder_fired",
          reminderId: row.id,
          mailboxId: row.mailboxId,
          threadId: row.threadId,
          subject: row.subject,
          note: row.note ?? undefined,
        });

        await pushToUsers(db, [row.userId], {
          title: row.kind === "follow_up" ? "No reply yet" : "Reminder",
          body: row.subject || "(no subject)",
          url: `/app/m/${row.mailboxId}/t/${row.threadId}`,
          threadId: row.threadId,
        });
      } catch (err) {
        console.error(`reminder dispatch failed for ${row.id}`, err);
      }
    }),
  );
}

// Dispatch drafts whose scheduled send time has arrived. Each is sent through
// the normal outbound path with its stored payload, then the draft is deleted.
// A send that throws is retried on later ticks; after a few failures the row is
// reverted to an editable draft, flagged with the error, and the author warned.
async function dispatchScheduledSends(env: Env, db: DB, now: Date): Promise<void> {
  const due = await db
    .select({ id: draft.id, scheduledFor: draft.scheduledFor })
    .from(draft)
    .where(and(isNotNull(draft.scheduledFor), lte(draft.scheduledFor, now)))
    .orderBy(asc(draft.scheduledFor))
    .limit(SCHEDULED_SEND_LIMIT);

  await Promise.all(due.map((d) => dispatchScheduledSend(env, db, d.id, d.scheduledFor!, now)));
}

type ScheduledDraft = typeof draft.$inferSelect;

async function dispatchScheduledSend(
  env: Env,
  db: DB,
  id: string,
  dueAt: Date,
  now: Date,
): Promise<void> {
  // Claim the row by moving it out of the due set for the lease. Only one tick
  // wins; an edit or cancel since the select makes the claim miss.
  const leaseUntil = new Date(now.getTime() + SCHEDULED_SEND_LEASE_MS);
  const [row] = await db
    .update(draft)
    .set({ scheduledFor: leaseUntil })
    .where(and(eq(draft.id, id), eq(draft.scheduledFor, dueAt)))
    .returning();
  if (!row) return;
  const leased = and(eq(draft.id, id), eq(draft.scheduledFor, leaseUntil));
  const payload = row.scheduledPayload;
  // A scheduled row without a payload is corrupt — unschedule it rather than
  // loop on it every tick.
  if (!payload) {
    await db.update(draft).set({ scheduledFor: null }).where(leased);
    return;
  }

  let sent: Awaited<ReturnType<typeof sendFromMailbox>>;
  try {
    // Re-checked at send time: access, a ban, or the mailbox itself can be gone
    // since the draft was scheduled.
    await assertMaySend(db, row.userId, payload.mailboxId);
    await enforceRateLimit(db, "send", row.userId, 60, 60 * 60 * 1000);
    const quote = payload.quote ? await buildQuote(env, db, row.userId, payload.quote) : undefined;
    sent = await sendFromMailbox(env, db, row.userId, payload, quote);
  } catch (err) {
    await failScheduledSend(env, db, row, dueAt, leased, err, now);
    return;
  }

  // Delivered: cleanup is best-effort and must never put the row back in line.
  // The draft goes first (if that fails it's at least unscheduled), then the
  // temp upload blobs the send consumed (they live in the new .eml).
  try {
    await db.delete(draft).where(eq(draft.id, row.id));
    // The send's own message_sent went out before the row was gone; say it again
    // so the author's Drafts list refetches without it.
    await broadcastToUsers(env, [row.userId], {
      type: "message_sent",
      mailboxId: payload.mailboxId,
      messageId: sent.messageId,
      threadId: sent.threadId,
    });
  } catch (err) {
    console.error(`scheduled send ${row.id}: delivered, but the draft could not be deleted`, err);
    await db
      .update(draft)
      .set({ scheduledFor: null, scheduledPayload: null })
      .where(eq(draft.id, row.id))
      .catch((e: unknown) => console.error(`scheduled send ${row.id}: unschedule failed`, e));
  }
  // It went out, but not as written (a recipient refused, PGP downgraded). No
  // compose window is open to show that, so leave it as a reminder on the sent
  // thread, which this same tick fires (bell, toast, push).
  if (sent.pgpWarning) {
    await db
      .insert(reminder)
      .values({
        id: crypto.randomUUID(),
        userId: row.userId,
        mailboxId: payload.mailboxId,
        threadId: sent.threadId,
        messageId: sent.messageId,
        kind: "manual",
        remindAt: now,
        subject: payload.subject,
        note: `Scheduled send: ${sent.pgpWarning}`,
      })
      .catch((e: unknown) => console.error(`scheduled send ${row.id}: warning not recorded`, e));
  }
  const prefix = `draft/${row.userId}/`;
  const uploads = (payload.attachments ?? [])
    .map((a) => a.r2Key)
    .filter((k) => k.startsWith(prefix));
  if (uploads.length) {
    await env.BLOBS.delete(uploads).catch((e: unknown) =>
      console.error(`scheduled send ${row.id}: upload cleanup failed`, e),
    );
  }
}

async function assertMaySend(db: DB, userId: string, mailboxId: string): Promise<void> {
  const access = await resolveAccess(db, userId, mailboxId);
  if (!access || !has(access.perms, Perm.WRITE)) {
    throw new AppError("forbidden", "You can no longer send from this mailbox.");
  }
  const u = await db.query.user.findFirst({
    where: eq(user.id, userId),
    columns: { banned: true, banExpires: true },
  });
  if (!u || isBanActive(u)) throw new AppError("forbidden", "This account is suspended.");
}

async function failScheduledSend(
  env: Env,
  db: DB,
  row: ScheduledDraft,
  dueAt: Date,
  leased: ReturnType<typeof and>,
  err: unknown,
  now: Date,
): Promise<void> {
  // Over the hourly send limit: wait for a later tick without spending an attempt.
  if (err instanceof AppError && err.code === "rate_limited") {
    await db.update(draft).set({ scheduledFor: dueAt }).where(leased);
    return;
  }
  const detail = err instanceof Error ? err.message : String(err);
  const attempts = row.scheduledAttempts + 1;
  console.error(
    `scheduled send failed for draft ${row.id} (attempt ${attempts}/${SCHEDULED_SEND_MAX_ATTEMPTS})`,
    err,
  );
  // Lost access is final; retrying can't bring it back.
  const final =
    attempts >= SCHEDULED_SEND_MAX_ATTEMPTS ||
    (err instanceof AppError && err.code === "forbidden");
  if (!final) {
    // Back to its original (past) time so the next tick retries it.
    await db.update(draft).set({ scheduledFor: dueAt, scheduledAttempts: attempts }).where(leased);
    return;
  }
  // Out of retries — revert to an editable draft, flag the failure, warn.
  await db
    .update(draft)
    .set({
      scheduledFor: null,
      scheduledPayload: null,
      scheduledAttempts: attempts,
      scheduledError: detail,
      updatedAt: now,
    })
    .where(leased);
  await broadcastToUsers(env, [row.userId], {
    type: "scheduled_send_failed",
    mailboxId: row.mailboxId,
    draftId: row.id,
    error: detail,
  });
}
