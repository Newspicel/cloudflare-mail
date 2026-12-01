import { EmailMessage } from "cloudflare:email";
import type { DB } from "@cfmail/db";
import {
  attachment,
  contactKey,
  domain,
  mailbox,
  message,
  reminder,
  thread,
} from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { ATTACHMENT_LIMITS } from "@cfmail/shared/limits";
import type { SendMessageInput } from "@cfmail/shared/schemas";
import { and, count, eq, inArray } from "drizzle-orm";
import { getOrCreatePgpMasterKey } from "../config.ts";
import type { Env } from "../env.ts";
import { AppError } from "../errors.ts";
import { broadcastToMailbox } from "../hub.ts";
import { escapeHtml } from "../lib/encoding.ts";
import { servedRaw } from "./blobs.ts";
import {
  addrsToText,
  bodyForIndex,
  buildMime,
  htmlToText,
  snippet,
  type ThreadingHeaders,
} from "./mime.ts";
import {
  buildEncryptedMime,
  buildSignedMime,
  canEncryptTo,
  type MailContent,
  type PgpHeaders,
  unwrapSecret,
} from "./pgp.ts";
import type { BuiltQuote } from "./quote.ts";
import { chunk } from "./thread-ops.ts";
import { bumpThread, resolveThreadId } from "./threads.ts";
import { fetchWkdKey } from "./wkd.ts";

const utf8Encoder = new TextEncoder();
// 8 bound columns per attachment row, under D1's 100-parameter cap.
const ATTACHMENT_ROWS_PER_INSERT = 12;

