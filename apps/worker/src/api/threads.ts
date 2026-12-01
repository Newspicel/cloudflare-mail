import { contactKey, draft, message, thread, threadSummary } from "@cfmail/db/schema";
import { CHANGE_STATE, has, Perm } from "@cfmail/shared/permissions";
import type { FolderCountsResponseDto, ThreadSummaryDto } from "@cfmail/shared/responses";
import { markAllRead, updateThread } from "@cfmail/shared/schemas";
import { and, asc, count, desc, eq, gt, inArray, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { AppError } from "../errors.ts";
import { generateThreadSummary } from "../mail/ai.ts";
import { bimiSenders } from "../mail/bimi.ts";
import {
  activeFor,
  deleteThreads,
  hasMessage,
  LIVE_MSG,
  MSG_DATE,
  markViewRead,
  SPAM_THREAD,
  STARRED_MSG,
  TRASH_THREAD,
  UNREAD_THREAD,
  updateThreads,
  viewFilter,
} from "../mail/thread-ops.ts";
import { requireUser } from "../middleware.ts";
import {
  ALL_MAILBOXES,
  accessibleMailboxIds,
  requireEntity,
  requireEntityAccess,
  requirePerm,
  resolveAccess,
} from "../permissions.ts";
import { cursorBefore, decodeCursor, nextCursor, parseLimit } from "./pagination.ts";
import { serializeMessage, serializeThread } from "./serialize.ts";
import { opsCtx, validate } from "./util.ts";

// A mailbox being emptied shows only threads holding mail delivered after the
// cutoff; everything older is on its way out.
function purgeSurvivors(cutoff: Date | null): SQL | undefined {
  return cutoff ? hasMessage(gt(message.createdAt, cutoff)) : undefined;
}

export function threadsRoutes() {
  const r = new Hono<AppBindings>()
    .use("*", requireUser)

    .get("/", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const mailboxId = c.req.query("mailboxId");
      if (!mailboxId) throw new HTTPException(400, { message: "Choose a mailbox." });

      // The combined "All" view spans every mailbox the user can read and hasn't
      // opted out of All Mail; a normal request is scoped (and permission-checked)
      // to a single mailbox.
      let scope: SQL;
      if (mailboxId === ALL_MAILBOXES) {
        const ids = await accessibleMailboxIds(db, user.id, { combinedView: true });
        if (ids.length === 0) return c.json({ threads: [] });
        scope = inArray(thread.mailboxId, ids);
      } else {
        const access = await requirePerm(db, user.id, mailboxId, Perm.READ);
        scope = and(eq(thread.mailboxId, mailboxId), purgeSurvivors(access.purgeCutoff))!;
      }

      const limit = parseLimit(c.req.query("limit"));
      const view = c.req.query("view") ?? "inbox";
      const cursor = decodeCursor(c.req.query("cursor"));
      // `unread=1` narrows any view to threads still holding unread inbound mail.
      const unreadOnly = c.req.query("unread") === "1";

      const where = and(
        scope,
        viewFilter(view, user.id),
        unreadOnly ? UNREAD_THREAD : undefined,
        cursorBefore(cursor, thread.lastMsgAt, thread.id),
      );
      const rows = await db
        .select()
        .from(thread)
        .where(where)
        // Keyset order must be deterministic: tie-break equal timestamps on id so
        // the cursor never straddles or repeats a row across pages.
        .orderBy(desc(thread.lastMsgAt), desc(thread.id))
        .limit(limit);
      const logos = await bimiSenders(
        db,
        rows.map((row) => row.id),
      );
      return c.json({
        threads: rows.map((row) => serializeThread(row, logos.get(row.id) ?? [])),
        nextCursor: nextCursor(rows, limit, (row) => ({ ts: row.lastMsgAt, id: row.id })),
      });
    })

    // Per-folder badge counts for the icon bar. `unread` is only meaningful for
    // the inbox/spam buckets; the rest report totals.
    .get("/counts", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const mailboxId = c.req.query("mailboxId");
      if (!mailboxId) throw new HTTPException(400, { message: "Choose a mailbox." });

      const isAll = mailboxId === ALL_MAILBOXES;
      let inMailbox: SQL;
      let draftIds: string[] = [];
      if (isAll) {
        const [allIds, ids] = await Promise.all([
          accessibleMailboxIds(db, user.id, { combinedView: true }),
          accessibleMailboxIds(db, user.id, { combinedView: true, anyMembership: true }),
        ]);
        if (ids.length === 0)
          return c.json({ counts: emptyCounts() } satisfies FolderCountsResponseDto);
        draftIds = ids;
        inMailbox = inArray(thread.mailboxId, allIds);
      } else {
        // A send-only (WRITE) member sees their own drafts' count and nothing of
        // the mailbox's threads.
        const access = await resolveAccess(db, user.id, mailboxId);
        if (!access || !(access.perms & (Perm.READ | Perm.WRITE))) {
          throw new AppError("forbidden", "You don't have permission to do that.");
        }
        inMailbox = has(access.perms, Perm.READ)
          ? and(eq(thread.mailboxId, mailboxId), purgeSurvivors(access.purgeCutoff))!
          : sql`0`;
      }

      const active = and(inMailbox, activeFor(user.id));
      const inSpam = and(inMailbox, SPAM_THREAD);

      // Every folder badge is a count over the same `thread` rows, so fold them
      // into one scan with conditional sums instead of nine separate COUNT(*)
      // round-trips. Each correlated EXISTS is evaluated once per row in that pass.
      const unread = UNREAD_THREAD;
      const inLive = hasMessage(and(eq(message.direction, "in"), LIVE_MSG));
      const aggP = db
        .select({
          inbox: sumIf(and(active, inLive)!),
          inboxUnread: sumIf(and(active, inLive, unread)!),
          sent: sumIf(and(active, hasMessage(and(eq(message.direction, "out"), LIVE_MSG)))!),
          marked: sumIf(and(active, hasMessage(and(STARRED_MSG, LIVE_MSG)))!),
          spam: sumIf(inSpam!),
          spamUnread: sumIf(and(inSpam, unread)!),
          trash: sumIf(TRASH_THREAD),
          all: count(),
        })
        .from(thread)
        .where(inMailbox);
      // Drafts are per-author and live in their own table; the "All" view counts
      // them across the same mailboxes the drafts list does, otherwise just the one.
      const draftWhere = isAll
        ? and(eq(draft.userId, user.id), inArray(draft.mailboxId, draftIds))
        : and(eq(draft.mailboxId, mailboxId), eq(draft.userId, user.id));
      const draftP = db.select({ c: count() }).from(draft).where(draftWhere);

      const [[agg], draftRows] = await Promise.all([aggP, draftP]);

      return c.json({
        counts: {
          inbox: { total: n(agg?.inbox), unread: n(agg?.inboxUnread) },
          drafts: { total: draftRows[0]?.c ?? 0, unread: 0 },
          sent: { total: n(agg?.sent), unread: 0 },
          marked: { total: n(agg?.marked), unread: 0 },
          spam: { total: n(agg?.spam), unread: n(agg?.spamUnread) },
          trash: { total: n(agg?.trash), unread: 0 },
          all: { total: n(agg?.all), unread: 0 },
        },
      } satisfies FolderCountsResponseDto);
    })

    // Mark every unread thread in one view of a mailbox read. Gated on READ and
    // WRITE like the per-thread PATCH: read state is shared by everyone on the mailbox.
    .post("/read-all", validate("json", markAllRead), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const { mailboxId, view } = c.req.valid("json");

      let ids: string[];
      if (mailboxId === ALL_MAILBOXES) {
        ids = await accessibleMailboxIds(db, user.id, {
          combinedView: true,
          perm: CHANGE_STATE,
        });
      } else {
        await requirePerm(db, user.id, mailboxId, CHANGE_STATE);
        ids = [mailboxId];
      }
      return c.json({ threads: await markViewRead(opsCtx(c), user.id, ids, view) });
    })

    .get("/:id", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");

      const th = await requireEntityAccess(db, user.id, thread, id, Perm.READ);

      const msgs = await db
        .select()
        .from(message)
        .where(and(eq(message.threadId, id), eq(message.mailboxId, th.mailboxId)))
        // By the time each card shows, so imported/backfilled mail (created
        // later than it was sent) still reads in conversation order.
        .orderBy(asc(MSG_DATE), asc(message.createdAt));

      // Attach the stored correspondent key for each inbound sender so the reader
      // can show which key verified a signature and its trust state. One batched
      // lookup keyed by lowercased From address.
      const senders = [
        ...new Set(
          msgs
            .filter((m) => m.direction === "in" && (m.pgpSigned || m.pgpEncrypted))
            .map((m) => m.fromAddr.toLowerCase()),
        ),
      ];
      const keyRows = senders.length
        ? await db.query.contactKey.findMany({
            where: and(eq(contactKey.mailboxId, th.mailboxId), inArray(contactKey.email, senders)),
            columns: { email: true, fingerprint: true, source: true, verified: true },
          })
        : [];
      const keyByEmail = new Map(keyRows.map((k) => [k.email, k]));
      const logos = await bimiSenders(db, [th.id]);

      return c.json({
        thread: serializeThread(th, logos.get(th.id) ?? []),
        messages: msgs.map((m) => {
          const k = m.direction === "in" ? keyByEmail.get(m.fromAddr.toLowerCase()) : undefined;
          return serializeMessage(
            m,
            k ? { fingerprint: k.fingerprint, source: k.source, verified: k.verified } : null,
          );
        }),
      });
    })

    // AI catch-up summary of a whole thread (best-effort, on-demand). READ only —
    // it just condenses messages the caller can already see.
    .post("/:id/summary", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const th = await requireEntityAccess(db, user.id, thread, id, Perm.READ);

      const mb = await db.query.mailbox.findFirst({
        where: (m) => eq(m.id, th.mailboxId),
        columns: { aiFeatures: true, aiTokenCap: true },
      });
      if (!mb?.aiFeatures)
        throw new HTTPException(403, { message: "AI features are turned off for this mailbox." });

      // Reuse a cached summary while the thread is unchanged: an arrival moves
      // `msgCount`, and a permanent delete drops the row (reconcileThreads).
      const cached = await db.query.threadSummary.findFirst({
        where: (s) => eq(s.threadId, id),
      });
      if (cached && cached.msgCount === th.msgCount) {
        return c.json({ bullets: cached.bullets } satisfies ThreadSummaryDto);
      }

      // Cap how many messages feed the model so a long thread can't blow the
      // budget; keep the most recent ones, oldest-first for chronological context.
      const msgs = await db
        .select({
          fromName: message.fromName,
          fromAddr: message.fromAddr,
          subject: message.subject,
          bodyText: message.bodyText,
        })
        .from(message)
        .where(and(eq(message.threadId, id), eq(message.mailboxId, th.mailboxId)))
        .orderBy(desc(message.createdAt))
        .limit(20);
      msgs.reverse();

      const bullets = await generateThreadSummary(
        c.env,
        db,
        th.mailboxId,
        mb.aiTokenCap ?? null,
        msgs.map((m) => ({
          from: m.fromName ? `${m.fromName} <${m.fromAddr}>` : m.fromAddr,
          subject: m.subject,
          body: m.bodyText ?? "",
        })),
      );
      // Only cache a real result — an empty list means generation failed or the
      // budget was exhausted, so leave it uncached to retry next time.
      if (bullets.length > 0) {
        await db
          .insert(threadSummary)
          .values({ threadId: id, bullets, msgCount: th.msgCount, updatedAt: new Date() })
          .onConflictDoUpdate({
            target: threadSummary.threadId,
            set: { bullets, msgCount: th.msgCount, updatedAt: new Date() },
          });
      }
      return c.json({ bullets } satisfies ThreadSummaryDto);
    })

    .patch("/:id", validate("json", updateThread), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");

      const { access } = await requireEntity(db, user.id, thread, id, CHANGE_STATE);
      const [state] = await updateThreads(opsCtx(c), access, [id], body);
      return c.json({
        trashed: state!.trashed,
        spam: state!.spam,
        unreadCount: state!.unreadCount,
      });
    })

    // Permanent delete: drop the thread for good (used by the Trash folder).
    // Deleting the row cascades to messages/attachments via FKs; R2 blobs have no
    // cascade, so collect and delete them first.
    .delete("/:id", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");

      const { access } = await requireEntity(db, user.id, thread, id, CHANGE_STATE);
      await deleteThreads(opsCtx(c), access, [id]);
      return c.json({ deleted: true });
    });

  return r;
}

function emptyCounts(): FolderCountsResponseDto["counts"] {
  const zero = { total: 0, unread: 0 };
  return {
    inbox: zero,
    drafts: zero,
    sent: zero,
    marked: zero,
    spam: zero,
    trash: zero,
    all: zero,
  };
}

// Conditional count for a single-scan badge aggregate, plus a guard coercing a
// nullable SUM (no matching rows → null) to a number.
const sumIf = (cond: SQL) => sql<number>`sum(case when ${cond} then 1 else 0 end)`;
const n = (v: number | null | undefined): number => Number(v ?? 0);
