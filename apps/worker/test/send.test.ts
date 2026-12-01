import {
  attachment,
  draft,
  mailbox,
  message,
  rateLimitCounter,
  thread,
  user,
} from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import type { SendMessageInput } from "@cfmail/shared/schemas";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCron } from "../src/cron.ts";
import type { Env } from "../src/env.ts";
import { AppError } from "../src/errors.ts";
import { sendFromMailbox } from "../src/mail/send.ts";
import { applyMigrationsOnce, db, e, resetDb } from "./support/app.ts";
import {
  grantMember,
  MAILBOX_ID,
  MEMBER_ID,
  OWNER_ID,
  seedBase,
  seedThread,
} from "./support/seed.ts";

// The EMAIL binding has no local simulation, so tests swap in a fake. The
// success shape mirrors the platform's structured send (`{ messageId }`).
function emailOk(): { send: ReturnType<typeof vi.fn> } {
  return { send: vi.fn(async () => ({ messageId: "platform-mid" })) };
}
function emailFail(): { send: ReturnType<typeof vi.fn> } {
  return { send: vi.fn(async () => Promise.reject(new Error("delivery exploded"))) };
}
function envWith(email: { send: unknown }): Env {
  return { ...e, EMAIL: email as unknown as Env["EMAIL"] } as Env;
}

const SENT_PREFIX = `raw/${MAILBOX_ID}/sent/`;

async function sentBlobKeys(): Promise<string[]> {
  const listed = await e.BLOBS.list({ prefix: SENT_PREFIX });
  return listed.objects.map((o) => o.key);
}

async function attBlobKeys(): Promise<string[]> {
  const listed = await e.BLOBS.list({ prefix: "att/" });
  return listed.objects.map((o) => o.key);
}

// A composer upload, in the caller's own `draft/<userId>/` namespace.
async function putDraftBlob(filename: string, body: string, contentType: string): Promise<string> {
  const key = `draft/${OWNER_ID}/${crypto.randomUUID()}-${filename}`;
  await e.BLOBS.put(key, body, { httpMetadata: { contentType } });
  return key;
}

function input(overrides: Partial<SendMessageInput> = {}): SendMessageInput {
  return {
    mailboxId: MAILBOX_ID,
    to: [{ address: "recipient@elsewhere.test" }],
    subject: "Greetings",
    text: "hello there",
    ...overrides,
  } as SendMessageInput;
}

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
  const stale = [...(await sentBlobKeys()), ...(await attBlobKeys())];
  await Promise.all(stale.map((key) => e.BLOBS.delete(key)));
});

describe("sendFromMailbox — success", () => {
  it("persists the raw blob and message row, and creates the thread", async () => {
    const email = emailOk();
    const res = await sendFromMailbox(envWith(email), db(), OWNER_ID, input());

    expect(email.send).toHaveBeenCalledTimes(1);
    const row = await db().query.message.findFirst({ where: eq(message.id, res.messageId) });
    expect(row).toBeDefined();
    expect(row).toMatchObject({
      mailboxId: MAILBOX_ID,
      threadId: res.threadId,
      direction: "out",
      fromAddr: "team@example.com",
      subject: "Greetings",
    });
    expect(row!.flags & Flag.SENT).toBe(Flag.SENT);
    expect(row!.flags & Flag.SEEN).toBe(Flag.SEEN);
    expect(row!.rawR2Key).toBe(`${SENT_PREFIX}${res.messageId}.eml`);
    expect(await e.BLOBS.head(row!.rawR2Key!)).not.toBeNull();

    const t = await db().query.thread.findFirst({ where: eq(thread.id, res.threadId) });
    expect(t).toBeDefined();
  });

  it("adopts the platform-assigned Message-ID for threading", async () => {
    const res = await sendFromMailbox(envWith(emailOk()), db(), OWNER_ID, input());
    const row = await db().query.message.findFirst({ where: eq(message.id, res.messageId) });
    expect(row?.messageIdHdr).toBe("<platform-mid>");
  });

  it("records the attachments on the Sent copy, with the bytes in its own namespace", async () => {
    const key = await putDraftBlob("report.pdf", "%PDF-1.4 fake", "application/pdf");
    const res = await sendFromMailbox(
      envWith(emailOk()),
      db(),
      OWNER_ID,
      input({
        attachments: [{ r2Key: key, filename: "report.pdf", contentType: "application/pdf" }],
      }),
    );

    const rows = await db().query.attachment.findMany({
      where: eq(attachment.messageId, res.messageId),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      filename: "report.pdf",
      contentType: "application/pdf",
      inline: false,
      r2Key: `att/${res.messageId}/0-report.pdf`,
    });
    // Copied, not referenced: deleting the draft must not empty the Sent copy.
    const stored = await e.BLOBS.get(rows[0]!.r2Key);
    expect(await stored?.text()).toBe("%PDF-1.4 fake");
    expect(rows[0]!.r2Key.startsWith("draft/")).toBe(false);
  });

  it("records more attachment rows than fit in one D1 statement", async () => {
    const attachments = await Promise.all(
      Array.from({ length: 13 }, async (_, i) => ({
        r2Key: await putDraftBlob(`f${i}.txt`, `file ${i}`, "text/plain"),
        filename: `f${i}.txt`,
        contentType: "text/plain",
      })),
    );
    const res = await sendFromMailbox(envWith(emailOk()), db(), OWNER_ID, input({ attachments }));
    const rows = await db().query.attachment.findMany({
      where: eq(attachment.messageId, res.messageId),
    });
    expect(rows).toHaveLength(13);
  });

  it("refuses uploads too large to send, before anything is sent or stored", async () => {
    const key = `draft/${OWNER_ID}/${crypto.randomUUID()}-big.bin`;
    await e.BLOBS.put(key, new Uint8Array(18 * 1024 * 1024 + 1));
    const email = emailOk();
    const err = await sendFromMailbox(
      envWith(email),
      db(),
      OWNER_ID,
      input({
        attachments: [{ r2Key: key, filename: "big.bin", contentType: "application/octet-stream" }],
      }),
    ).catch((x: unknown) => x);
    await e.BLOBS.delete(key);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("unprocessable");
    expect(email.send).not.toHaveBeenCalled();
    expect(await sentBlobKeys()).toEqual([]);
  });

  it("adds the signature delimiter once, even when the signature carries its own", async () => {
    await db()
      .update(mailbox)
      .set({ signature: "-- \nAlice A\nE2E Corp" })
      .where(eq(mailbox.id, MAILBOX_ID));
    const email = emailOk();
    await sendFromMailbox(envWith(email), db(), OWNER_ID, input({ text: "x", html: "<p>x</p>" }));
    const call = email.send.mock.calls[0]![0] as { text: string; html: string };
    expect(call.text).toBe("x\n\n-- \nAlice A\nE2E Corp");
    expect(call.html.match(/-- \n/g)).toHaveLength(1);
  });
});

