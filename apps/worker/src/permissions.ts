import type { DB } from "@cfmail/db";
import { mailbox, mailboxMember } from "@cfmail/db/schema";
import { ALL_PERMS, has, Perm, type PermBit } from "@cfmail/shared/permissions";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { AppError } from "./errors.ts";

// Reusable predicates over the mailbox purge marker (schema: pending_purge).
// `notPurging` excludes both empty- and delete-pending mailboxes (no live
// content to show); `notDeletePending` only hides mailboxes being hard-deleted
// (their address is considered freed) while empty-pending ones stay listed.
export const mailboxNotPurging = isNull(mailbox.pendingPurge);
export const mailboxNotDeletePending = or(
  isNull(mailbox.pendingPurge),
  ne(mailbox.pendingPurge, "delete"),
);

// Sentinel mailbox id for the combined "All" view. Real ids are UUIDs, so this
// can never collide. Used by the threads/drafts list endpoints to aggregate
// across every mailbox the user can read instead of a single one.
export const ALL_MAILBOXES = "all";

export interface MailboxAccess {
  mailboxId: string;
  userId: string;
  perms: number;
  isOwner: boolean;
  // Mailbox is being emptied in the background: it still resolves (the user can
  // open it), but threads with no mail newer than this cutoff read as gone.
  // Mail delivered after it survives the drain and stays visible. Null otherwise.
  purgeCutoff: Date | null;
}

export async function resolveAccess(
  db: DB,
  userId: string,
  mailboxId: string,
): Promise<MailboxAccess | null> {
  const mb = await db.query.mailbox.findFirst({
    where: eq(mailbox.id, mailboxId),
    columns: { id: true, ownerUserId: true, pendingPurge: true, pendingPurgeAt: true },
  });
  if (!mb) return null;
  // A hard-delete in progress: treat the mailbox as already gone.
  if (mb.pendingPurge === "delete") return null;
  const purgeCutoff = mb.pendingPurge ? (mb.pendingPurgeAt ?? new Date()) : null;
  if (mb.ownerUserId === userId) {
    return { mailboxId, userId, perms: ALL_PERMS, isOwner: true, purgeCutoff };
  }
  const member = await db.query.mailboxMember.findFirst({
    where: and(eq(mailboxMember.mailboxId, mailboxId), eq(mailboxMember.userId, userId)),
    columns: { perms: true },
  });
  if (!member) return null;
  return { mailboxId, userId, perms: member.perms, isOwner: false, purgeCutoff };
}

// Every non-service mailbox the user can read (owned + member). Backs the
// combined "All" view; service mailboxes are key-driven and never user-facing.
// `combinedView` additionally drops mailboxes opted out of All Mail — pass it
// for the All Mail list/counts, not for surfaces the user filed into by hand
// (custom folders), which stay complete. `perm` raises the bar from READ to a
// stronger bit for bulk mutations over the combined view (owners always pass).
// `anyMembership` drops the bar entirely, for author-scoped rows (drafts) where
// the mailbox list is only a view filter.
export async function accessibleMailboxIds(
  db: DB,
  userId: string,
  opts?: { combinedView?: boolean; perm?: number; anyMembership?: boolean },
): Promise<string[]> {
  const bit = opts?.perm ?? Perm.READ;
  const memberWith = and(
    eq(mailboxMember.userId, userId),
    opts?.anyMembership ? undefined : sql`(${mailboxMember.perms} & ${bit}) = ${bit}`,
  );
  const rows = await db
    .selectDistinct({ id: mailbox.id })
    .from(mailbox)
    .leftJoin(
      mailboxMember,
      and(eq(mailboxMember.mailboxId, mailbox.id), eq(mailboxMember.userId, userId)),
    )
    .where(
      and(
        or(eq(mailbox.ownerUserId, userId), memberWith),
        ne(mailbox.type, "service"),
        mailboxNotPurging,
        opts?.combinedView ? eq(mailbox.excludeFromAll, false) : undefined,
      ),
    );
  return rows.map((r) => r.id);
}

// Every non-service, non-purging mailbox where the caller holds any bit, with
// those perms — for a transport that acts across every mailbox a user can reach
// and checks the bit each call needs (MCP). A zero-perm membership is no access.
export async function accessibleMailboxAccess(
  db: DB,
  userId: string,
): Promise<{ mailboxId: string; perms: number }[]> {
  const rows = await db
    .select({ id: mailbox.id, ownerUserId: mailbox.ownerUserId, perms: mailboxMember.perms })
    .from(mailbox)
    .leftJoin(
      mailboxMember,
      and(eq(mailboxMember.mailboxId, mailbox.id), eq(mailboxMember.userId, userId)),
    )
    .where(
      and(
        or(
          eq(mailbox.ownerUserId, userId),
          and(eq(mailboxMember.userId, userId), ne(mailboxMember.perms, 0)),
        ),
        ne(mailbox.type, "service"),
        mailboxNotPurging,
      ),
    );
  return rows.map((r) => ({
    mailboxId: r.id,
    perms: r.ownerUserId === userId ? ALL_PERMS : (r.perms ?? 0),
  }));
}

export async function requirePerm(
  db: DB,
  userId: string,
  mailboxId: string,
  bit: PermBit,
): Promise<MailboxAccess> {
  const access = await resolveAccess(db, userId, mailboxId);
  if (!access || !has(access.perms, bit)) {
    throw new AppError("forbidden", "You don't have permission to do that.");
  }
  return access;
}

// Load a mailbox-scoped entity by id, 404 if missing, then enforce mailbox
// RBAC — the "lookup → 404 → requirePerm" shape that backed every mutating
// mailbox route. Funnelling it here keeps the permission choke-point
// (invariant 2) impossible to skip and 404 messages uniform. Returns the full
// row so callers don't re-fetch, plus the resolved access for the shared
// mutation layer (mail/thread-ops.ts) to check finer bits against.
export async function requireEntity<
  T extends SQLiteTable & { id: SQLiteColumn; mailboxId: SQLiteColumn },
>(
  db: DB,
  userId: string,
  table: T,
  id: string,
  bit: PermBit,
): Promise<{ row: T["$inferSelect"]; access: MailboxAccess }> {
  const rows = await db.select().from(table).where(eq(table.id, id)).limit(1);
  const row = rows[0] as T["$inferSelect"] | undefined;
  if (!row) throw new AppError("not_found", "Not found.");
  const access = await requirePerm(db, userId, (row as { mailboxId: string }).mailboxId, bit);
  return { row, access };
}

export async function requireEntityAccess<
  T extends SQLiteTable & { id: SQLiteColumn; mailboxId: SQLiteColumn },
>(db: DB, userId: string, table: T, id: string, bit: PermBit): Promise<T["$inferSelect"]> {
  return (await requireEntity(db, userId, table, id, bit)).row;
}

// Everyone who sees a mailbox's shared state: its owner plus every member
// holding READ. Realtime fan-out goes to this set, since read/star/trash state
// lives on shared rows — the acting user alone would leave peers stale.
export async function mailboxAudience(db: DB, mailboxId: string): Promise<string[]> {
  const mb = await db.query.mailbox.findFirst({
    where: eq(mailbox.id, mailboxId),
    columns: { ownerUserId: true },
  });
  if (!mb) return [];
  const members = await db
    .select({ userId: mailboxMember.userId, perms: mailboxMember.perms })
    .from(mailboxMember)
    .where(eq(mailboxMember.mailboxId, mailboxId));
  return [
    ...new Set([
      mb.ownerUserId,
      ...members.filter((m) => has(m.perms, Perm.READ)).map((m) => m.userId),
    ]),
  ];
}