export async function sendFromMailbox(
  env: Env,
  db: DB,
  // null for key-authed service sends — there is no user to broadcast to.
  userId: string | null,
  input: SendMessageInput,
  // Reply/forward quote, resolved server-side (see mail/quote.ts).
  quote?: BuiltQuote,
): Promise<{ messageId: string; threadId: string; pgpWarning?: string }> {
  const mb = await db.query.mailbox.findFirst({
    where: eq(mailbox.id, input.mailboxId),
    columns: {
      id: true,
      localPart: true,
      domainId: true,
      displayName: true,
      replyTo: true,
      signature: true,
      pgpMode: true,
      pgpPublicKey: true,
      pgpPrivateKeyWrapped: true,
      pgpPassphraseWrapped: true,
      pgpAutoFetch: true,
    },
  });
  if (!mb) throw new AppError("not_found", "This mailbox no longer exists.");

  const dom = await db.query.domain.findFirst({
    where: eq(domain.id, mb.domainId),
    columns: { name: true },
  });
  if (!dom) throw new AppError("internal", "This mailbox's domain no longer exists.");

  const fromAddr = resolveFromAddr(input.fromAddress, mb.localPart, dom.name);
  const fromName = mb.displayName ?? undefined;
  const fromField: string | { name: string; email: string } = fromName
    ? { name: fromName, email: fromAddr }
    : fromAddr;
  const replyToAddr = mb.replyTo ?? undefined;
  const signature = signatureBody(mb.signature);
  // An HTML-only body gets a text alternative derived from it; one with no text
  // at all (just an image) goes out HTML-only, not as a lone signature.
  const bodyText = input.text?.trim() || !input.html ? input.text : htmlToText(input.html);
  let text = bodyText || !input.html ? appendSignatureText(bodyText, signature) : undefined;
  let html = appendSignatureHtml(input.html, signature);
  if (quote) {
    // A quote is HTML; synthesize an HTML part from the plain composed body when
    // the user didn't write markdown, so the quoted original renders downstream.
    let baseHtml = html;
    if (!baseHtml) {
      baseHtml = appendSignatureHtml(textToHtml(input.text ?? ""), signature) ?? "";
    }
    text = `${text ?? ""}${quote.text}`;
    html = `${baseHtml}${quote.html}`;
  }

  const warnings: string[] = [];
  const uploads = await Promise.all(
    (input.attachments ?? []).map(async (att) => {
      const obj = await env.BLOBS.get(att.r2Key);
      if (!obj) {
        throw new AppError(
          "bad_request",
          `The attachment "${att.filename}" is no longer available. Remove it and attach it again.`,
        );
      }
      return { att, obj };
    }),
  );
  const uploadBytes = uploads.reduce((n, u) => n + u.obj.size, 0);
  if (uploadBytes > ATTACHMENT_LIMITS.maxTotalBytes) {
    throw new AppError(
      "unprocessable",
      "Attachments are too large to send. Keep them under 18 MB in total.",
    );
  }
  // The original's files ride along on a forward (and its quoted cid: images on
  // a reply). They stay in the original's `att/` namespace, so they never pass
  // through the client's draft-key checks or the draft cleanup. When they would
  // push the message over the size limit, the quote goes out without them.
  let quotedAtts = quote?.attachments ?? [];
  if (
    uploadBytes + quotedAtts.reduce((n, a) => n + a.sizeBytes, 0) >
    ATTACHMENT_LIMITS.maxTotalBytes
  ) {
    quotedAtts = [];
    warnings.push("The original's attachments were too large to include.");
  }
  const [uploaded, quoted] = await Promise.all([
    Promise.all(
      uploads.map(async ({ att, obj }) => ({
        filename: att.filename,
        contentType: att.contentType,
        data: new Uint8Array(await obj.arrayBuffer()),
        inline: att.inline ?? false,
        contentId: att.contentId,
      })),
    ),
    Promise.all(
      quotedAtts.map(async (att) => {
        const obj = await env.BLOBS.get(att.r2Key);
        if (!obj) return null;
        return {
          filename: att.filename,
          contentType: att.contentType,
          data: new Uint8Array(await obj.arrayBuffer()),
          inline: att.inline,
          contentId: att.contentId ?? undefined,
        };
      }),
    ),
  ]);
  const attachmentBytes: AttachmentBytes[] = [
    ...uploaded,
    ...quoted.filter((a): a is NonNullable<typeof a> => a !== null),
  ];

  const allRecipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])];

  const sendHeaders: Record<string, string> = {};
  if (input.inReplyTo) sendHeaders["In-Reply-To"] = input.inReplyTo;
  if (input.references?.length) sendHeaders.References = input.references.join(" ");

  const sentAt = new Date();
  const messageId = crypto.randomUUID();

  // Gateway PGP: when the mailbox has a keypair and PGP is on, sign/encrypt and
  // send a raw PGP/MIME message per recipient (invariant 4 exception). Otherwise
  // the normal structured send path. Either way we archive plaintext locally so
  // search/threading keep working.
  const pgpEnabled =
    mb.pgpMode !== "off" &&
    !!mb.pgpPublicKey &&
    !!mb.pgpPrivateKeyWrapped &&
    !!mb.pgpPassphraseWrapped;

  const messageIdHdr = `<${messageId}@${dom.name}>`;

  // Build the PGP payload up front (key lookup/WKD + MIME assembly can fail)
  // so persistence below only precedes the actual delivery attempt. PGP never
  // blocks the send (invariant 8): a failure here sends a plain message.
  let pgpMail: PgpMail | null = null;
  if (pgpEnabled) {
    pgpMail = await buildPgpMail(db, {
      mailboxId: mb.id,
      pgpMode: mb.pgpMode,
      pgpAutoFetch: mb.pgpAutoFetch,
      pgpPublicKey: mb.pgpPublicKey!,
      pgpPrivateKeyWrapped: mb.pgpPrivateKeyWrapped!,
      pgpPassphraseWrapped: mb.pgpPassphraseWrapped!,
      fromAddr,
      fromName,
      replyToAddr,
      input,
      text,
      html,
      attachmentBytes,
      allRecipients,
      messageIdHdr,
      date: sentAt,
    }).catch((err: unknown) => {
      console.error(`PGP failed for mailbox ${mb.id}; sending unsigned`, err);
      warnings.push("Sent without PGP — signing failed.");
      return null;
    });
    if (pgpMail?.warning) warnings.push(pgpMail.warning);
  }

  const threading: ThreadingHeaders = { messageId: messageIdHdr };
  if (input.inReplyTo) threading.inReplyTo = input.inReplyTo;
  if (input.references?.length) threading.references = input.references;

  const { threadId } = await resolveThreadId(db, {
    mailboxId: mb.id,
    subject: input.subject,
    inReplyTo: input.inReplyTo ?? null,
    references: input.references ?? null,
    participants: [{ name: fromName, address: fromAddr }, ...allRecipients],
    fromAddr,
    trustHeaders: true,
  });

  const archive = (id: string) =>
    buildMime({
      ...threading,
      messageId: id,
      from: { name: fromName, address: fromAddr },
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      replyTo: replyToAddr,
      subject: input.subject,
      text,
      html,
      attachments: attachmentBytes,
    });
  const raw = archive(messageIdHdr);
  const rawBytes = utf8Encoder.encode(raw);

  const rawKey = `raw/${mb.id}/sent/${messageId}.eml`;
  // Same `att/<messageId>/...` layout the receive path writes (invariant 6), so
  // every reader — body endpoint, delete cleanup — treats sent and received
  // attachments identically.
  const attKeys = attachmentBytes.map(
    (a, idx) => `att/${messageId}/${idx}-${sanitizeFilename(a.filename)}`,
  );
  const bodyIndex = bodyForIndex(text, html);

  // Persist BEFORE delivering. The reverse order could deliver mail and then
  // fail persistence — the API errors, the user re-sends, and the recipient
  // gets duplicates. This way a delivery failure rolls the record back below
  // and the retry is safe.
  await Promise.all([
    env.BLOBS.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" } }),
    db.insert(message).values({
      id: messageId,
      mailboxId: mb.id,
      threadId,
      direction: "out",
      messageIdHdr,
      inReplyTo: input.inReplyTo ?? null,
      references: input.references ?? null,
      fromName: fromName ?? null,
      fromAddr,
      toAddrs: input.to,
      ccAddrs: input.cc ?? null,
      bccAddrs: input.bcc ?? null,
      subject: input.subject,
      snippet: snippet(bodyIndex),
      bodyText: bodyIndex,
      toText: addrsToText([...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]),
      flags: Flag.SENT | Flag.SEEN,
      receivedAt: null,
      sentAt,
      rawR2Key: rawKey,
      sizeBytes: rawBytes.byteLength,
      rfc822Size: servedRaw(rawBytes).byteLength,
      pgpEncrypted: pgpMail?.encrypted ?? false,
      pgpSigned: pgpMail?.signed ?? false,
    }),
  ]);

  let returnedMessageId: string | undefined;
  try {
    // The Sent copy needs its own attachment rows, or the message renders with no
    // attachments and its inline `cid:` images stay broken.
    await persistSentAttachments(env, db, messageId, attachmentBytes, attKeys);

    if (!pgpMail) {
      const res = await env.EMAIL.send({
        from: fromField,
        to: input.to.map((a) => a.address),
        cc: input.cc?.length ? input.cc.map((a) => a.address) : undefined,
        bcc: input.bcc?.length ? input.bcc.map((a) => a.address) : undefined,
        replyTo: replyToAddr,
        subject: input.subject,
        text,
        html,
        headers: Object.keys(sendHeaders).length ? sendHeaders : undefined,
        attachments: attachmentBytes.length
          ? attachmentBytes.map((a) =>
              a.inline && a.contentId
                ? {
                    disposition: "inline" as const,
                    contentId: a.contentId,
                    filename: a.filename,
                    type: a.contentType,
                    content: a.data,
                  }
                : {
                    disposition: "attachment" as const,
                    filename: a.filename,
                    type: a.contentType,
                    content: a.data,
                  },
            )
          : undefined,
      });
      returnedMessageId = res?.messageId;
    } else {
      // One raw send per recipient. Once any has gone out the record stays —
      // rolling it back would make the retry deliver duplicates to the others.
      const sends = pgpMail.deliveries.flatMap((d) => d.to.map((to) => ({ to, raw: d.raw })));
      const results = await Promise.allSettled(
        sends.map((s) => env.EMAIL.send(new EmailMessage(fromAddr, s.to, s.raw))),
      );
      const failed = sends.filter((_, i) => results[i]!.status === "rejected").map((s) => s.to);
      if (failed.length && failed.length === sends.length) {
        throw (results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason;
      }
      if (failed.length) warnings.push(`Not delivered to ${failed.join(", ")}.`);
    }
  } catch (err) {
    // Delivery failed — undo the just-persisted record so the caller's retry
    // can't leave duplicate Sent entries, then surface the failure.
    await cleanupFailedSend(env, db, { messageId, rawKey, threadId, attKeys });
    const detail = err instanceof Error ? err.message : String(err);
    throw new AppError("upstream", `The message couldn't be sent: ${detail}`);
  }

  // Delivered. Nothing below may fail the send: the caller would retry it and
  // the recipients would get it twice.
  const afterDelivery = async (step: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      console.error(`sent message ${messageId}: ${step} failed`, err);
    }
  };

  // The platform may assign its own Message-ID on structured sends; adopt it so
  // inbound replies (In-Reply-To of what the recipient saw) thread correctly,
  // and re-archive the Sent copy so IMAP clients see that ID too.
  const adopted =
    returnedMessageId &&
    (returnedMessageId.startsWith("<") ? returnedMessageId : `<${returnedMessageId}>`);
  if (adopted && adopted !== messageIdHdr) {
    await afterDelivery("adopting the platform Message-ID", async () => {
      const archived = utf8Encoder.encode(archive(adopted));
      const httpMetadata = { contentType: "message/rfc822" };
      // Blob first, then the row with the exact new sizes: the row never names
      // bytes the blob doesn't hold yet, and IMAP never has a size to backfill.
      await env.BLOBS.put(rawKey, archived, { httpMetadata });
      await db
        .update(message)
        .set({
          messageIdHdr: adopted,
          sizeBytes: archived.byteLength,
          rfc822Size: servedRaw(archived).byteLength,
        })
        .where(eq(message.id, messageId))
        .catch(async (err: unknown) => {
          await env.BLOBS.put(rawKey, rawBytes, { httpMetadata });
          throw err;
        });
    });
  }

  await Promise.all([
    afterDelivery("thread bump", () =>
      bumpThread(
        db,
        threadId,
        sentAt,
        [{ name: fromName, address: fromAddr }, ...allRecipients],
        0,
        true,
      ),
    ),
    userId
      ? broadcastToMailbox(env, db, mb.id, {
          type: "message_sent",
          mailboxId: mb.id,
          messageId,
          threadId,
        })
      : Promise.resolve(),
    // Follow-up reminder: "remind me if no reply in N days". Personal to the
    // sender, so skipped for key-authed service sends (no user). The cron fires
    // it after the window; an inbound reply on this thread cancels it
    // (mail/receive.ts).
    userId && input.followUpDays
      ? afterDelivery("follow-up reminder", async () => {
          await db.insert(reminder).values({
            id: crypto.randomUUID(),
            userId,
            mailboxId: mb.id,
            threadId,
            messageId,
            kind: "follow_up",
            remindAt: new Date(sentAt.getTime() + input.followUpDays! * 24 * 60 * 60 * 1000),
            subject: input.subject,
          });
        })
      : Promise.resolve(),
  ]);

  return warnings.length
    ? { messageId, threadId, pgpWarning: warnings.join(" ") }
    : { messageId, threadId };
}

