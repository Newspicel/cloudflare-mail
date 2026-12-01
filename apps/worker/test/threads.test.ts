import { applyD1Migrations, env } from "cloudflare:test";
import { makeDB } from "@cfmail/db";
import { domain, mailbox, message, thread, user } from "@cfmail/db/schema";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import { bumpThread, resolveThreadId } from "../src/mail/threads.ts";

const e = env as unknown as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };

let db: ReturnType<typeof makeDB>;

const OWNER_ID = "user-owner";
const DOMAIN_ID = "domain-1";
const MAILBOX_ID = "mailbox-1";
const OTHER_MAILBOX_ID = "mailbox-2";

async function seed(): Promise<void> {
  await db.insert(user).values({ id: OWNER_ID, name: "Owner", email: "owner@example.com" });
  await db.insert(domain).values({ id: DOMAIN_ID, name: "example.com" });
  await db.insert(mailbox).values([
    {
      id: MAILBOX_ID,
      domainId: DOMAIN_ID,
      localPart: "a",
      type: "personal",
      ownerUserId: OWNER_ID,
    },
    {
      id: OTHER_MAILBOX_ID,
      domainId: DOMAIN_ID,
      localPart: "b",
      type: "personal",
      ownerUserId: OWNER_ID,
    },
  ]);
}

async function reset(): Promise<void> {
  await e.DB.batch([
    e.DB.prepare("DELETE FROM message"),
    e.DB.prepare("DELETE FROM thread"),
    e.DB.prepare("DELETE FROM mailbox"),
    e.DB.prepare("DELETE FROM domain"),
    e.DB.prepare("DELETE FROM user"),
  ]);
}

beforeAll(async () => {
  await applyD1Migrations(e.DB, e.TEST_MIGRATIONS);
  db = makeDB(e.DB);
});

beforeEach(async () => {
  await reset();
  await seed();
});

// Seed an existing thread with a stored ancestor message. `from` becomes a
// known participant so a reply from that address corroborates the join.
async function seedThread(opts: {
  from: string;
  lastMsgAt?: Date;
  parentId?: string;
  subject?: string;
}): Promise<string> {
  const threadId = crypto.randomUUID();
  await db.insert(thread).values({
    id: threadId,
    mailboxId: MAILBOX_ID,
    subject: opts.subject ?? "Hello",
    subjectNorm: (opts.subject ?? "Hello").toLowerCase(),
    lastMsgAt: opts.lastMsgAt ?? new Date(),
    msgCount: 1,
    participants: [{ address: opts.from }],
  });
  await db.insert(message).values({
    id: crypto.randomUUID(),
    mailboxId: MAILBOX_ID,
    threadId,
    direction: "in",
    messageIdHdr: opts.parentId ?? "<parent@example.com>",
    fromAddr: opts.from,
    subject: opts.subject ?? "Hello",
  });
  return threadId;
}

const subjectOf = async (id: string) => {
  const th = await db.query.thread.findFirst({ where: eq(thread.id, id) });
  return th && `${th.subject}|${th.subjectNorm}`;
};

