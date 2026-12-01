import { applyD1Migrations, env } from "cloudflare:test";
import { makeDB } from "@cfmail/db";
import { attachment, domain, mailbox, message, reminder, thread, user } from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runCron } from "../src/cron.ts";
import type { Env } from "../src/env.ts";
import { markMailboxPurge } from "../src/mailbox-purge.ts";

const e = env as unknown as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };

let db: ReturnType<typeof makeDB>;

const OWNER_ID = "user-owner";
const DOMAIN_ID = "domain-1";
const EXPIRED_ID = "mailbox-expired";
const FRESH_ID = "mailbox-fresh";
const PERSONAL_ID = "mailbox-personal";

const EXPIRED_RAW = `raw/${EXPIRED_ID}/msg-1.eml`;
const EXPIRED_ATT = `att/msg-1/0-file.txt`;
const FRESH_RAW = `raw/${FRESH_ID}/msg-2.eml`;
const PERSONAL_RAW = `raw/${PERSONAL_ID}/msg-3.eml`;

async function reset(): Promise<void> {
  await e.DB.batch([
    e.DB.prepare("DELETE FROM attachment"),
    e.DB.prepare("DELETE FROM message"),
    e.DB.prepare("DELETE FROM thread"),
    e.DB.prepare("DELETE FROM mailbox_member"),
    e.DB.prepare("DELETE FROM mailbox"),
    e.DB.prepare("DELETE FROM domain"),
    e.DB.prepare("DELETE FROM user"),
  ]);
  await Promise.all(
    [EXPIRED_RAW, EXPIRED_ATT, FRESH_RAW, PERSONAL_RAW].map((key) => e.BLOBS.delete(key)),
  );
}

async function seed(now: Date): Promise<void> {
  await db.insert(user).values({ id: OWNER_ID, name: "Owner", email: "owner@example.com" });
  await db.insert(domain).values({ id: DOMAIN_ID, name: "example.com" });
  await db.insert(mailbox).values([
    {
      id: EXPIRED_ID,
      domainId: DOMAIN_ID,
      localPart: "expired",
      type: "temp",
      ownerUserId: OWNER_ID,
      expiresAt: new Date(now.getTime() - 60 * 60 * 1000),
    },
    {
      id: FRESH_ID,
      domainId: DOMAIN_ID,
      localPart: "fresh",
      type: "temp",
      ownerUserId: OWNER_ID,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    },
    {
      id: PERSONAL_ID,
      domainId: DOMAIN_ID,
      localPart: "me",
      type: "personal",
      ownerUserId: OWNER_ID,
    },
  ]);

  await db.insert(thread).values([
    { id: "thread-expired", mailboxId: EXPIRED_ID },
    { id: "thread-fresh", mailboxId: FRESH_ID },
    { id: "thread-personal", mailboxId: PERSONAL_ID },
  ]);

  await db.insert(message).values([
    {
      id: "msg-1",
      mailboxId: EXPIRED_ID,
      threadId: "thread-expired",
      direction: "in",
      fromAddr: "s@example.com",
      rawR2Key: EXPIRED_RAW,
    },
    {
      id: "msg-2",
      mailboxId: FRESH_ID,
      threadId: "thread-fresh",
      direction: "in",
      fromAddr: "s@example.com",
      rawR2Key: FRESH_RAW,
    },
    {
      id: "msg-3",
      mailboxId: PERSONAL_ID,
      threadId: "thread-personal",
      direction: "in",
      fromAddr: "s@example.com",
      rawR2Key: PERSONAL_RAW,
    },
  ]);

  await db.insert(attachment).values({
    id: "att-1",
    messageId: "msg-1",
    filename: "file.txt",
    contentType: "text/plain",
    sizeBytes: 5,
    r2Key: EXPIRED_ATT,
  });

  await e.BLOBS.put(EXPIRED_RAW, "raw-expired");
  await e.BLOBS.put(EXPIRED_ATT, "hello");
  await e.BLOBS.put(FRESH_RAW, "raw-fresh");
  await e.BLOBS.put(PERSONAL_RAW, "raw-personal");
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  needle: string,
  timeoutMs = 2000,
): Promise<string> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let acc = "";
  while (!acc.includes(needle)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`timed out waiting for ${needle}; got: ${acc}`);
    const timed = new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining));
    // eslint-disable-next-line no-await-in-loop -- stream reads are inherently sequential
    const result = await Promise.race([reader.read(), timed]);
    if (result === null) throw new Error(`timed out waiting for ${needle}; got: ${acc}`);
    if (result.done) throw new Error(`stream ended before ${needle}; got: ${acc}`);
    acc += decoder.decode(result.value, { stream: true });
  }
  return acc;
}

