import { folder, message, thread, threadSummary } from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { ALL_PERMS, Perm } from "@cfmail/shared/permissions";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import {
  deleteMessages,
  fileThreads,
  markViewRead,
  removeMessages,
  updateMessageFlags,
  updateThreads,
} from "../src/mail/thread-ops.ts";
import { applyMigrationsOnce, db, e, resetDb } from "./support/app.ts";
import { captureHub } from "./support/hub.ts";
import {
  grantMember,
  MAILBOX_ID,
  MEMBER_ID,
  OWNER_ID,
  seedBase,
  seedThread,
} from "./support/seed.ts";

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
  await grantMember(db(), Perm.READ, MAILBOX_ID, MEMBER_ID);
});

const ctx = () => ({ env: e as unknown as Env, db: db() });
const ownerActor = { userId: OWNER_ID, mailboxId: MAILBOX_ID, perms: ALL_PERMS };
const reader = { userId: MEMBER_ID, mailboxId: MAILBOX_ID, perms: Perm.READ };

async function msgRow(id: string) {
  return (await db().select().from(message).where(eq(message.id, id)))[0]!;
}
async function threadRow(id: string) {
  return (await db().select().from(thread).where(eq(thread.id, id)))[0]!;
}

describe("thread-ops — trash bookkeeping", () => {
  it("stamps trashedAt with the TRASH flag and clears it with the flag", async () => {
    const { threadId, messageId } = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    await updateMessageFlags(ctx(), ownerActor, [messageId], { add: Flag.TRASH });
    expect((await msgRow(messageId)).trashedAt).not.toBeNull();
    expect((await threadRow(threadId)).unreadCount).toBe(0);

    await updateMessageFlags(ctx(), ownerActor, [messageId], { remove: Flag.TRASH });
    expect((await msgRow(messageId)).trashedAt).toBeNull();
    expect((await threadRow(threadId)).unreadCount).toBe(1);
  });

  it("keeps a trashed thread's original trashedAt and clears it on the way to spam", async () => {
    const old = new Date(Date.now() - 5 * 86_400_000);
    const { threadId } = await seedThread(db(), MAILBOX_ID, { trashed: true, trashedAt: old });
    await updateThreads(ctx(), ownerActor, [threadId], { trashed: true });
    expect((await threadRow(threadId)).trashedAt?.getTime()).toBe(
      Math.floor(old.getTime() / 1000) * 1000,
    );

    await updateThreads(ctx(), ownerActor, [threadId], { spam: true });
    const th = await threadRow(threadId);
    expect([th.spam, th.trashed, th.trashedAt]).toEqual([true, false, null]);
  });

  it("restarts the clock for a thread re-trashed after leaving the trash", async () => {
    const stale = new Date(Date.now() - 90 * 86_400_000);
    const { threadId } = await seedThread(db(), MAILBOX_ID, { trashedAt: stale });
    await updateThreads(ctx(), ownerActor, [threadId], { trashed: true });
    expect((await threadRow(threadId)).trashedAt!.getTime()).toBeGreaterThan(stale.getTime());
  });
});