interface AttachmentBytes {
  filename: string;
  contentType: string;
  data: Uint8Array;
  inline?: boolean;
  contentId?: string;
}

// Copy the composed attachments into the message's own R2 namespace and record
// them. The composer's upload lives under `draft/<userId>/` and is deleted with
// the draft, so the bytes are copied rather than referenced.
async function persistSentAttachments(
  env: Env,
  db: DB,
  messageId: string,
  atts: AttachmentBytes[],
  keys: string[],
): Promise<void> {
  if (!atts.length) return;
  await Promise.all(
    atts.map((att, idx) =>
      env.BLOBS.put(keys[idx]!, att.data, { httpMetadata: { contentType: att.contentType } }),
    ),
  );
  const rows = atts.map((att, idx) => ({
    id: crypto.randomUUID(),
    messageId,
    filename: att.filename,
    contentType: att.contentType,
    sizeBytes: att.data.byteLength,
    r2Key: keys[idx]!,
    inline: att.inline ?? false,
    contentId: att.contentId ?? null,
  }));
  await Promise.all(
    chunk(rows, ATTACHMENT_ROWS_PER_INSERT).map((part) => db.insert(attachment).values(part)),
  );
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-z0-9._-]+/gi, "_").slice(0, 128);
}

interface PgpSendArgs {
  mailboxId: string;
  pgpMode: "off" | "sign" | "sign_encrypt";
  pgpAutoFetch: boolean;
  pgpPublicKey: string;
  pgpPrivateKeyWrapped: string;
  pgpPassphraseWrapped: string;
  fromAddr: string;
  fromName: string | undefined;
  replyToAddr: string | undefined;
  input: SendMessageInput;
  text: string | undefined;
  html: string | undefined;
  attachmentBytes: AttachmentBytes[];
  allRecipients: { name?: string; address: string }[];
  messageIdHdr: string;
  date: Date;
}