beforeAll(async () => {
  await applyD1Migrations(e.DB, e.TEST_MIGRATIONS);
  db = makeDB(e.DB);
});

beforeEach(async () => {
  await reset();
});

describe("runCron — temp mailbox GC", () => {
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

  afterEach(async () => {
    const toClose = readers.splice(0, readers.length);
    await Promise.all(toClose.map((r) => r.cancel().catch(() => undefined)));
  });

  it("deletes expired temp mailboxes, their R2 blobs, and broadcasts mailbox_expired", async () => {
    const now = new Date();
    await seed(now);

    const stub = e.USER_HUB.get(e.USER_HUB.idFromName(OWNER_ID));
    const res = await stub.fetch("https://hub/subscribe");
    if (!res.body) throw new Error("subscribe returned no body");
    const reader = res.body.getReader();
    readers.push(reader);

    await runCron(e, now);

    const remaining = await db.query.mailbox.findMany();
    const remainingIds = new Set(remaining.map((m) => m.id));
    expect(remainingIds.has(EXPIRED_ID)).toBe(false);
    expect(remainingIds.has(FRESH_ID)).toBe(true);
    expect(remainingIds.has(PERSONAL_ID)).toBe(true);

    expect(await db.query.message.findFirst({ where: eq(message.id, "msg-1") })).toBeUndefined();
    expect(
      await db.query.thread.findFirst({ where: eq(thread.id, "thread-expired") }),
    ).toBeUndefined();
    expect(
      await db.query.attachment.findFirst({ where: eq(attachment.id, "att-1") }),
    ).toBeUndefined();

    expect(await e.BLOBS.head(EXPIRED_RAW)).toBeNull();
    expect(await e.BLOBS.head(EXPIRED_ATT)).toBeNull();
    expect(await e.BLOBS.head(FRESH_RAW)).not.toBeNull();
    expect(await e.BLOBS.head(PERSONAL_RAW)).not.toBeNull();

    const received = await readUntil(reader, "event: mailbox_expired");
    expect(received).toContain(`"mailboxId":"${EXPIRED_ID}"`);
  });

  it("is a no-op when no temp mailboxes are expired", async () => {
    const now = new Date();
    await seed(now);

    await db
      .update(mailbox)
      .set({ expiresAt: new Date(now.getTime() + 60 * 60 * 1000) })
      .where(eq(mailbox.id, EXPIRED_ID));

    await runCron(e, now);

    const remaining = await db.query.mailbox.findMany();
    expect(remaining).toHaveLength(3);
    expect(await e.BLOBS.head(EXPIRED_RAW)).not.toBeNull();
    expect(await e.BLOBS.head(EXPIRED_ATT)).not.toBeNull();
  });

  it("leaves non-temp mailboxes with a past expiresAt alone", async () => {
    const now = new Date();
    await seed(now);

    await db
      .update(mailbox)
      .set({ expiresAt: new Date(now.getTime() - 60 * 60 * 1000) })
      .where(eq(mailbox.id, PERSONAL_ID));

    await runCron(e, now);

    const personal = await db.query.mailbox.findFirst({ where: eq(mailbox.id, PERSONAL_ID) });
    expect(personal).toBeDefined();
    expect(await e.BLOBS.head(PERSONAL_RAW)).not.toBeNull();
  });
});

