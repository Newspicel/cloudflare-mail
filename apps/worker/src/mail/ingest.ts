import type { DB } from "@cfmail/db";
import type { PgpKeyEvent, PgpVerify } from "@cfmail/db/enums";
import { attachment, message, thread } from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { normalizeMessageId, splitMessageIds, trimReferences } from "@cfmail/shared/schemas";
import { and, eq } from "drizzle-orm";
import type { Env } from "../env.ts";
import { deleteBlobs, servedRaw } from "./blobs.ts";
import {
  addrsToText,
  bodyForIndex,
  extractUnsubscribe,
  flattenAddrs,
  isAutoReply,
  type ParsedEmail,
  parseMime,
  snippet,
} from "./mime.ts";
import { extractOtp } from "./otp.ts";
import { type AuthResult, parseAuthResults, type SpamEvaluation } from "./spam.ts";
import { bumpThreadQuery, resolveThreadId } from "./threads.ts";

export const MAX_EMAIL_BYTES = 25 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

export interface IngestOptions {
  mailboxId: string;
  raw: ArrayBuffer;
  // Pre-parsed message — callers that already parsed (e.g. import, to infer
  // direction/date) pass it to avoid a second parse. Otherwise we parse here.
  parsed?: ParsedEmail;
  direction: "in" | "out";
  deliveredTo: string | null;
  flags: number;
  receivedAt: Date | null;
  sentAt: Date | null;
  // Spam evaluation result, or null to skip spam fields and auto-filing (import).
  spam: SpamEvaluation | null;
  // Stored as spamAuth when `spam` is null: live delivery whose spam filter is on
  // but whose evaluation failed keeps the header's results, so spamAuth still
  // means what the receipt-time check saw.
  auth?: AuthResult;
  // A matched markSpam rule files the thread to Spam regardless of the spam
  // verdict or new/existing-thread heuristic (explicit user intent).
  forceSpam?: boolean;
  // Live delivery (the `email` handler) vs. historical import. A live message
  // resurfaces a trashed thread; import must not resurrect old trash.
  live?: boolean;
  // Gateway PGP (invariant 17). When `raw` is ciphertext we keep it at rawR2Key
  // as evidence and store the decrypted .eml (`pgp.plainRaw`) at plainR2Key, which
  // the body endpoint serves. `parsed` should already reflect the plaintext body.
  pgp?: {
    encrypted: boolean;
    signed: boolean;
    verify: PgpVerify | null;
    signedBy: string | null;
    keyEvent?: PgpKeyEvent | null;
    plainRaw?: Uint8Array;
  };
}

export interface IngestResult {
  messageId: string;
  threadId: string;
  isNewThread: boolean;
  joinedByHeader: boolean;
  autoReply: boolean;
}