interface PgpMail {
  // Each raw goes only to its own envelope recipients.
  deliveries: { raw: string; to: string[] }[];
  encrypted: boolean;
  signed: boolean;
  warning?: string;
}

// Undo the persisted record of a send whose delivery then failed: drop the
// message row (its attachment rows cascade) and the blobs it wrote, and a thread
// left with no messages (one freshly created for this send) goes too. Best-effort
// — cleanup must not mask the delivery error the caller is about to surface.
async function cleanupFailedSend(
  env: Env,
  db: DB,
  ids: { messageId: string; rawKey: string; threadId: string; attKeys: string[] },
): Promise<void> {
  try {
    await db.delete(message).where(eq(message.id, ids.messageId));
    await Promise.all([ids.rawKey, ...ids.attKeys].map((k) => env.BLOBS.delete(k)));
    const rows = await db
      .select({ c: count() })
      .from(message)
      .where(eq(message.threadId, ids.threadId));
    if ((rows[0]?.c ?? 0) === 0) {
      await db.delete(thread).where(eq(thread.id, ids.threadId));
    }
  } catch (err) {
    console.error(`failed-send cleanup failed for message ${ids.messageId}`, err);
  }
}

// Build signed or sign+encrypted PGP/MIME for raw per-recipient delivery.
// Encryption needs a usable public key for every recipient; when one is missing,
// expired, revoked or unusable we fall back to signed-only (never block the
// send) and warn.
async function buildPgpMail(db: DB, args: PgpSendArgs): Promise<PgpMail> {
  const masterKey = await getOrCreatePgpMasterKey(db);
  const privArmored = await unwrapSecret(masterKey, args.pgpPrivateKeyWrapped);
  const passphrase = await unwrapSecret(masterKey, args.pgpPassphraseWrapped);

  // Envelope recipients, deduped case-insensitively (first spelling wins).
  const envelope = new Map<string, string>();
  for (const a of args.allRecipients) {
    const k = a.address.toLowerCase();
    if (!envelope.has(k)) envelope.set(k, a.address);
  }
  const uniqAddrs = [...envelope.keys()];
  const keyByEmail = new Map<string, string>();

  if (args.pgpMode === "sign_encrypt" && uniqAddrs.length) {
    const contacts = await db.query.contactKey.findMany({
      where: and(eq(contactKey.mailboxId, args.mailboxId), inArray(contactKey.email, uniqAddrs)),
      columns: { email: true, publicKey: true, expiresAt: true },
    });
    await Promise.all(
      contacts.map(async (c) => {
        if (await usable(c.publicKey, c.expiresAt)) keyByEmail.set(c.email, c.publicKey);
      }),
    );

    // For recipients with no key on file, try their WKD so encryption can proceed
    // without the user manually importing keys. Best-effort and parallel — a miss
    // just leaves them keyless (signed-only fallback below). Auto-saved as a contact
    // key (unverified) so the next send is instant. A stored key that went stale
    // is left for the owner to replace.
    if (args.pgpAutoFetch) {
      const stored = new Set(contacts.map((c) => c.email));
      await Promise.all(
        uniqAddrs
          .filter((a) => !stored.has(a))
          .map(async (addr) => {
            const info = await fetchWkdKey(addr).catch(() => null);
            if (!info) return;
            const expiresAt = info.expiresAt ? new Date(info.expiresAt) : null;
            if (await usable(info.publicArmored, expiresAt))
              keyByEmail.set(addr, info.publicArmored);
            await db
              .insert(contactKey)
              .values({
                id: crypto.randomUUID(),
                mailboxId: args.mailboxId,
                email: addr,
                publicKey: info.publicArmored,
                fingerprint: info.fingerprint,
                source: "wkd",
                expiresAt,
              })
              .onConflictDoNothing();
          }),
      );
    }
  }

  const headers: PgpHeaders = {
    from: { name: args.fromName, address: args.fromAddr },
    to: args.input.to,
    cc: args.input.cc,
    replyTo: args.replyToAddr,
    subject: args.input.subject,
    messageId: args.messageIdHdr,
    inReplyTo: args.input.inReplyTo,
    references: args.input.references,
    date: args.date,
  };
  const content: MailContent = {
    text: args.text,
    html: args.html,
    attachments: args.attachmentBytes,
  };

  let warning: string | undefined;
  if (args.pgpMode === "sign_encrypt") {
    if (uniqAddrs.length && uniqAddrs.every((a) => keyByEmail.has(a))) {
      try {
        return { deliveries: await encryptedDeliveries(), encrypted: true, signed: true };
      } catch (err) {
        console.error(`PGP encryption failed for mailbox ${args.mailboxId}`, err);
        warning = "Sent signed-only — PGP encryption failed.";
      }
    } else {
      warning = "Sent signed-only — no usable PGP key on file for one or more recipients.";
    }
  }
  const raw = await buildSignedMime(headers, content, privArmored, passphrase);
  return {
    deliveries: [{ raw, to: [...envelope.values()] }],
    encrypted: false,
    signed: true,
    ...(warning ? { warning } : {}),
  };

  // Every ciphertext names its recipients' key IDs, so To/Cc share one message
  // and each Bcc recipient gets their own: nobody can read the Bcc list off the
  // packets. Each is also encrypted to our own key, so the sender can read it.
  async function encryptedDeliveries(): Promise<PgpMail["deliveries"]> {
    const encryptTo = async (addrs: string[]) => ({
      raw: await buildEncryptedMime(headers, content, privArmored, passphrase, [
        ...new Set([...addrs.map((a) => keyByEmail.get(a)!), args.pgpPublicKey]),
      ]),
      to: addrs.map((a) => envelope.get(a)!),
    });
    const visible = [
      ...new Set([...args.input.to, ...(args.input.cc ?? [])].map((a) => a.address.toLowerCase())),
    ];
    const hidden = uniqAddrs.filter((a) => !visible.includes(a));
    return Promise.all([
      ...(visible.length ? [encryptTo(visible)] : []),
      ...hidden.map((a) => encryptTo([a])),
    ]);
  }
}