describe("runCron — trash retention purge", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("purges threads trashed past the retention window, with their blobs", async () => {
    const now = new Date();
    await seed(now);

    // thread-personal trashed 31 days ago → purged.
    await db
      .update(thread)
      .set({ trashed: true, trashedAt: new Date(now.getTime() - 31 * DAY) })
      .where(eq(thread.id, "thread-personal"));
    // thread-fresh trashed 5 days ago → kept.
    await db
      .update(thread)
      .set({ trashed: true, trashedAt: new Date(now.getTime() - 5 * DAY) })
      .where(eq(thread.id, "thread-fresh"));

    await runCron(e, now);

    expect(
      await db.query.thread.findFirst({ where: eq(thread.id, "thread-personal") }),
    ).toBeUndefined();
    expect(await db.query.message.findFirst({ where: eq(message.id, "msg-3") })).toBeUndefined();
    expect(await e.BLOBS.head(PERSONAL_RAW)).toBeNull();

    expect(await db.query.thread.findFirst({ where: eq(thread.id, "thread-fresh") })).toBeDefined();
    expect(await e.BLOBS.head(FRESH_RAW)).not.toBeNull();
  });

  it("leaves trashed threads with a null trashedAt alone", async () => {
    const now = new Date();
    await seed(now);

    await db
      .update(thread)
      .set({ trashed: true, trashedAt: null })
      .where(eq(thread.id, "thread-personal"));

    await runCron(e, now);

    expect(
      await db.query.thread.findFirst({ where: eq(thread.id, "thread-personal") }),
    ).toBeDefined();
    expect(await e.BLOBS.head(PERSONAL_RAW)).not.toBeNull();
  });

  it("purges messages trashed on their own past the window and reconciles their thread", async () => {
    const now = new Date();
    await seed(now);
    const base = { mailboxId: PERSONAL_ID, threadId: "thread-personal", direction: "in" as const };
    await db.insert(message).values([
      {
        ...base,
        id: "msg-old-trash",
        fromAddr: "s@example.com",
        flags: Flag.TRASH,
        trashedAt: new Date(now.getTime() - 31 * DAY),
        rawR2Key: "raw/old-trash.eml",
      },
      {
        ...base,
        id: "msg-new-trash",
        fromAddr: "s@example.com",
        flags: Flag.TRASH,
        trashedAt: new Date(now.getTime() - 5 * DAY),
      },
    ]);
    await db.update(thread).set({ msgCount: 3 }).where(eq(thread.id, "thread-personal"));
    await e.BLOBS.put("raw/old-trash.eml", "x");

    await runCron(e, now);

    const left = await db.query.message.findMany({
      where: eq(message.threadId, "thread-personal"),
      columns: { id: true },
    });
    expect(left.map((m) => m.id).toSorted()).toEqual(["msg-3", "msg-new-trash"]);
    expect(await e.BLOBS.head("raw/old-trash.eml")).toBeNull();
    expect(
      (await db.query.thread.findFirst({ where: eq(thread.id, "thread-personal") }))?.msgCount,
    ).toBe(2);
  });
});

describe("runCron — reminders", () => {
  it("fires a due reminder once and dismisses one whose user lost access", async () => {
    const now = new Date();
    await seed(now);
    await db.insert(user).values({ id: "user-gone", name: "Gone", email: "gone@example.com" });
    const due = new Date(now.getTime() - 60_000);
    const base = { mailboxId: PERSONAL_ID, threadId: "thread-personal", kind: "manual" as const };
    await db.insert(reminder).values([
      { ...base, id: "rem-own", userId: OWNER_ID, remindAt: due },
      { ...base, id: "rem-gone", userId: "user-gone", remindAt: due },
    ]);

    await runCron(e, now);

    const rows = await db.query.reminder.findMany({ columns: { id: true, status: true } });
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
      "rem-own": "fired",
      "rem-gone": "done",
    });
  });
});