describe("resolveThreadId", () => {
  it("a thread that started without a subject takes the first one a reply brings", async () => {
    const threadId = await seedThread({ from: "x@example.com", subject: "" });
    const reply = {
      mailboxId: MAILBOX_ID,
      subject: "Re: Lunch plans",
      inReplyTo: "<parent@example.com>",
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    };
    expect((await resolveThreadId(db, reply)).threadId).toBe(threadId);
    expect(await subjectOf(threadId)).toBe("Re: Lunch plans|lunch plans");

    await resolveThreadId(db, { ...reply, subject: "Re: Something else" });
    expect(await subjectOf(threadId)).toBe("Re: Lunch plans|lunch plans");
  });

  it("an out-of-office reply never names a thread", async () => {
    const threadId = await seedThread({ from: "x@example.com", subject: "" });
    await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Réponse automatique\u00a0: Wohnung Düdingen",
      autoReply: true,
      inReplyTo: "<parent@example.com>",
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });
    expect(await subjectOf(threadId)).toBe("|");
  });

  it("a reply with a different subject does not rename a thread that has one", async () => {
    const threadId = await seedThread({ from: "x@example.com" });
    await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "New topic",
      inReplyTo: "<parent@example.com>",
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });
    expect(await subjectOf(threadId)).toBe("Hello|hello");
  });

  it("reuses an existing thread when a known participant replies to a stored ancestor", async () => {
    const threadId = await seedThread({ from: "x@example.com" });

    const resolved = await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Re: Hello",
      inReplyTo: "<parent@example.com>",
      references: ["<parent@example.com>"],
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });

    expect(resolved.threadId).toBe(threadId);
    expect(resolved.joinedByHeader).toBe(true);
  });

  it("does not splice into a thread when the sender is not a participant", async () => {
    // Attacker learns a Message-ID and forges In-Reply-To to graft in.
    const threadId = await seedThread({ from: "victim@example.com" });

    const resolved = await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Re: Hello",
      inReplyTo: "<parent@example.com>",
      references: ["<parent@example.com>"],
      participants: [{ address: "attacker@evil.test" }],
      fromAddr: "attacker@evil.test",
    });

    expect(resolved.threadId).not.toBe(threadId);
    expect(resolved.joinedByHeader).toBe(false);
  });

  it("does not splice into a stale thread even for a known participant", async () => {
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 365); // ~1 year
    const threadId = await seedThread({ from: "x@example.com", lastMsgAt: old });

    const resolved = await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Re: Hello",
      inReplyTo: "<parent@example.com>",
      references: ["<parent@example.com>"],
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });

    expect(resolved.threadId).not.toBe(threadId);
  });

  it("concurrent resolves with the same parent collapse to one thread", async () => {
    const input = {
      mailboxId: MAILBOX_ID,
      subject: "Re: Hello",
      inReplyTo: "<orphan@example.com>",
      references: ["<orphan@example.com>"],
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    };

    const [a, b, c] = await Promise.all([
      resolveThreadId(db, input),
      resolveThreadId(db, input),
      resolveThreadId(db, input),
    ]);

    expect(a.threadId).toBe(b.threadId);
    expect(b.threadId).toBe(c.threadId);

    const rows = await db.query.thread.findMany({ where: eq(thread.mailboxId, MAILBOX_ID) });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(a.threadId);
  });

  it("different mailboxes with the same parent get different thread ids", async () => {
    const base = {
      subject: "Re: Hello",
      inReplyTo: "<orphan@example.com>",
      references: ["<orphan@example.com>"],
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    };

    const a = await resolveThreadId(db, { ...base, mailboxId: MAILBOX_ID });
    const b = await resolveThreadId(db, { ...base, mailboxId: OTHER_MAILBOX_ID });

    expect(a.threadId).not.toBe(b.threadId);
  });

  it("creates a new thread when no headers and no recent subject match", async () => {
    const a = await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Hello",
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });
    const b = await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Other",
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });
    expect(a.threadId).not.toBe(b.threadId);
  });

  it("falls back to the subject window when no headers are present", async () => {
    const a = await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Hello",
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });
    // Store a message so the thread keeps its lastMsgAt fresh.
    await db.insert(message).values({
      id: crypto.randomUUID(),
      mailboxId: MAILBOX_ID,
      threadId: a.threadId,
      direction: "in",
      fromAddr: "x@example.com",
      subject: "Hello",
    });
    const b = await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Re: Hello",
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });
    expect(b.threadId).toBe(a.threadId);
    expect(b.joinedBySubject).toBe(true);
  });

  it("a subject-only join needs a shared participant other than the mailbox itself", async () => {
    const threadId = crypto.randomUUID();
    await db.insert(thread).values({
      id: threadId,
      mailboxId: MAILBOX_ID,
      subject: "Invoice",
      subjectNorm: "invoice",
      lastMsgAt: new Date(),
      msgCount: 1,
      participants: [{ address: "accountant@acct.test" }, { address: "a@example.com" }],
    });
    const base = { mailboxId: MAILBOX_ID, subject: "Re: Invoice", fromAddr: "spam@evil.test" };

    for (const own of ["a@example.com", "A+tag@Example.com"]) {
      // eslint-disable-next-line no-await-in-loop -- each resolve may create a thread
      const stranger = await resolveThreadId(db, {
        ...base,
        participants: [{ address: "spam@evil.test" }, { address: own }],
      });
      expect(stranger.threadId).not.toBe(threadId);
    }

    const colleague = await resolveThreadId(db, {
      ...base,
      fromAddr: "bob@acct.test",
      participants: [
        { address: "bob@acct.test" },
        { address: "a@example.com" },
        { address: "accountant@acct.test" },
      ],
    });
    expect(colleague).toEqual({ threadId, joinedByHeader: false, joinedBySubject: true });
  });

  it("landing in an existing chain-root thread counts as a header join", async () => {
    const input = {
      mailboxId: MAILBOX_ID,
      subject: "Re: List post",
      references: ["<root@list.test>", "<post-2@list.test>"],
      participants: [{ address: "member@list.test" }],
      fromAddr: "member@list.test",
    };
    const first = await resolveThreadId(db, input);
    expect(first.joinedByHeader).toBe(false);

    const spliced = await resolveThreadId(db, {
      ...input,
      references: ["<root@list.test>"],
      participants: [{ address: "spam@evil.test" }],
      fromAddr: "spam@evil.test",
    });
    expect(spliced.threadId).toBe(first.threadId);
    expect(spliced.joinedByHeader).toBe(true);
  });

  it("matches a References chain longer than D1's bound-parameter limit", async () => {
    const threadId = await seedThread({ from: "x@example.com", parentId: "<p120@list.test>" });
    const references = Array.from({ length: 150 }, (_, i) => `<p${i}@list.test>`);
    const resolved = await resolveThreadId(db, {
      mailboxId: MAILBOX_ID,
      subject: "Re: Hello",
      inReplyTo: "<p149@list.test>",
      references,
      participants: [{ address: "x@example.com" }],
      fromAddr: "x@example.com",
    });
    expect(resolved.threadId).toBe(threadId);
    expect(resolved.joinedByHeader).toBe(true);
  });
});

