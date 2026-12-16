import { attachment, mailbox, message } from "@cfmail/db/schema";
import type { SendMessageInput } from "@cfmail/shared/schemas";
import { eq } from "drizzle-orm";
import * as openpgp from "openpgp";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getOrCreatePgpMasterKey } from "../src/config.ts";
import type { Env } from "../src/env.ts";
import { servedRaw } from "../src/mail/blobs.ts";
import { generateKeypair, type MailboxKeyMaterial, wrapSecret } from "../src/mail/pgp.ts";
import { buildQuote } from "../src/mail/quote.ts";
import { sendFromMailbox } from "../src/mail/send.ts";
import { applyMigrationsOnce, db, e, resetDb } from "./support/app.ts";
import { MAILBOX_ID, OWNER_ID, seedBase, seedContactKey, seedThread } from "./support/seed.ts";

function envWith(email: { send: unknown }): Env {
  return { ...e, EMAIL: email as unknown as Env["EMAIL"] } as Env;
}

function emailOk(): { send: ReturnType<typeof vi.fn> } {
  return { send: vi.fn(async () => ({ messageId: "platform-mid" })) };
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
});

// Records each raw per-recipient send; addresses in `fail` are rejected.
function recorder(fail: string[] = []) {
  const raws = new Map<string, string>();
  // A raw EmailMessage carries its body as a stream; a structured send has none.
  const send = vi.fn(async (m: { to: string; raw?: ReadableStream }) => {
    if (m.raw === undefined) return { messageId: "platform-mid" };
    if (fail.includes(m.to)) throw new Error("suppressed");
    raws.set(m.to, await new Response(m.raw).text());
    return undefined;
  });
  return { send, raws };
}

async function keyIdsOf(raw: string): Promise<string[]> {
  const armored = raw.slice(raw.indexOf("-----BEGIN PGP MESSAGE-----"));
  const msg = await openpgp.readMessage({ armoredMessage: armored });
  return msg
    .getEncryptionKeyIDs()
    .map((k) => k.toHex())
    .toSorted();
}

async function encKeyId(k: MailboxKeyMaterial): Promise<string> {
  const key = await openpgp.readKey({ armoredKey: k.publicArmored });
  return (await key.getEncryptionKey()).getKeyID().toHex();
}