// A recipient key we'd still encrypt to: not past its recorded expiry, and
// accepted by openpgp (not revoked, has a valid encryption subkey).
function usable(armored: string, expiresAt: Date | null): Promise<boolean> {
  if (expiresAt && expiresAt.getTime() <= Date.now()) return Promise.resolve(false);
  return canEncryptTo(armored);
}

// The outbound From address. Defaults to the mailbox's own address; an explicit
// override is accepted only when it's a plus-alias of the same mailbox (same
// base local part + domain), so a WRITE holder can reply from "hi+tag@" but
// never from another mailbox.
function resolveFromAddr(
  override: string | undefined,
  localPart: string,
  domainName: string,
): string {
  const base = `${localPart}@${domainName}`;
  if (!override) return base;
  const [local, dom] = override.split("@");
  const baseLocal = (local?.split("+")[0] ?? "").toLowerCase();
  if (dom?.toLowerCase() !== domainName.toLowerCase() || baseLocal !== localPart.toLowerCase()) {
    throw new AppError(
      "bad_request",
      "The sender must be the mailbox's own address or a plus-alias of it.",
    );
  }
  return override;
}

// The "-- " delimiter is added here; a signature pasted with its own loses it.
function signatureBody(signature: string | null): string | undefined {
  return signature?.replace(/^\s*--[ \t]*(?:\r?\n|$)/, "") || undefined;
}

function appendSignatureText(
  body: string | undefined,
  signature: string | undefined,
): string | undefined {
  if (!signature) return body;
  const sig = `\n\n-- \n${signature}`;
  return body ? `${body}${sig}` : sig.trimStart();
}

function appendSignatureHtml(
  body: string | undefined,
  signature: string | undefined,
): string | undefined {
  if (!signature) return body;
  if (!body) return undefined;
  const block = `<div class="signature" style="white-space:pre-wrap;color:#6b7280;margin-top:1em;">-- \n${escapeHtml(signature)}</div>`;
  return `${body}${block}`;
}

function textToHtml(s: string): string {
  return escapeHtml(s).replace(/\r?\n/g, "<br>");
}
