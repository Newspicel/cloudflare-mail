import { applyD1Migrations, env } from "cloudflare:test";
import { makeDB } from "@cfmail/db";
import { attachment, domain, mailbox, message, thread, user } from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import { ingestRaw, isAuthenticated } from "../src/mail/ingest.ts";
import { parseMime } from "../src/mail/mime.ts";
import type { SpamEvaluation } from "../src/mail/spam.ts";

const e = env as unknown as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };

let db: ReturnType<typeof makeDB>;

const OWNER_ID = "user-owner";
const DOMAIN_ID = "domain-1";
const MAILBOX_ID = "mailbox-1";
const ADDRESS = "me@example.com";

async function reset(): Promise<void> {
  await e.DB.batch([
    e.DB.prepare("DELETE FROM attachment"),
    e.DB.prepare("DELETE FROM message"),
    e.DB.prepare("DELETE FROM thread"),
    e.DB.prepare("DELETE FROM mailbox"),
    e.DB.prepare("DELETE FROM domain"),
    e.DB.prepare("DELETE FROM user"),
  ]);
}

async function seed(): Promise<void> {
  await db.insert(user).values({ id: OWNER_ID, name: "Owner", email: "owner@example.com" });
  await db.insert(domain).values({ id: DOMAIN_ID, name: "example.com" });
  await db.insert(mailbox).values({
    id: MAILBOX_ID,
    domainId: DOMAIN_ID,
    localPart: "me",
    type: "personal",
    ownerUserId: OWNER_ID,
  });
}

function eml(
  opts: {
    from?: string;
    to?: string;
    subject?: string;
    messageId?: string;
    body?: string;
    headers?: string[];
  } = {},
): ArrayBuffer {
  const lines = [
    `From: ${opts.from ?? `Sender <sender@elsewhere.com>`}`,
    `To: ${opts.to ?? `Me <${ADDRESS}>`}`,
    `Subject: ${opts.subject ?? "Imported"}`,
  ];
  if (opts.messageId) lines.push(`Message-ID: ${opts.messageId}`);
  if (opts.headers) lines.push(...opts.headers);
  lines.push("", opts.body ?? "Hello from an import.", "");
  return new TextEncoder().encode(lines.join("\r\n")).buffer as ArrayBuffer;
}

// Defaults matching the import endpoint: no spam evaluation, explicit direction.
function importOpts(over: Partial<Parameters<typeof ingestRaw>[2]> = {}) {
  return {
    mailboxId: MAILBOX_ID,
    raw: eml(),
    direction: "in" as const,
    deliveredTo: null,
    flags: 0,
    receivedAt: new Date("2024-01-02T03:04:05Z"),
    sentAt: null,
    spam: null as SpamEvaluation | null,
    ...over,
  };
}

beforeAll(async () => {
  await applyD1Migrations(e.DB, e.TEST_MIGRATIONS);
  db = makeDB(e.DB);
});

beforeEach(async () => {
  await reset();
  await seed();
});