// Shared core behind both the live `email` handler and the import endpoint:
// archive raw to R2, parse, resolve a thread, insert the message + attachments,
// and bump thread metadata. Notifications and envelope/mailbox resolution stay
// with the callers.
export async function ingestRaw(env: Env, db: DB, opts: IngestOptions): Promise<IngestResult> {
  const { mailboxId, raw, spam } = opts;
  // A Date (or IMAP internal date) from the future would pin the thread to the
  // top of every list; nothing can have happened after it reached us.
  const now = new Date();
  const receivedAt = opts.receivedAt && opts.receivedAt > now ? now : opts.receivedAt;
  const sentAt = opts.sentAt && opts.sentAt > now ? now : opts.sentAt;
  const size = raw.byteLength;
  const parsed = opts.parsed ?? (await parseMime(raw));
  const messageId = crypto.randomUUID();

  // Blobs go first and the rows in one batch after: a failure anywhere leaves
  // neither a row without its blob nor (after the cleanup) a blob without a row.
  const written: string[] = [];
  const put = (key: string, bytes: ArrayBuffer | Uint8Array, contentType: string) => {
    written.push(key);
    return env.BLOBS.put(key, bytes, { httpMetadata: { contentType } });
  };
  let threadId: string | null = null;
  let isNewThread = false;
  try {
    const rawKey = `raw/${mailboxId}/${crypto.randomUUID()}.eml`;
    // For decrypted inbound mail, archive the plaintext separately; the body
    // endpoint reads it while the original ciphertext stays at rawKey.
    const plainKey = opts.pgp?.plainRaw ? `plain/${mailboxId}/${crypto.randomUUID()}.eml` : null;
    const attRows = (parsed.attachments ?? []).map((att, idx) => {
      const bytes =
        typeof att.content === "string"
          ? utf8Encoder.encode(att.content)
          : new Uint8Array(att.content);
      return {
        bytes,
        row: {
          id: crypto.randomUUID(),
          messageId,
          filename: att.filename ?? `file-${idx}`,
          contentType: att.mimeType ?? "application/octet-stream",
          sizeBytes: bytes.byteLength,
          r2Key: `att/${messageId}/${idx}-${sanitizeFilename(att.filename ?? `file-${idx}`)}`,
          inline: att.disposition === "inline",
          contentId: att.contentId ?? null,
        },
      };
    });
    // Settle every put before any cleanup can run, so none lands after it.
    const puts = await Promise.allSettled([
      put(rawKey, raw, "message/rfc822"),
      ...(plainKey && opts.pgp?.plainRaw
        ? [put(plainKey, opts.pgp.plainRaw, "message/rfc822")]
        : []),
      ...attRows.map((a) => put(a.row.r2Key, a.bytes, a.row.contentType)),
    ]);
    const failed = puts.find((p) => p.status === "rejected");
    if (failed) throw failed.reason;

    const toAddrs = flattenAddrs(parsed.to);
    const ccAddrs = flattenAddrs(parsed.cc);
    const replyToAddrs = opts.direction === "in" ? flattenAddrs(parsed.replyTo) : [];
    const fromAddr = parsed.from?.address ?? "";
    const fromName = parsed.from?.name ?? undefined;

    const fromParticipant: { name?: string; address: string } = { address: fromAddr };
    if (fromName) fromParticipant.name = fromName;
    const participants = [fromParticipant, ...toAddrs, ...ccAddrs].filter((p) => p.address);

    // Both headers are msg-id lists; In-Reply-To gets one column, so keep the
    // first id. Splitting here is what lets threading match them at all, and what
    // keeps the chain a later reply copies out of this row valid.
    const references = parsed.references
      ? trimReferences(splitMessageIds(parsed.references))
      : null;
    const inReplyTo = parsed.inReplyTo ? (splitMessageIds(parsed.inReplyTo)[0] ?? null) : null;
    const autoReply = opts.direction === "in" && isAutoReply(parsed);
    const resolved = await resolveThreadId(db, {
      mailboxId,
      subject: parsed.subject ?? "",
      autoReply,
      inReplyTo,
      references,
      participants,
      fromAddr,
      // Our own outbound mail is trusted; imported "out" copies likewise carry
      // headers we don't need to corroborate against a spoofing sender.
      trustHeaders: opts.direction === "out",
    });
    const tid = resolved.threadId;
    threadId = tid;

    const existingThread = await db.query.thread.findFirst({
      where: eq(thread.id, tid),
      columns: { msgCount: true, participants: true, trashed: true },
    });
    isNewThread = (existingThread?.msgCount ?? 0) === 0;

    // A brand-new thread is auto-filed under Spam — never yank an existing
    // legitimate conversation into the spam folder over a single message. The one
    // exception is a header- or subject-based join of unauthenticated mail: those
    // splices are attacker-influenced. Import passes spam=null, so nothing is ever filed.
    const fileSpam =
      !!opts.forceSpam ||
      (!!spam?.folderSpam &&
        (isNewThread ||
          ((resolved.joinedByHeader || resolved.joinedBySubject) && !isAuthenticated(spam.auth))));

    const bodyIndex = bodyForIndex(parsed.text, parsed.html);
    const unsub = extractUnsubscribe(parsed);
    const otp =
      opts.direction === "in"
        ? extractOtp(parsed, spam?.auth ?? parseAuthResults(parsed), bodyIndex)
        : null;

    // Unread badge only moves for inbound mail that arrives unseen.
    const unreadDelta = opts.direction === "in" && !(opts.flags & Flag.SEEN) ? 1 : 0;
    const at = receivedAt ?? sentAt ?? now;

    await db.batch([
      db.insert(message).values({
        id: messageId,
        mailboxId,
        threadId: tid,
        direction: opts.direction,
        messageIdHdr: normalizeMessageId(parsed.messageId),
        inReplyTo,
        references,
        fromName: fromName ?? null,
        fromAddr,
        deliveredTo: opts.deliveredTo,
        toAddrs,
        ccAddrs: ccAddrs.length ? ccAddrs : null,
        replyToAddrs: replyToAddrs.length ? replyToAddrs : null,
        bccAddrs: null,
        subject: parsed.subject ?? "",
        autoReply,
        snippet: snippet(bodyIndex),
        bodyText: bodyIndex,
        toText: addrsToText([...toAddrs, ...ccAddrs]),
        flags: opts.flags,
        trashedAt: opts.flags & Flag.TRASH ? new Date() : null,
        receivedAt,
        sentAt,
        rawR2Key: rawKey,
        sizeBytes: size,
        rfc822Size: servedRaw(new Uint8Array(raw), opts.pgp?.plainRaw).byteLength,
        spamVerdict: spam?.verdict ?? null,
        spamScore: spam?.score ?? null,
        spamReasons: spam?.reasons.length ? spam.reasons : null,
        spamAuth: spam?.auth ?? opts.auth ?? null,
        listUnsubscribe: unsub.listUnsubscribe,
        listUnsubscribePost: unsub.listUnsubscribePost,
        otpCode: otp?.code ?? null,
        otpDomain: otp?.domain ?? null,
        otpOrigin: otp?.origin ?? null,
        pgpEncrypted: opts.pgp?.encrypted ?? false,
        pgpSigned: opts.pgp?.signed ?? false,
        pgpVerify: opts.pgp?.verify ?? null,
        pgpSignedBy: opts.pgp?.signedBy ?? null,
        pgpKeyEvent: opts.pgp?.keyEvent ?? null,
        plainR2Key: plainKey,
      }),
      ...attRows.map((a) => db.insert(attachment).values(a.row)),
      ...(fileSpam ? [db.update(thread).set({ spam: true }).where(eq(thread.id, tid))] : []),
      bumpThreadQuery(db, tid, existingThread, at, participants, unreadDelta, !!opts.live),
    ]);

    return {
      messageId,
      threadId: tid,
      isNewThread,
      joinedByHeader: resolved.joinedByHeader,
      autoReply,
    };
  } catch (err) {
    await Promise.allSettled([
      deleteBlobs(env, written),
      threadId && isNewThread
        ? db.delete(thread).where(and(eq(thread.id, threadId), eq(thread.msgCount, 0)))
        : null,
    ]);
    throw err;
  }
}

// Only an aligned DMARC pass vouches for the From (invariant 11): SPF and DKIM
// can both pass for an attacker's own domain while the forged From fails.
export function isAuthenticated(auth: AuthResult): boolean {
  return auth.dmarc === "pass";
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-z0-9._-]+/gi, "_").slice(0, 128);
}