describe("thread-ops — permissions", () => {
  it("lets a READ member change no shared state: seen, star, trash or thread state", async () => {
    const { threadId, messageId } = await seedThread(db());
    await Promise.all(
      [{ add: Flag.SEEN }, { add: Flag.STARRED }, { add: Flag.TRASH }].map((change) =>
        expect(updateMessageFlags(ctx(), reader, [messageId], change)).rejects.toMatchObject({
          code: "forbidden",
        }),
      ),
    );
    expect((await msgRow(messageId)).flags & (Flag.SEEN | Flag.STARRED | Flag.TRASH)).toBe(0);
    const [row] = await updateMessageFlags(ctx(), reader, [messageId], {});
    expect(row?.messageId).toBe(messageId);
    await expect(updateThreads(ctx(), reader, [threadId], { read: true })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("lets a READ member make a flag change that changes no row, and refuses one that would", async () => {
    const { messageId } = await seedThread(db());
    const [row] = await updateMessageFlags(ctx(), reader, [messageId], { remove: Flag.DELETED });
    expect(row).toMatchObject({ messageId, flags: 0 });
    await db().update(message).set({ flags: Flag.DELETED }).where(eq(message.id, messageId));
    await expect(
      updateMessageFlags(ctx(), reader, [messageId], { remove: Flag.DELETED }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect((await msgRow(messageId)).flags).toBe(Flag.DELETED);
  });

  it("refuses a WRITE-only member every change to thread or message state", async () => {
    const { threadId, messageId } = await seedThread(db());
    const sender = { userId: MEMBER_ID, mailboxId: MAILBOX_ID, perms: Perm.WRITE };
    for (const run of [
      () => updateMessageFlags(ctx(), sender, [messageId], { add: Flag.SEEN }),
      () => updateMessageFlags(ctx(), sender, [messageId], { remove: Flag.DELETED }),
      () => updateThreads(ctx(), sender, [threadId], { trashed: true }),
      () => deleteMessages(ctx(), sender, [messageId]),
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one refusal at a time
      await expect(run()).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(await msgRow(messageId)).toMatchObject({ flags: 0 });
    expect(await threadRow(threadId)).toMatchObject({ trashed: false });
  });

  it("is not_found for an id outside the actor's mailbox", async () => {
    const { threadId } = await seedThread(db(), "mailbox-2");
    await expect(
      updateThreads(ctx(), ownerActor, [threadId], { trashed: true }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("thread-ops — realtime audience", () => {
  it("tells every reader of the mailbox, not just the actor", async () => {
    const { threadId, messageId } = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    const got = await captureHub([OWNER_ID, MEMBER_ID], () =>
      updateMessageFlags(ctx(), ownerActor, [messageId], { add: Flag.SEEN | Flag.STARRED }),
    );
    const want = [
      { type: "thread_read", mailboxId: MAILBOX_ID, threadId, read: true },
      { type: "thread_updated", mailboxId: MAILBOX_ID, threadId },
    ];
    expect(got[OWNER_ID]).toEqual(want);
    expect(got[MEMBER_ID]).toEqual(want);
  });

  it("collapses a large batch into one mailbox event", async () => {
    const ids: string[] = [];
    // eslint-disable-next-line no-await-in-loop -- seq ids must be assigned in order
    for (let i = 0; i < 12; i++) ids.push((await seedThread(db())).threadId);
    const got = await captureHub([MEMBER_ID], () =>
      updateThreads(ctx(), ownerActor, ids, { trashed: true }),
    );
    expect(got[MEMBER_ID]).toEqual([{ type: "mailbox_changed", mailboxId: MAILBOX_ID }]);
  });

  it("never collapses a batch of reads into mailbox_read", async () => {
    const ids: string[] = [];
    /* eslint-disable no-await-in-loop -- seq ids must be assigned in order */
    for (let i = 0; i < 12; i++) {
      ids.push((await seedThread(db(), MAILBOX_ID, { unreadCount: 1 })).messageId);
    }
    /* eslint-enable no-await-in-loop */
    const got = await captureHub([MEMBER_ID], () =>
      updateMessageFlags(ctx(), ownerActor, ids, { add: Flag.SEEN }),
    );
    expect(got[MEMBER_ID]).toEqual([{ type: "mailbox_changed", mailboxId: MAILBOX_ID }]);
  });

  it("keeps personal filing to the user who filed", async () => {
    const { threadId } = await seedThread(db());
    await db().insert(folder).values({ id: "f-1", userId: OWNER_ID, name: "Keep" });
    const got = await captureHub([OWNER_ID, MEMBER_ID], () =>
      fileThreads(ctx(), OWNER_ID, "f-1", [threadId]),
    );
    expect(got[OWNER_ID]).toEqual([{ type: "thread_updated", mailboxId: MAILBOX_ID, threadId }]);
    expect(got[MEMBER_ID]).toEqual([]);
  });

  it("announces mark-all-read to the mailbox audience", async () => {
    await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    const got = await captureHub([OWNER_ID, MEMBER_ID], () =>
      markViewRead(ctx(), OWNER_ID, [MAILBOX_ID], "inbox"),
    );
    expect(got[MEMBER_ID]).toEqual([{ type: "mailbox_read", mailboxId: MAILBOX_ID }]);
    expect(got[OWNER_ID]).toEqual(got[MEMBER_ID]);
  });

  it("does not announce a mailbox read for a view outside the inbox", async () => {
    const { messageId } = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    await updateMessageFlags(ctx(), ownerActor, [messageId], { add: Flag.STARRED });
    const got = await captureHub([MEMBER_ID], () =>
      markViewRead(ctx(), OWNER_ID, [MAILBOX_ID], "marked"),
    );
    expect(got[MEMBER_ID]).toEqual([{ type: "mailbox_changed", mailboxId: MAILBOX_ID }]);
  });
});

describe("thread-ops — deletes", () => {
  it("drops a thread's cached summary when a message goes, and the thread with its last", async () => {
    const { threadId, messageId } = await seedThread(db(), MAILBOX_ID, { msgCount: 2 });
    await db().insert(message).values({
      id: "msg-extra",
      mailboxId: MAILBOX_ID,
      threadId,
      direction: "in",
      fromAddr: "x@elsewhere.test",
    });
    await db()
      .insert(threadSummary)
      .values({ threadId, bullets: ["a"], msgCount: 2 });

    const first = await deleteMessages(ctx(), ownerActor, ["msg-extra"]);
    expect(first.deletedThreadIds).toEqual([]);
    expect((await threadRow(threadId)).msgCount).toBe(1);
    expect(await db().select().from(threadSummary)).toEqual([]);

    const last = await deleteMessages(ctx(), ownerActor, [messageId]);
    expect(last.deletedThreadIds).toEqual([threadId]);
    expect(await db().select().from(thread).where(eq(thread.id, threadId))).toEqual([]);
  });

  it("reconciles a hundred threads across chunks", async () => {
    const lastAt = new Date(500_000);
    const doomed: string[] = [];
    const gone: string[] = [];
    const kept: string[] = [];
    /* eslint-disable no-await-in-loop -- seq ids must be assigned in order */
    for (let i = 0; i < 100; i++) {
      const { threadId, messageId } = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
      doomed.push(messageId);
      if (i % 2) {
        gone.push(threadId);
        continue;
      }
      await db()
        .insert(message)
        .values({
          id: `keep-${i}`,
          mailboxId: MAILBOX_ID,
          threadId,
          direction: "in",
          fromAddr: "x@elsewhere.test",
          flags: Flag.SEEN,
          sentAt: lastAt,
          createdAt: new Date(1000),
        });
      await db()
        .insert(threadSummary)
        .values({ threadId, bullets: ["a"], msgCount: 2 });
      kept.push(threadId);
    }
    /* eslint-enable no-await-in-loop */

    const res = await removeMessages(e as unknown as Env, db(), doomed);
    expect(res.deletedThreadIds.toSorted()).toEqual(gone.toSorted());
    expect(res.threadIds).toHaveLength(100);
    const left = await db().select().from(thread);
    expect(left.map((t) => t.id).toSorted()).toEqual(kept.toSorted());
    for (const t of left)
      expect(t).toMatchObject({ msgCount: 1, unreadCount: 0, lastMsgAt: lastAt });
    expect(await db().select().from(threadSummary)).toEqual([]);
  });
});