describe("ingestRaw — inbound import", () => {
  it("stores an inbound message, archives the raw blob, and bumps the thread", async () => {
    const res = await ingestRaw(e, db, importOpts());
    expect(res.isNewThread).toBe(true);

    const row = (await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) }))[0]!;
    expect(row.direction).toBe("in");
    expect(row.subject).toBe("Imported");
    expect(row.fromAddr).toBe("sender@elsewhere.com");
    expect(row.receivedAt).toEqual(new Date("2024-01-02T03:04:05Z"));
    expect(row.sentAt).toBeNull();
    expect(row.rawR2Key).toMatch(new RegExp(`^raw/${MAILBOX_ID}/[0-9a-f-]+\\.eml$`));

    const blob = await e.BLOBS.get(row.rawR2Key!);
    expect(blob).not.toBeNull();
    expect(blob!.httpMetadata?.contentType).toBe("message/rfc822");

    const th = (await db.query.thread.findMany({ where: eq(thread.mailboxId, MAILBOX_ID) }))[0]!;
    expect(th.msgCount).toBe(1);
    expect(th.lastMsgAt).toEqual(new Date("2024-01-02T03:04:05Z"));
  });

  it("splits a comma-separated References header and keeps one In-Reply-To id", async () => {
    await ingestRaw(
      e,
      db,
      importOpts({
        raw: eml({
          messageId: "<child@elsewhere.com>",
          headers: [
            "References: <root@example.com>,<mid@outlook.com>",
            "In-Reply-To: Sender <mid@outlook.com>",
          ],
        }),
      }),
    );

    const row = (await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) }))[0]!;
    expect(row.references).toEqual(["<root@example.com>", "<mid@outlook.com>"]);
    expect(row.inReplyTo).toBe("<mid@outlook.com>");
  });

  it("counts an unseen inbound message as unread", async () => {
    await ingestRaw(e, db, importOpts({ flags: 0 }));
    const th = (await db.query.thread.findMany({ where: eq(thread.mailboxId, MAILBOX_ID) }))[0]!;
    expect(th.unreadCount).toBe(1);
  });

  it("does not count a SEEN inbound message as unread", async () => {
    await ingestRaw(e, db, importOpts({ flags: Flag.SEEN }));
    const th = (await db.query.thread.findMany({ where: eq(thread.mailboxId, MAILBOX_ID) }))[0]!;
    expect(th.unreadCount).toBe(0);
  });
});

describe("ingestRaw — trash flag", () => {
  it("stamps trashedAt on a message stored already trashed, and only then", async () => {
    await ingestRaw(e, db, importOpts({ flags: Flag.TRASH }));
    await ingestRaw(e, db, importOpts({ raw: eml({ subject: "Other" }) }));
    const rows = await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) });
    expect(rows.find((r) => r.flags & Flag.TRASH)?.trashedAt).toBeInstanceOf(Date);
    expect(rows.find((r) => !(r.flags & Flag.TRASH))?.trashedAt).toBeNull();
  });
});

describe("ingestRaw — future dates", () => {
  it("stores a Date a year ahead as the time of receipt, inbound and outbound", async () => {
    const ahead = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    const before = Date.now();
    await ingestRaw(e, db, importOpts({ receivedAt: ahead }));
    await ingestRaw(
      e,
      db,
      importOpts({
        raw: eml({ from: `Me <${ADDRESS}>`, subject: "Sent ahead" }),
        direction: "out",
        receivedAt: null,
        sentAt: ahead,
      }),
    );
    const after = Date.now();

    const rows = await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) });
    const dates = rows.map((r) => (r.receivedAt ?? r.sentAt)!.getTime());
    const threads = await db.query.thread.findMany({ where: eq(thread.mailboxId, MAILBOX_ID) });
    for (const t of [...dates, ...threads.map((th) => th.lastMsgAt.getTime())]) {
      expect(t).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
      expect(t).toBeLessThanOrEqual(after);
    }
  });
});

describe("ingestRaw — outbound import", () => {
  it("stores an outbound message with sentAt and never bumps unread", async () => {
    await ingestRaw(
      e,
      db,
      importOpts({
        raw: eml({ from: `Me <${ADDRESS}>`, to: "Friend <friend@elsewhere.com>" }),
        direction: "out",
        receivedAt: null,
        sentAt: new Date("2024-05-06T07:08:09Z"),
      }),
    );

    const row = (await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) }))[0]!;
    expect(row.direction).toBe("out");
    expect(row.sentAt).toEqual(new Date("2024-05-06T07:08:09Z"));
    expect(row.receivedAt).toBeNull();

    const th = (await db.query.thread.findMany({ where: eq(thread.mailboxId, MAILBOX_ID) }))[0]!;
    expect(th.unreadCount).toBe(0);
    expect(th.lastMsgAt).toEqual(new Date("2024-05-06T07:08:09Z"));
  });
});