describe("sendFromMailbox — delivery failure cleanup", () => {
  it("throws 502 and leaves no orphan row, blob, or empty thread", async () => {
    const err = await sendFromMailbox(envWith(emailFail()), db(), OWNER_ID, input()).then(
      () => null,
      (x: unknown) => x,
    );
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("upstream");

    expect(await db().query.message.findMany()).toHaveLength(0);
    expect(await db().query.thread.findMany()).toHaveLength(0);
    expect(await sentBlobKeys()).toHaveLength(0);
  });

  it("drops the archived attachment rows and blobs too", async () => {
    const key = await putDraftBlob("note.txt", "hi", "text/plain");
    await expect(
      sendFromMailbox(
        envWith(emailFail()),
        db(),
        OWNER_ID,
        input({
          attachments: [{ r2Key: key, filename: "note.txt", contentType: "text/plain" }],
        }),
      ),
    ).rejects.toMatchObject({ code: "upstream" });

    expect(await db().query.attachment.findMany()).toHaveLength(0);
    expect(await attBlobKeys()).toHaveLength(0);
  });

  it("keeps a pre-existing thread (and its messages) when a reply's delivery fails", async () => {
    const { threadId, messageId } = await seedThread(db());
    await db()
      .update(message)
      .set({ messageIdHdr: "<orig@example.com>" })
      .where(eq(message.id, messageId));

    await expect(
      sendFromMailbox(
        envWith(emailFail()),
        db(),
        OWNER_ID,
        input({ subject: "Re: hello", inReplyTo: "<orig@example.com>" }),
      ),
    ).rejects.toMatchObject({ code: "upstream" });

    // The failed reply is rolled back, but the original thread + message stay.
    expect(await db().query.thread.findFirst({ where: eq(thread.id, threadId) })).toBeDefined();
    const rows = await db().query.message.findMany({ where: eq(message.threadId, threadId) });
    expect(rows.map((r) => r.id)).toEqual([messageId]);
  });

  it("a retry after a failed send does not duplicate Sent entries", async () => {
    await expect(sendFromMailbox(envWith(emailFail()), db(), OWNER_ID, input())).rejects.toThrow();
    const res = await sendFromMailbox(envWith(emailOk()), db(), OWNER_ID, input());
    const rows = await db().query.message.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(res.messageId);
    expect(await sentBlobKeys()).toEqual([`${SENT_PREFIX}${res.messageId}.eml`]);
  });
});

