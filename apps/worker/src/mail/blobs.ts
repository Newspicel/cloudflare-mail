import type { DB } from "@cfmail/db";
import { attachment, message, thread } from "@cfmail/db/schema";
import { and, eq, inArray, lte } from "drizzle-orm";
import type { Env } from "../env.ts";
import { ensureCrlf } from "../imap/mime-tree.ts";

const R2_DELETE_BATCH = 1000;
// D1 rejects a query with more than 100 bound parameters, so any `inArray` over
// a caller-supplied id list must be fed in chunks below that cap.
const SQL_VARS_LIMIT = 100;

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// `createdBefore` limits it to messages created at or before that instant.
export async function collectThreadBlobKeys(
  db: DB,
  threadIds: string[],
  createdBefore?: Date,
): Promise<string[]> {
  if (!threadIds.length) return [];
  const older = createdBefore ? lte(message.createdAt, createdBefore) : undefined;
  const perChunk = await Promise.all(
    chunk(threadIds, SQL_VARS_LIMIT - 1).map(async (ids) => {
      const [msgs, atts] = await Promise.all([
        db
          .select({ rawR2Key: message.rawR2Key, plainR2Key: message.plainR2Key })
          .from(message)
          .where(and(inArray(message.threadId, ids), older)),
        db
          .select({ r2Key: attachment.r2Key })
          .from(attachment)
          .innerJoin(message, eq(message.id, attachment.messageId))
          .where(and(inArray(message.threadId, ids), older)),
      ]);

      const keys: string[] = [];
      for (const m of msgs) {
        if (m.rawR2Key) keys.push(m.rawR2Key);
        if (m.plainR2Key) keys.push(m.plainR2Key);
      }
      for (const a of atts) keys.push(a.r2Key);
      return keys;
    }),
  );
  return perChunk.flat();
}

// Delete threads by id (cascading to their messages/attachments), chunked under
// D1's bound-parameter cap. Blobs (R2) have no FK cascade — collect + delete
// those first via collectThreadBlobKeys/deleteBlobs.
export async function deleteThreadsByIds(db: DB, ids: string[]): Promise<void> {
  await Promise.all(
    chunk(ids, SQL_VARS_LIMIT).map((part) => db.delete(thread).where(inArray(thread.id, part))),
  );
}

// R2 keys owned by messages (their raw/plaintext `.eml` + attachment bytes) —
// collected before a per-message delete, which the FK cascade can't reach.
export async function collectMessageBlobKeys(db: DB, messageIds: string[]): Promise<string[]> {
  const perChunk = await Promise.all(
    chunk(messageIds, SQL_VARS_LIMIT).map(async (ids) => {
      const [msgs, atts] = await Promise.all([
        db
          .select({ rawR2Key: message.rawR2Key, plainR2Key: message.plainR2Key })
          .from(message)
          .where(inArray(message.id, ids)),
        db
          .select({ r2Key: attachment.r2Key })
          .from(attachment)
          .where(inArray(attachment.messageId, ids)),
      ]);
      return [
        ...msgs.flatMap((m) => [m.rawR2Key, m.plainR2Key]).filter((k): k is string => Boolean(k)),
        ...atts.map((a) => a.r2Key),
      ];
    }),
  );
  return perChunk.flat();
}

export async function collectMailboxBlobKeys(db: DB, mailboxId: string): Promise<string[]> {
  const msgs = await db
    .select({ rawR2Key: message.rawR2Key, plainR2Key: message.plainR2Key })
    .from(message)
    .where(eq(message.mailboxId, mailboxId));

  const atts = await db
    .select({ r2Key: attachment.r2Key })
    .from(attachment)
    .innerJoin(message, eq(message.id, attachment.messageId))
    .where(eq(message.mailboxId, mailboxId));

  return [
    ...msgs.map((m) => m.rawR2Key).filter((k): k is string => Boolean(k)),
    ...msgs.map((m) => m.plainR2Key).filter((k): k is string => Boolean(k)),
    ...atts.map((a) => a.r2Key),
  ];
}