describe("ingestRaw — spam=null (import never files or scores)", () => {
  it("leaves all spam fields null and never auto-files to Spam", async () => {
    await ingestRaw(e, db, importOpts({ spam: null }));
    const row = (await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) }))[0]!;
    expect(row.spamVerdict).toBeNull();
    expect(row.spamScore).toBeNull();
    expect(row.spamReasons).toBeNull();
    expect(row.spamAuth).toBeNull();

    const th = (await db.query.thread.findMany({ where: eq(thread.mailboxId, MAILBOX_ID) }))[0]!;
    expect(th.spam).toBe(false);
  });

  it("auto-files a brand-new thread when spam.folderSpam is set", async () => {
    const spam: SpamEvaluation = {
      verdict: "spam",
      score: 9,
      reasons: ["dmarc=fail"],
      auth: { spf: "fail", dkim: "fail", dmarc: "fail" },
      folderSpam: true,
      reject: null,
    };
    await ingestRaw(e, db, importOpts({ spam }));
    const th = (await db.query.thread.findMany({ where: eq(thread.mailboxId, MAILBOX_ID) }))[0]!;
    expect(th.spam).toBe(true);
    const row = (await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) }))[0]!;
    expect(row.spamVerdict).toBe("spam");
  });
});

describe("ingestRaw — attachments", () => {
  const RAW = [
    `From: Sender <sender@elsewhere.com>`,
    `To: Me <${ADDRESS}>`,
    `Subject: With attachment`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/mixed; boundary="B"`,
    ``,
    `--B`,
    `Content-Type: text/plain; charset=utf-8`,
    ``,
    `body`,
    `--B`,
    `Content-Type: application/pdf; name="weird name!.pdf"`,
    `Content-Disposition: attachment; filename="weird name!.pdf"`,
    `Content-Transfer-Encoding: base64`,
    ``,
    `aGVsbG8=`,
    `--B--`,
    ``,
  ].join("\r\n");

  it("stores attachments to R2 with a sanitized filename in the key", async () => {
    await ingestRaw(
      e,
      db,
      importOpts({ raw: new TextEncoder().encode(RAW).buffer as ArrayBuffer }),
    );
    const row = (await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) }))[0]!;
    const atts = await db.query.attachment.findMany({ where: eq(attachment.messageId, row.id) });
    expect(atts).toHaveLength(1);
    const att = atts[0]!;
    expect(att.filename).toBe("weird name!.pdf"); // original kept on the row
    expect(att.r2Key).toBe(`att/${row.id}/0-weird_name_.pdf`); // sanitized in the key
    expect(await (await e.BLOBS.get(att.r2Key))!.text()).toBe("hello");
  });
});

async function trashThe(threadId: string): Promise<void> {
  await db
    .update(thread)
    .set({ trashed: true, trashedAt: new Date() })
    .where(eq(thread.id, threadId));
}

describe("ingestRaw — trashed thread resurfacing", () => {
  // Ingest two messages that thread together via the subject window. Recent
  // dates keep the thread inside the 7-day window so the second joins it.
  const now = new Date();

  it("a live inbound reply pulls a trashed thread back out of the trash", async () => {
    const first = await ingestRaw(
      e,
      db,
      importOpts({ raw: eml({ subject: "Project sync" }), receivedAt: now, live: true }),
    );
    await trashThe(first.threadId);

    const second = await ingestRaw(
      e,
      db,
      importOpts({ raw: eml({ subject: "Re: Project sync" }), receivedAt: now, live: true }),
    );
    expect(second.threadId).toBe(first.threadId);
    expect(second.isNewThread).toBe(false);

    const th = (await db.query.thread.findFirst({ where: eq(thread.id, first.threadId) }))!;
    expect(th.trashed).toBe(false);
    expect(th.trashedAt).toBeNull();
  });

  it("a historical import does not resurrect a trashed thread", async () => {
    const first = await ingestRaw(
      e,
      db,
      importOpts({ raw: eml({ subject: "Project sync" }), receivedAt: now, live: true }),
    );
    await trashThe(first.threadId);

    const second = await ingestRaw(
      e,
      db,
      importOpts({ raw: eml({ subject: "Re: Project sync" }), receivedAt: now }),
    );
    expect(second.threadId).toBe(first.threadId);

    const th = (await db.query.thread.findFirst({ where: eq(thread.id, first.threadId) }))!;
    expect(th.trashed).toBe(true);
  });
});

describe("ingestRaw — atomicity", () => {
  it("records the served size", async () => {
    const raw = eml({ body: "line\nline" });
    const { messageId } = await ingestRaw(e, db, importOpts({ raw }));
    const row = await db.query.message.findFirst({ where: eq(message.id, messageId) });
    expect(row?.rfc822Size).toBe(raw.byteLength + 1);
  });

  it("leaves no rows or blobs behind when a step fails", async () => {
    const parsed = await parseMime(eml());
    const failing = {
      ...e,
      BLOBS: {
        put: (key: string, ...rest: unknown[]) =>
          key.startsWith("att/")
            ? Promise.reject(new Error("r2 down"))
            : (e.BLOBS.put as (...a: unknown[]) => Promise<unknown>)(key, ...rest),
        delete: (keys: string[]) => e.BLOBS.delete(keys),
      },
    } as unknown as Env;
    const withAtt = {
      ...parsed,
      attachments: [{ filename: "a.txt", mimeType: "text/plain", content: "x" }],
    } as typeof parsed;
    const rawBlobs = async () =>
      (await e.BLOBS.list({ prefix: `raw/${MAILBOX_ID}/` })).objects.length;
    const before = await rawBlobs();
    await expect(ingestRaw(failing, db, importOpts({ parsed: withAtt }))).rejects.toThrow(
      "r2 down",
    );
    expect(await db.query.message.findMany()).toHaveLength(0);
    expect(await db.query.thread.findMany()).toHaveLength(0);
    expect(await rawBlobs()).toBe(before);
  });
});

describe("ingestRaw — header normalization", () => {
  it("stores group members as recipients and the Reply-To of inbound mail", async () => {
    await ingestRaw(
      e,
      db,
      importOpts({
        raw: eml({
          to: "Team: A <a@x.com>, b@y.com;, undisclosed-recipients:;",
          headers: ["Cc: Others: <c@z.com>;", "Reply-To: Desk <desk@elsewhere.com>"],
        }),
      }),
    );
    const row = (await db.query.message.findMany())[0]!;
    expect(row.toAddrs).toEqual([{ name: "A", address: "a@x.com" }, { address: "b@y.com" }]);
    expect(row.ccAddrs).toEqual([{ address: "c@z.com" }]);
    expect(row.toText).toBe("A a@x.com b@y.com c@z.com");
    expect(row.replyToAddrs).toEqual([{ name: "Desk", address: "desk@elsewhere.com" }]);
  });

  it("stores a bracketless Message-ID in <id@host> form", async () => {
    await ingestRaw(e, db, importOpts({ raw: eml({ messageId: "20261201.12345@host" }) }));
    const row = (await db.query.message.findMany())[0]!;
    expect(row.messageIdHdr).toBe("<20261201.12345@host>");
    expect(row.replyToAddrs).toBeNull();
  });
});

describe("isAuthenticated", () => {
  it("trusts DMARC pass alone", () => {
    expect(isAuthenticated({ spf: "fail", dkim: "fail", dmarc: "pass" })).toBe(true);
  });

  it("does not trust unaligned SPF+DKIM passes", () => {
    expect(isAuthenticated({ spf: "pass", dkim: "pass", dmarc: "fail" })).toBe(false);
    expect(isAuthenticated({ spf: "pass", dkim: "pass", dmarc: "none" })).toBe(false);
    expect(isAuthenticated({ spf: "pass", dkim: "pass" })).toBe(false);
  });

  it("does not trust SPF-only or DKIM-only", () => {
    expect(isAuthenticated({ spf: "pass", dkim: "fail", dmarc: "none" })).toBe(false);
    expect(isAuthenticated({ spf: "fail", dkim: "pass", dmarc: "none" })).toBe(false);
  });
});