describe("scheduled-send dispatch (cron)", () => {
  const payload = {
    mailboxId: MAILBOX_ID,
    to: [{ address: "recipient@elsewhere.test" }],
    subject: "Later",
    text: "deferred hello",
  };

  async function seedScheduledDraft(attempts = 0, userId = OWNER_ID): Promise<string> {
    const id = `draft-${crypto.randomUUID()}`;
    await db()
      .insert(draft)
      .values({
        id,
        mailboxId: MAILBOX_ID,
        userId,
        scheduledFor: new Date(Date.now() - 60_000),
        scheduledPayload: payload,
        scheduledAttempts: attempts,
      });
    return id;
  }

  it("dispatches a due draft: message persisted, draft deleted", async () => {
    const id = await seedScheduledDraft();
    await runCron(envWith(emailOk()), new Date());

    expect(await db().query.draft.findFirst({ where: eq(draft.id, id) })).toBeUndefined();
    const rows = await db().query.message.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ direction: "out", subject: "Later" });
  });

  it("a delivered send that carries a warning leaves the author a fired reminder", async () => {
    await db()
      .update(mailbox)
      .set({
        pgpMode: "sign",
        pgpPublicKey: "not-a-key",
        pgpPrivateKeyWrapped: "bm90.YXJlYWxibG9i",
        pgpPassphraseWrapped: "bm90.YXJlYWxibG9i",
      })
      .where(eq(mailbox.id, MAILBOX_ID));
    const id = await seedScheduledDraft();
    await runCron(envWith(emailOk()), new Date());

    expect(await db().query.draft.findFirst({ where: eq(draft.id, id) })).toBeUndefined();
    const [sent] = await db().query.message.findMany();
    expect(await db().query.reminder.findMany()).toEqual([
      expect.objectContaining({
        userId: OWNER_ID,
        threadId: sent!.threadId,
        messageId: sent!.id,
        subject: "Later",
        status: "fired",
        note: expect.stringContaining("without PGP"),
      }),
    ]);
  });

  it("a failing dispatch keeps the draft scheduled for retry and rolls back the send", async () => {
    const id = await seedScheduledDraft();
    await runCron(envWith(emailFail()), new Date());

    const row = await db().query.draft.findFirst({ where: eq(draft.id, id) });
    expect(row).toBeDefined();
    expect(row?.scheduledAttempts).toBe(1);
    // Still in the past → next tick retries it.
    expect(row?.scheduledFor).not.toBeNull();
    expect(row?.scheduledPayload).not.toBeNull();
    // The failed attempt left no partial send behind (retry safety).
    expect(await db().query.message.findMany()).toHaveLength(0);
    expect(await sentBlobKeys()).toHaveLength(0);
  });

  it("a retry after a failed tick sends exactly once", async () => {
    const id = await seedScheduledDraft();
    await runCron(envWith(emailFail()), new Date());
    await runCron(envWith(emailOk()), new Date());

    expect(await db().query.draft.findFirst({ where: eq(draft.id, id) })).toBeUndefined();
    expect(await db().query.message.findMany()).toHaveLength(1);
  });

  it("two overlapping ticks send a due draft once", async () => {
    const email = emailOk();
    const id = await seedScheduledDraft();
    const now = new Date();
    await Promise.all([runCron(envWith(email), now), runCron(envWith(email), now)]);

    expect(email.send).toHaveBeenCalledTimes(1);
    expect(await db().query.draft.findFirst({ where: eq(draft.id, id) })).toBeUndefined();
    expect(await db().query.message.findMany()).toHaveLength(1);
  });

  it("a member whose WRITE was revoked since scheduling doesn't send", async () => {
    await grantMember(db(), 0);
    const email = emailOk();
    const id = await seedScheduledDraft(0, MEMBER_ID);
    await runCron(envWith(email), new Date());

    expect(email.send).not.toHaveBeenCalled();
    const row = await db().query.draft.findFirst({ where: eq(draft.id, id) });
    expect(row?.scheduledFor).toBeNull();
    expect(row?.scheduledError).toContain("no longer send");
    expect(await db().query.message.findMany()).toHaveLength(0);
  });

  it("a banned author's scheduled send is reverted, not sent", async () => {
    await db().update(user).set({ banned: true }).where(eq(user.id, OWNER_ID));
    const email = emailOk();
    const id = await seedScheduledDraft();
    await runCron(envWith(email), new Date());

    expect(email.send).not.toHaveBeenCalled();
    const row = await db().query.draft.findFirst({ where: eq(draft.id, id) });
    expect(row?.scheduledFor).toBeNull();
    expect(row?.scheduledError).toContain("suspended");
  });

  it("over the send rate limit it waits without spending an attempt", async () => {
    await db()
      .insert(rateLimitCounter)
      .values({ key: `send:${OWNER_ID}`, count: 60, windowStart: Date.now() });
    const email = emailOk();
    const id = await seedScheduledDraft();
    await runCron(envWith(email), new Date());

    expect(email.send).not.toHaveBeenCalled();
    const row = await db().query.draft.findFirst({ where: eq(draft.id, id) });
    expect(row?.scheduledAttempts).toBe(0);
    expect(row?.scheduledFor?.getTime()).toBeLessThanOrEqual(Date.now());
    expect(row?.scheduledPayload).not.toBeNull();
  });

  it("exhausted retries revert the row to an editable draft with the error flagged", async () => {
    const id = await seedScheduledDraft(2); // one failure away from the cap of 3
    await runCron(envWith(emailFail()), new Date());

    const row = await db().query.draft.findFirst({ where: eq(draft.id, id) });
    expect(row).toBeDefined();
    expect(row?.scheduledFor).toBeNull();
    expect(row?.scheduledPayload).toBeNull();
    expect(row?.scheduledAttempts).toBe(3);
    expect(row?.scheduledError).toContain("delivery exploded");
    expect(await db().query.message.findMany()).toHaveLength(0);
  });
});