describe("sendFromMailbox — gateway PGP", () => {
  let mbKey: MailboxKeyMaterial;
  let alice: MailboxKeyMaterial;
  let bob: MailboxKeyMaterial;
  const ALICE = "alice@elsewhere.test";
  const BOB = "bob@elsewhere.test";

  beforeAll(async () => {
    [mbKey, alice, bob] = await Promise.all([
      generateKeypair("Team", "team@example.com"),
      generateKeypair("Alice", ALICE),
      generateKeypair("Bob", BOB),
    ]);
  }, 30_000);

  async function enablePgp(pgpMode: "sign" | "sign_encrypt", privWrapped?: string): Promise<void> {
    const master = await getOrCreatePgpMasterKey(db());
    await db()
      .update(mailbox)
      .set({
        pgpMode,
        pgpAutoFetch: false,
        pgpPublicKey: mbKey.publicArmored,
        pgpPrivateKeyWrapped: privWrapped ?? (await wrapSecret(master, mbKey.privateArmored)),
        pgpPassphraseWrapped: await wrapSecret(master, mbKey.passphrase),
      })
      .where(eq(mailbox.id, MAILBOX_ID));
  }

  it("encrypts to Bcc recipients separately so no ciphertext reveals them", async () => {
    await enablePgp("sign_encrypt");
    await seedContactKey(db(), MAILBOX_ID, ALICE, { publicKey: alice.publicArmored });
    await seedContactKey(db(), MAILBOX_ID, BOB, { publicKey: bob.publicArmored });
    const email = recorder();
    const res = await sendFromMailbox(
      envWith(email),
      db(),
      OWNER_ID,
      input({ to: [{ address: ALICE }], bcc: [{ address: BOB }] }),
    );

    expect(res.pgpWarning).toBeUndefined();
    const [a, b, self] = await Promise.all([alice, bob, mbKey].map(encKeyId));
    expect(await keyIdsOf(email.raws.get(ALICE)!)).toEqual([a!, self!].toSorted());
    expect(await keyIdsOf(email.raws.get(BOB)!)).toEqual([b!, self!].toSorted());
    expect(email.raws.get(ALICE)).not.toContain(BOB);
    const row = await db().query.message.findFirst({ where: eq(message.id, res.messageId) });
    expect(row).toMatchObject({ pgpEncrypted: true, pgpSigned: true });
  });

  it("falls back to signed-only when a recipient key is expired or unusable", async () => {
    await enablePgp("sign_encrypt");
    await seedContactKey(db(), MAILBOX_ID, ALICE, {
      publicKey: alice.publicArmored,
      expiresAt: new Date(Date.now() - 60_000),
    });
    await seedContactKey(db(), MAILBOX_ID, BOB); // malformed armor
    const email = recorder();
    const res = await sendFromMailbox(
      envWith(email),
      db(),
      OWNER_ID,
      input({ to: [{ address: ALICE }, { address: BOB }] }),
    );

    expect(res.pgpWarning).toMatch(/signed-only/);
    expect(email.raws.get(ALICE)).toContain("multipart/signed");
    const row = await db().query.message.findFirst({ where: eq(message.id, res.messageId) });
    expect(row).toMatchObject({ pgpEncrypted: false, pgpSigned: true });
  });

  it("sends a plain message when signing fails", async () => {
    await enablePgp("sign", "bm90.YXJlYWxibG9i");
    const email = recorder();
    const res = await sendFromMailbox(envWith(email), db(), OWNER_ID, input());

    expect(res.pgpWarning).toMatch(/without PGP/);
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.raws.size).toBe(0);
    const row = await db().query.message.findFirst({ where: eq(message.id, res.messageId) });
    expect(row).toMatchObject({ pgpEncrypted: false, pgpSigned: false });
  });

  it("keeps the Sent record when only some recipients fail, naming them", async () => {
    await enablePgp("sign");
    const email = recorder([BOB]);
    const res = await sendFromMailbox(
      envWith(email),
      db(),
      OWNER_ID,
      input({ to: [{ address: ALICE }, { address: BOB }] }),
    );

    expect(res.pgpWarning).toContain(BOB);
    expect(res.pgpWarning).not.toContain(ALICE);
    expect([...email.raws.keys()]).toEqual([ALICE]);
    expect(await db().query.message.findMany()).toHaveLength(1);
  });

  it("rolls back when every recipient fails", async () => {
    await enablePgp("sign");
    const all = input({ to: [{ address: ALICE }, { address: BOB }] });
    await expect(
      sendFromMailbox(envWith(recorder([ALICE, BOB])), db(), OWNER_ID, all),
    ).rejects.toMatchObject({ code: "upstream" });
    expect(await db().query.message.findMany()).toHaveLength(0);
  });
});

async function setSignature(signature: string): Promise<void> {
  await db().update(mailbox).set({ signature }).where(eq(mailbox.id, MAILBOX_ID));
}