describe("runCron — admin empty drain", () => {
  it("removes only mail created by the cutoff; mail delivered during the drain survives", async () => {
    const now = new Date();
    await seed(now);
    const before = new Date(now.getTime() - 60_000);
    const after = new Date(now.getTime() + 60_000);
    await db.update(message).set({ createdAt: before }).where(eq(message.id, "msg-3"));
    await markMailboxPurge(db, PERSONAL_ID, "empty");
    const marked = await db.query.mailbox.findFirst({ where: eq(mailbox.id, PERSONAL_ID) });
    expect(marked?.pendingPurgeAt).toBeInstanceOf(Date);

    // A second, older thread that got a reply after the click, and a new thread.
    await db.insert(thread).values([
      { id: "thread-mixed", mailboxId: PERSONAL_ID, msgCount: 2 },
      { id: "thread-new", mailboxId: PERSONAL_ID, msgCount: 1 },
    ]);
    const base = { mailboxId: PERSONAL_ID, direction: "in" as const, fromAddr: "s@example.com" };
    await db.insert(message).values([
      { ...base, id: "mixed-old", threadId: "thread-mixed", createdAt: before },
      { ...base, id: "mixed-new", threadId: "thread-mixed", createdAt: after },
      { ...base, id: "new-1", threadId: "thread-new", createdAt: after },
    ]);

    await runCron(e, now);

    expect(
      await db.query.thread.findFirst({ where: eq(thread.id, "thread-personal") }),
    ).toBeUndefined();
    expect(await e.BLOBS.head(PERSONAL_RAW)).toBeNull();
    const mixed = await db.query.message.findMany({ where: eq(message.threadId, "thread-mixed") });
    expect(mixed.map((m) => m.id)).toEqual(["mixed-new"]);
    expect(
      (await db.query.thread.findFirst({ where: eq(thread.id, "thread-mixed") }))?.msgCount,
    ).toBe(1);
    expect(await db.query.message.findFirst({ where: eq(message.id, "new-1") })).toBeDefined();
    const done = await db.query.mailbox.findFirst({ where: eq(mailbox.id, PERSONAL_ID) });
    expect(done?.pendingPurge).toBeNull();
    expect(done?.pendingPurgeAt).toBeNull();
  });
});

describe("runCron — service mailbox retention", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const SVC_ID = "mailbox-svc";
  const OLD_RAW = `raw/${SVC_ID}/old.eml`;
  const NEW_RAW = `raw/${SVC_ID}/new.eml`;

  async function seedService(now: Date): Promise<void> {
    await db.insert(user).values({ id: OWNER_ID, name: "Owner", email: "owner@example.com" });
    await db.insert(domain).values({ id: DOMAIN_ID, name: "example.com" });
    await db.insert(mailbox).values({
      id: SVC_ID,
      domainId: DOMAIN_ID,
      localPart: "svc",
      type: "service",
      ownerUserId: OWNER_ID,
    });
    await db.insert(thread).values([
      { id: "svc-old", mailboxId: SVC_ID, lastMsgAt: new Date(now.getTime() - 31 * DAY) },
      { id: "svc-new", mailboxId: SVC_ID, lastMsgAt: new Date(now.getTime() - DAY) },
    ]);
    await db.insert(message).values([
      {
        id: "svc-msg-old",
        mailboxId: SVC_ID,
        threadId: "svc-old",
        direction: "in",
        fromAddr: "s@example.com",
        rawR2Key: OLD_RAW,
      },
      {
        id: "svc-msg-new",
        mailboxId: SVC_ID,
        threadId: "svc-new",
        direction: "in",
        fromAddr: "s@example.com",
        rawR2Key: NEW_RAW,
      },
    ]);
    await e.BLOBS.put(OLD_RAW, "raw-old");
    await e.BLOBS.put(NEW_RAW, "raw-new");
  }

  afterEach(async () => {
    await Promise.all([OLD_RAW, NEW_RAW].map((key) => e.BLOBS.delete(key)));
  });

  it("purges service threads older than the retention window, with their blobs", async () => {
    const now = new Date();
    await seedService(now);

    await runCron(e, now);

    expect(await db.query.thread.findFirst({ where: eq(thread.id, "svc-old") })).toBeUndefined();
    expect(
      await db.query.message.findFirst({ where: eq(message.id, "svc-msg-old") }),
    ).toBeUndefined();
    expect(await e.BLOBS.head(OLD_RAW)).toBeNull();

    expect(await db.query.thread.findFirst({ where: eq(thread.id, "svc-new") })).toBeDefined();
    expect(await e.BLOBS.head(NEW_RAW)).not.toBeNull();
  });
});