export async function deleteBlobs(env: Env, keys: string[]): Promise<void> {
  if (!keys.length) return;
  const batches: string[][] = [];
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) {
    batches.push(keys.slice(i, i + R2_DELETE_BATCH));
  }
  await Promise.all(batches.map((batch) => env.BLOBS.delete(batch)));
}

const OUTER_DROP = /^(content-type|content-transfer-encoding|mime-version)\s*:/i;
const HEADER_PEEK = 64 * 1024;

// Index just past the blank line that ends the header block, or -1.
function headerEnd(b: Uint8Array): number {
  for (let i = 0; i < b.length; i++) {
    if (b[i] !== 10) continue;
    if (b[i + 1] === 10) return i + 2;
    if (b[i + 1] === 13 && b[i + 2] === 10) return i + 3;
  }
  return -1;
}

// The .eml a message is served as (IMAP, /body, quotes): its raw, or for gateway-
// PGP mail the decrypted payload under the outer headers — the plain/ blob holds
// only the PGP/MIME entity or the inline plaintext. Deterministic and
// CRLF-normalized, so its length is the message's RFC822.SIZE.
export function servedRaw(raw: Uint8Array, plain?: Uint8Array | null): Uint8Array {
  if (!plain) return ensureCrlf(raw);
  const end = headerEnd(raw);
  let head = "";
  for (const b of raw.subarray(0, end < 0 ? raw.length : end)) head += String.fromCharCode(b);
  const fields: string[] = [];
  for (const line of head.split(/(?<=\n)/)) {
    if (!line.trim()) continue;
    if ((line.startsWith(" ") || line.startsWith("\t")) && fields.length) {
      fields[fields.length - 1] += line;
    } else {
      fields.push(line.endsWith("\n") ? line : `${line}\r\n`);
    }
  }
  const mime = fields.some((f) => /^content-type\s*:\s*multipart\/encrypted/i.test(f));
  const prefix = [
    ...fields.filter((f) => !OUTER_DROP.test(f)),
    "MIME-Version: 1.0\r\n",
    ...(mime ? [] : ["Content-Type: text/plain; charset=utf-8\r\n\r\n"]),
  ].join("");
  const out = new Uint8Array(prefix.length + plain.length);
  for (let i = 0; i < prefix.length; i++) out[i] = prefix.charCodeAt(i);
  out.set(plain, prefix.length);
  return ensureCrlf(out);
}

// servedRaw from R2; null when the blob is gone. Only the raw's header block is
// read when there is a plaintext to put under it.
export async function loadServedRaw(
  env: Env,
  msg: { rawR2Key: string | null; plainR2Key: string | null },
): Promise<Uint8Array | null> {
  if (!msg.plainR2Key) {
    const obj = msg.rawR2Key ? await env.BLOBS.get(msg.rawR2Key) : null;
    return obj ? servedRaw(new Uint8Array(await obj.arrayBuffer())) : null;
  }
  const [plain, head] = await Promise.all([
    env.BLOBS.get(msg.plainR2Key),
    msg.rawR2Key ? rawHead(env, msg.rawR2Key) : null,
  ]);
  if (!plain) return null;
  const bytes = new Uint8Array(await plain.arrayBuffer());
  return head ? servedRaw(head, bytes) : ensureCrlf(bytes);
}

async function rawHead(env: Env, key: string): Promise<Uint8Array | null> {
  const peek = await env.BLOBS.get(key, { range: { offset: 0, length: HEADER_PEEK } });
  if (!peek) return null;
  const bytes = new Uint8Array(await peek.arrayBuffer());
  if (headerEnd(bytes) >= 0 || peek.size <= HEADER_PEEK) return bytes;
  const full = await env.BLOBS.get(key);
  return full ? new Uint8Array(await full.arrayBuffer()) : null;
}