async function seedTrashed(): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(thread).values({
    id,
    mailboxId: MAILBOX_ID,
    subjectNorm: "hello",
    lastMsgAt: new Date("2024-01-01T00:00:00Z"),
    msgCount: 1,
    participants: [{ address: "x@example.com" }],
    trashed: true,
    trashedAt: new Date("2024-01-01T00:00:00Z"),
  });
  return id;
}

describe("bumpThread — trash resurfacing", () => {
  it("resurfaces a trashed thread when untrash is set (live delivery / reply)", async () => {
    const id = await seedTrashed();
    await bumpThread(
      db,
      id,
      new Date("2024-02-02T00:00:00Z"),
      [{ address: "x@example.com" }],
      1,
      true,
    );

    const th = (await db.query.thread.findFirst({ where: eq(thread.id, id) }))!;
    expect(th.trashed).toBe(false);
    expect(th.trashedAt).toBeNull();
    expect(th.msgCount).toBe(2);
    expect(th.unreadCount).toBe(1);
  });

  it("leaves a trashed thread trashed when untrash is not set (import)", async () => {
    const id = await seedTrashed();
    await bumpThread(db, id, new Date("2024-02-02T00:00:00Z"), [{ address: "x@example.com" }], 0);

    const th = (await db.query.thread.findFirst({ where: eq(thread.id, id) }))!;
    expect(th.trashed).toBe(true);
    expect(th.trashedAt).toEqual(new Date("2024-01-01T00:00:00Z"));
    expect(th.msgCount).toBe(2);
  });

  it("does not touch trash state on a non-trashed thread", async () => {
    const id = crypto.randomUUID();
    await db.insert(thread).values({
      id,
      mailboxId: MAILBOX_ID,
      subjectNorm: "hello",
      lastMsgAt: new Date("2024-01-01T00:00:00Z"),
      msgCount: 1,
      participants: [{ address: "x@example.com" }],
    });
    await bumpThread(
      db,
      id,
      new Date("2024-02-02T00:00:00Z"),
      [{ address: "x@example.com" }],
      1,
      true,
    );

    const th = (await db.query.thread.findFirst({ where: eq(thread.id, id) }))!;
    expect(th.trashed).toBe(false);
    expect(th.trashedAt).toBeNull();
  });
});

async function seedAt(lastMsgAt: Date, msgCount: number): Promise<string> {
  const id = crypto.randomUUID();
  await db
    .insert(thread)
    .values({ id, mailboxId: MAILBOX_ID, subjectNorm: "x", lastMsgAt, msgCount });
  return id;
}

const at = async (id: string) =>
  (await db.query.thread.findFirst({ where: eq(thread.id, id) }))!.lastMsgAt;

describe("bumpThread — lastMsgAt", () => {
  it("never moves back when an older message is added", async () => {
    const id = await seedAt(new Date("2024-06-01T00:00:00Z"), 2);
    await bumpThread(db, id, new Date("2019-01-01T00:00:00Z"), [], 0);
    expect(await at(id)).toEqual(new Date("2024-06-01T00:00:00Z"));
    await bumpThread(db, id, new Date("2024-07-01T00:00:00Z"), [], 0);
    expect(await at(id)).toEqual(new Date("2024-07-01T00:00:00Z"));
  });

  it("takes the first message's date over the creation placeholder", async () => {
    const id = await seedAt(new Date(), 0);
    await bumpThread(db, id, new Date("2019-01-01T00:00:00Z"), [], 0);
    expect(await at(id)).toEqual(new Date("2019-01-01T00:00:00Z"));
  });
});