describe("sendFromMailbox — body and bookkeeping", () => {
  it("derives the text part of an HTML-only send before signing it", async () => {
    await setSignature("Jane");
    const email = emailOk();
    const res = await sendFromMailbox(
      envWith(email),
      db(),
      OWNER_ID,
      input({ text: undefined, html: "<p>Hello <b>world</b></p>" }),
    );
    const call = email.send.mock.calls[0]![0] as { text?: string; html: string };
    expect(call.text).toBe("Hello world\n\n-- \nJane");
    const row = await db().query.message.findFirst({ where: eq(message.id, res.messageId) });
    expect(row?.snippet).toMatch(/^Hello world/);
  });

  it("sends an image-only HTML body without a signature-only text part", async () => {
    await setSignature("Jane");
    const email = emailOk();
    await sendFromMailbox(
      envWith(email),
      db(),
      OWNER_ID,
      input({ text: undefined, html: '<img src="https://x.test/a.png">' }),
    );
    const call = email.send.mock.calls[0]![0] as { text?: string; html: string };
    expect(call.text).toBeUndefined();
    expect(call.html).toContain("Jane");
  });

  it("archives the Sent copy under the Message-ID the platform assigned", async () => {
    const res = await sendFromMailbox(envWith(emailOk()), db(), OWNER_ID, input());
    const row = await db().query.message.findFirst({ where: eq(message.id, res.messageId) });
    expect(row?.messageIdHdr).toBe("<platform-mid>");
    const eml = await (await e.BLOBS.get(row!.rawR2Key!))!.text();
    expect(eml).toMatch(/^Message-ID: <platform-mid>\r?$/im);
    expect(row?.sizeBytes).toBe(new TextEncoder().encode(eml).byteLength);
    expect(row?.rfc822Size).toBe(servedRaw(new TextEncoder().encode(eml)).byteLength);
  });

  it("reports success once delivered, even when the bookkeeping after it fails", async () => {
    const real = db();
    let delivered = false;
    const flaky = new Proxy(real, {
      get(target, prop) {
        if (delivered && (prop === "insert" || prop === "update")) {
          return () => {
            throw new Error("D1 hiccup");
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const send = vi.fn(async () => {
      delivered = true;
      return { messageId: "platform-mid" };
    });
    const res = await sendFromMailbox(
      envWith({ send }),
      flaky,
      OWNER_ID,
      input({ followUpDays: 3 }),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      await real.query.message.findFirst({ where: eq(message.id, res.messageId) }),
    ).toBeDefined();
  });
});

async function seedOriginal(html: string, plain?: string): Promise<string> {
  const { messageId } = await seedThread(db());
  const rawKey = `raw/${MAILBOX_ID}/test/${messageId}.eml`;
  await e.BLOBS.put(rawKey, `Content-Type: text/html; charset=utf-8\r\n\r\n${html}`);
  let plainKey: string | null = null;
  if (plain) {
    plainKey = `raw/${MAILBOX_ID}/test/${messageId}.plain.eml`;
    await e.BLOBS.put(plainKey, `Content-Type: text/plain; charset=utf-8\r\n\r\n${plain}`);
  }
  await db()
    .update(message)
    .set({ rawR2Key: rawKey, plainR2Key: plainKey })
    .where(eq(message.id, messageId));
  const atts = [
    { name: "invoice.pdf", type: "application/pdf", inline: false, cid: null },
    { name: "logo.png", type: "image/png", inline: true, cid: "<logo@x>" },
    { name: "unused.png", type: "image/png", inline: true, cid: "<unused@x>" },
  ];
  await Promise.all(
    atts.map(async (a, i) => {
      const r2Key = `att/${messageId}/${i}-${a.name}`;
      await e.BLOBS.put(r2Key, `bytes of ${a.name}`);
      await db()
        .insert(attachment)
        .values({
          id: `${messageId}-att-${i}`,
          messageId,
          filename: a.name,
          contentType: a.type,
          sizeBytes: 10,
          r2Key,
          inline: a.inline,
          contentId: a.cid,
        });
    }),
  );
  return messageId;
}

describe("buildQuote", () => {
  it("forwards the original's attachments onto the sent message", async () => {
    const orig = await seedOriginal('<p>see</p><img src="cid:logo@x">');
    const quote = await buildQuote(e, db(), OWNER_ID, { messageId: orig, kind: "forward" });
    const names = ["invoice.pdf", "logo.png", "unused.png"];
    expect(quote?.attachments.map((a) => a.filename).toSorted()).toEqual(names);

    const email = emailOk();
    const res = await sendFromMailbox(envWith(email), db(), OWNER_ID, input(), quote);
    const sent = await db().query.attachment.findMany({
      where: eq(attachment.messageId, res.messageId),
    });
    expect(sent.map((a) => a.filename).toSorted()).toEqual(names);
    const pdf = sent.find((a) => a.filename === "invoice.pdf")!;
    expect(pdf.r2Key.startsWith(`att/${res.messageId}/`)).toBe(true);
    expect(await (await e.BLOBS.get(pdf.r2Key))?.text()).toBe("bytes of invoice.pdf");
    const call = email.send.mock.calls[0]![0] as { attachments: unknown[] };
    expect(call.attachments).toHaveLength(3);
  });

  it("forwards without the original's files when they are too large to send", async () => {
    const orig = await seedOriginal("<p>see</p>");
    await db()
      .update(attachment)
      .set({ sizeBytes: 10 * 1024 * 1024 })
      .where(eq(attachment.messageId, orig));
    const quote = await buildQuote(e, db(), OWNER_ID, { messageId: orig, kind: "forward" });
    const email = emailOk();
    const res = await sendFromMailbox(envWith(email), db(), OWNER_ID, input(), quote);
    expect(res.pgpWarning).toMatch(/too large/);
    const call = email.send.mock.calls[0]![0] as { attachments?: unknown[]; text: string };
    expect(call.attachments).toBeUndefined();
    expect(call.text).toContain("Forwarded message");
  });

  it("leaves out the attachments the user removed from a forward", async () => {
    const orig = await seedOriginal('<p>see</p><img src="cid:logo@x">');
    const quote = await buildQuote(e, db(), OWNER_ID, {
      messageId: orig,
      kind: "forward",
      omitAttachmentIds: [`${orig}-att-0`, `${orig}-att-2`],
    });
    expect(quote?.attachments.map((a) => a.filename)).toEqual(["logo.png"]);

    const email = emailOk();
    const res = await sendFromMailbox(envWith(email), db(), OWNER_ID, input(), quote);
    const sent = await db().query.attachment.findMany({
      where: eq(attachment.messageId, res.messageId),
    });
    expect(sent.map((a) => a.filename)).toEqual(["logo.png"]);
  });

  it("replies with only the inline images the quote references", async () => {
    const orig = await seedOriginal('<p>see</p><img src="cid:logo%40x">');
    const quote = await buildQuote(e, db(), OWNER_ID, { messageId: orig, kind: "reply" });
    expect(quote?.attachments.map((a) => a.filename)).toEqual(["logo.png"]);
  });

  it("quotes only the original's body, never its styles or document shell", async () => {
    const orig = await seedOriginal(
      "<!DOCTYPE html><html><head><title>News</title><style>body{color:#fff}</style>" +
        '<link rel="stylesheet" href="https://x.test/a.css"></head>' +
        '<body bgcolor="#000"><style>p{color:#fff}</style><p>Fish &amp; chips</p></body></html>',
    );
    const quote = await buildQuote(e, db(), OWNER_ID, { messageId: orig, kind: "reply" });
    expect(quote?.html).toContain("<p>Fish &amp; chips</p>");
    expect(quote?.html).not.toMatch(/<(html|head|body|style|link|title)\b|color:#fff|DOCTYPE/i);
    expect(quote?.text).toContain("> Fish & chips");
    expect(quote?.text).not.toMatch(/color|News/);
  });

  it("quotes the decrypted plaintext of a gateway-PGP message", async () => {
    const orig = await seedOriginal("-----BEGIN PGP MESSAGE-----", "the secret plan");
    const quote = await buildQuote(e, db(), OWNER_ID, { messageId: orig, kind: "reply" });
    expect(quote?.text).toContain("> the secret plan");
    expect(quote?.html).not.toContain("BEGIN PGP");
  });
});
