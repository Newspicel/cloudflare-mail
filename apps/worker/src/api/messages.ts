import {
  attachment,
  blocklist,
  blockRequest,
  contactKey,
  mailbox,
  message,
} from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { CHANGE_STATE, Perm } from "@cfmail/shared/permissions";
import type { MessageBodyDto, SmartReplyDto, TrustSenderDto } from "@cfmail/shared/responses";
import { createBlockRequest, sendMessage } from "@cfmail/shared/schemas";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { getOrCreateAuthSecret, getOrCreatePgpMasterKey } from "../config.ts";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { generateSmartReply } from "../mail/ai.ts";
import { assertOwnedAttachmentKeys } from "../mail/attachment-keys.ts";
import { loadServedRaw } from "../mail/blobs.ts";
import { extractCalendar } from "../mail/calendar.ts";
import {
  bareCid,
  MAX_IMAGE_BYTES,
  proxyRemoteContent,
  rewriteInlineCids,
  safeRedirectFetch,
  verifyProxyUrl,
} from "../mail/img-proxy.ts";
import { parseMime } from "../mail/mime.ts";
import {
  decryptVerify,
  extractPublicKeyBlock,
  type PublicKeyInfo,
  readPublicKeyInfo,
  unwrapSecret,
} from "../mail/pgp.ts";
import { buildQuote } from "../mail/quote.ts";
import { sanitizeEmailHtml } from "../mail/sanitize.ts";
import { sendFromMailbox } from "../mail/send.ts";
import { deleteMessages, updateMessageFlags } from "../mail/thread-ops.ts";
import { getTrackerRules, stripTrackers } from "../mail/trackers.ts";
import { performUnsubscribe } from "../mail/unsubscribe.ts";
import { fetchWkdKey } from "../mail/wkd.ts";
import { requireUser } from "../middleware.ts";
import { requireEntity, requireEntityAccess, requirePerm } from "../permissions.ts";
import { enforceRateLimit } from "../rate-limit.ts";
import { opsCtx, validate } from "./util.ts";

// ASCII-safe, filesystem-safe stem for a downloaded `.eml` (Content-Disposition
// filename); collapses anything non-alphanumeric to a single dash.
function slugifyForFile(subject: string | null): string {
  return (subject ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

// Wall-clock budget for /proxy-image to reach a final response's headers,
// redirects included. Legit image CDNs answer well inside this; only hanging or
// self-redirecting trackers run into it.
const PROXY_FETCH_TIMEOUT_MS = 5_000;

const patchSchema = z.object({
  seen: z.boolean().optional(),
  starred: z.boolean().optional(),
  trash: z.boolean().optional(),
});

export function messagesRoutes() {
  const r = new Hono<AppBindings>()
    .use("*", requireUser)

    .post("/send", validate("json", sendMessage), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const body = c.req.valid("json");
      await enforceRateLimit(db, "send", user.id, 60, 60 * 60 * 1000);
      await requirePerm(db, user.id, body.mailboxId, Perm.WRITE);
      assertOwnedAttachmentKeys(user.id, body.attachments);
      // Reply/forward quoting is resolved server-side from the original raw `.eml`
      // so the quoted body keeps its real (un-proxied) image URLs for the recipient.
      const quote = body.quote ? await buildQuote(c.env, db, user.id, body.quote) : undefined;
      const result = await sendFromMailbox(c.env, db, user.id, body, quote);
      return c.json(result, 201);
    })

    .patch("/:id", validate("json", patchSchema), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const patch = c.req.valid("json");

      // The layer checks the finer bit: changing any flag needs WRITE.
      const { access } = await requireEntity(db, user.id, message, id, Perm.READ);
      const change = { add: 0, remove: 0 };
      for (const [on, bit] of [
        [patch.seen, Flag.SEEN],
        [patch.starred, Flag.STARRED],
        [patch.trash, Flag.TRASH],
      ] as const) {
        if (on === true) change.add |= bit;
        else if (on === false) change.remove |= bit;
      }
      const [row] = await updateMessageFlags(opsCtx(c), access, [id], change);
      return c.json({ flags: row!.flags });
    })

    // Permanently drop a single message out of its thread (irreversible). Deleting
    // the row cascades to its attachments via FKs; R2 blobs don't cascade, so
    // collect and delete them first. When it's the thread's last message the whole
    // (now-empty) thread goes too; otherwise the thread's cached aggregates are
    // reconciled with the survivors.
    .delete("/:id", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");

      // Deleting hides mail thread-wide and can't be undone — gate on READ and WRITE.
      const { access } = await requireEntity(db, user.id, message, id, CHANGE_STATE);
      const { deletedThreadIds } = await deleteMessages(opsCtx(c), access, [id]);
      return c.json({ deleted: true, threadDeleted: deletedThreadIds.length > 0 });
    })

    // Act on the message's List-Unsubscribe headers (newsletter opt-out). May POST
    // a one-click request, send a mailto, or hand back an https link to open.
    .post("/:id/unsubscribe", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      // Unsubscribing acts outward on the sender's behalf (sends mail / hits their
      // endpoint), so it needs WRITE — the same bar as sending from the mailbox.
      const msg = await requireEntityAccess(db, user.id, message, id, Perm.WRITE);
      if (msg.direction !== "in")
        throw new HTTPException(400, { message: "This only works on mail you received." });
      return c.json(await performUnsubscribe(c.env, db, user.id, msg));
    })

    // Submit a request to block this message's sender. The deployment-wide
    // blocklist is admin-managed (invariant: hard blocks reject inbound at intake),
    // so a reader can only *request* a block; an admin approves it. READ is enough
    // — requesting is harmless until reviewed.
    .post("/:id/block-request", validate("json", createBlockRequest), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      const msg = await requireEntityAccess(db, user.id, message, id, Perm.READ);
      if (msg.direction !== "in")
        throw new HTTPException(400, { message: "This only works on mail you received." });

      const value = msg.fromAddr.trim().toLowerCase();
      if (!value.includes("@"))
        throw new HTTPException(400, { message: "This message has no sender address." });

      // No-op if the sender is already blocked, or this reader already has a
      // pending request for them — keep the queue free of duplicates.
      const already = await db.query.blocklist.findFirst({
        where: and(eq(blocklist.type, "email"), eq(blocklist.value, value)),
        columns: { id: true },
      });
      if (already) return c.json({ status: "already-blocked" });
      const pending = await db.query.blockRequest.findFirst({
        where: and(
          eq(blockRequest.requestedByUserId, user.id),
          eq(blockRequest.value, value),
          eq(blockRequest.status, "pending"),
        ),
        columns: { id: true },
      });
      if (pending) return c.json({ status: "pending" });

      await db.insert(blockRequest).values({
        id: crypto.randomUUID(),
        type: "email",
        value,
        fromName: msg.fromName ?? null,
        subject: msg.subject || null,
        note: body.note?.trim() || null,
        messageId: msg.id,
        mailboxId: msg.mailboxId,
        requestedByUserId: user.id,
      });
      return c.json({ status: "submitted" }, 201);
    })

    // AI-drafted reply suggestions for an inbound message (best-effort, on-demand).
    // READ is enough — it only returns text the user may choose to send.
    .post("/:id/smart-reply", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const msg = await requireEntityAccess(db, user.id, message, id, Perm.READ);
      if (msg.direction !== "in")
        throw new HTTPException(400, { message: "This only works on mail you received." });

      const mb = await db.query.mailbox.findFirst({
        where: (m) => eq(m.id, msg.mailboxId),
        columns: { aiFeatures: true, aiTokenCap: true },
      });
      if (!mb?.aiFeatures)
        throw new HTTPException(403, { message: "AI features are turned off for this mailbox." });

      const suggestions = await generateSmartReply(
        c.env,
        db,
        msg.mailboxId,
        mb.aiTokenCap ?? null,
        {
          from: msg.fromName ? `${msg.fromName} <${msg.fromAddr}>` : msg.fromAddr,
          subject: msg.subject,
          body: msg.bodyText ?? "",
        },
      );
      return c.json({ suggestions } satisfies SmartReplyDto);
    })

    // Full body, parsed on demand from the raw `.eml`. Listing endpoints only
    // carry the snippet; this is fetched lazily when a message is opened.
    .get("/:id/body", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const msg = await requireEntityAccess(db, user.id, message, id, Perm.READ);
      // Decrypted plaintext for gateway-PGP mail; the ciphertext stays at
      // rawR2Key (served by /:id/raw).
      const served = await loadServedRaw(c.env, msg);
      if (!served)
        throw new HTTPException(404, { message: "This message is no longer available." });
      const parsed = await parseMime(served);

      const atts = await db
        .select({
          id: attachment.id,
          filename: attachment.filename,
          contentType: attachment.contentType,
          sizeBytes: attachment.sizeBytes,
          inline: attachment.inline,
          contentId: attachment.contentId,
        })
        .from(attachment)
        .where(eq(attachment.messageId, id));

      // Remote images are routed through `/proxy-image` so opening a message
      // never leaks the reader's IP to the sender (tracking pixels); inline `cid:`
      // images are rewritten to the same-origin attachment route so they render.
      let html: string | null = null;
      let trackersBlocked = 0;
      if (parsed.html) {
        // Known beacons and invisible pixels are dropped before proxying so the
        // request is never made at all — the proxy only hides who made it.
        ({ html, blocked: trackersBlocked } = await stripTrackers(
          parsed.html,
          await getTrackerRules(db),
        ));
        html = await proxyRemoteContent(html, await getOrCreateAuthSecret(db));
        const cidMap = new Map(
          atts.filter((a) => a.contentId).map((a) => [bareCid(a.contentId!), a.id]),
        );
        html = await rewriteInlineCids(html, id, cidMap);
        // Server-side defense-in-depth: strip script-capable elements/attributes
        // before serving. Best-effort — the client sanitizer stays primary.
        html = await sanitizeEmailHtml(html);
      }
      // The raw `.eml` never changes once stored, so the parsed body is immutable.
      c.header("Cache-Control", "private, max-age=31536000, immutable");
      return c.json({
        html,
        text: parsed.text ?? null,
        attachments: atts,
        calendar: extractCalendar(parsed),
        trackersBlocked,
      } satisfies MessageBodyDto);
    })

    // Trust an inbound sender's PGP key: extract it from the stored message (an
    // attached/inline public key) or fetch it via WKD, save it as a contact key,
    // and re-verify this message's signature against it. Turns a "signed — can't
    // verify" or "new key" message into a resolved, verified one. Perm.MANAGE — it
    // changes the mailbox's trust state.
    .post("/:id/pgp/trust-sender", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const msg = await requireEntityAccess(db, user.id, message, id, Perm.MANAGE);
      const sender = msg.fromAddr.toLowerCase();
      if (msg.direction !== "in") {
        throw new HTTPException(400, { message: "This only works on mail you received." });
      }

      // Read the stored raw once: used both to extract an embedded key and to
      // re-verify the signature below.
      let rawText: string | null = null;
      let bodyText: string | undefined;
      if (msg.rawR2Key) {
        const obj = await c.env.BLOBS.get(msg.rawR2Key);
        if (obj) {
          const buf = await obj.arrayBuffer();
          rawText = new TextDecoder("latin1").decode(buf);
          bodyText = (await parseMime(buf)).text;
        }
      }

      // Prefer the key carried in the message; fall back to the sender's WKD.
      let info: PublicKeyInfo | null = null;
      let source: "tofu" | "wkd" = "tofu";
      if (rawText) {
        const block = extractPublicKeyBlock(rawText);
        if (block) {
          try {
            const parsed = await readPublicKeyInfo(block);
            if (parsed.emails.includes(sender)) info = parsed;
          } catch {
            // not a usable key — fall through to WKD
          }
        }
      }
      if (!info) {
        info = await fetchWkdKey(sender);
        source = "wkd";
      }
      if (!info)
        throw new HTTPException(404, { message: "No public key was found for this sender." });

      // Save (or replace, for a rotated key). Auto-discovered → unverified; the
      // owner can confirm the fingerprint in settings.
      const expiresAt = info.expiresAt ? new Date(info.expiresAt) : null;
      await db
        .insert(contactKey)
        .values({
          id: crypto.randomUUID(),
          mailboxId: msg.mailboxId,
          email: sender,
          publicKey: info.publicArmored,
          fingerprint: info.fingerprint,
          source,
          verified: false,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: [contactKey.mailboxId, contactKey.email],
          set: {
            publicKey: info.publicArmored,
            fingerprint: info.fingerprint,
            source,
            verified: false,
            expiresAt,
          },
        });

      // Re-verify this message's signature against the freshly trusted key.
      let verify = msg.pgpVerify;
      let signedBy = msg.pgpSignedBy;
      if (rawText) {
        const mb = await db.query.mailbox.findFirst({
          where: eq(mailbox.id, msg.mailboxId),
          columns: { pgpPrivateKeyWrapped: true, pgpPassphraseWrapped: true },
        });
        if (mb?.pgpPrivateKeyWrapped && mb.pgpPassphraseWrapped) {
          const masterKey = await getOrCreatePgpMasterKey(db);
          const res = await decryptVerify({
            rawText,
            text: bodyText,
            privArmored: await unwrapSecret(masterKey, mb.pgpPrivateKeyWrapped),
            passphrase: await unwrapSecret(masterKey, mb.pgpPassphraseWrapped),
            senderPublicKey: info.publicArmored,
          }).catch(() => null);
          if (res) {
            verify = res.verify;
            signedBy = res.signedBy;
          }
        }
      }
      await db
        .update(message)
        .set({ pgpVerify: verify, pgpSignedBy: signedBy, pgpKeyEvent: null })
        .where(eq(message.id, id));

      return c.json({ fingerprint: info.fingerprint, source, verify } satisfies TrustSenderDto);
    })

    // Fetches a remote image referenced by a message body. Only URLs we signed
    // when rewriting the body are honored (HMAC), so this is not an open proxy.
    .get("/proxy-image", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      await enforceRateLimit(db, "proxy-image", user.id, 300, 60_000);
      const encoded = c.req.query("u");
      const sig = c.req.query("s");
      if (!encoded || !sig)
        throw new HTTPException(400, { message: "This image link is incomplete." });
      const secret = await getOrCreateAuthSecret(db);
      const url = await verifyProxyUrl(secret, encoded, sig);
      if (!url) throw new HTTPException(403, { message: "This image link isn't valid." });

      // Manual redirect following: every hop is re-checked against the SSRF
      // guard, so an attacker host can't 302 us at an internal address.
      // Time-to-headers is bounded across the whole chain: "open duration"
      // trackers 307 to themselves about once a second for as long as we keep
      // following, and the reader's frame is waiting on every image. The timer
      // is cleared once headers land so a large legitimate image can stream
      // past the deadline (the byte cap below bounds that instead).
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), PROXY_FETCH_TIMEOUT_MS);
      let result: Awaited<ReturnType<typeof safeRedirectFetch>>;
      try {
        result = await safeRedirectFetch(new URL(url), {
          headers: { accept: "image/*" },
          signal: abort.signal,
        });
      } catch {
        if (abort.signal.aborted)
          throw new HTTPException(504, { message: "The image server took too long to answer." });
        throw new HTTPException(502, { message: "The image couldn't be loaded." });
      } finally {
        clearTimeout(timer);
      }
      if ("blocked" in result) {
        throw new HTTPException(403, { message: "That image address isn't allowed." });
      }
      const upstream = result;
      if (!upstream.ok || !upstream.body)
        throw new HTTPException(502, { message: "The image couldn't be loaded." });
      const contentType = upstream.headers.get("content-type") ?? "";
      if (!contentType.startsWith("image/"))
        throw new HTTPException(415, { message: "That link doesn't point to an image." });
      // A present-and-oversized declared length 413s early; an absent or garbage
      // header falls through to the streaming cap below.
      const declared = upstream.headers.get("content-length");
      if (declared !== null && Number(declared) > MAX_IMAGE_BYTES) {
        throw new HTTPException(413, {
          message: `The image is larger than ${MAX_IMAGE_BYTES / (1024 * 1024)} MB.`,
        });
      }

      // Cap the stream too — a chunked response can omit content-length.
      let seen = 0;
      const limited = upstream.body.pipeThrough(
        new TransformStream<Uint8Array>({
          transform(chunk, ctrl) {
            seen += chunk.byteLength;
            if (seen > MAX_IMAGE_BYTES) ctrl.error(new Error("image too large"));
            else ctrl.enqueue(chunk);
          },
        }),
      );
      return new Response(limited, {
        headers: {
          "content-type": contentType,
          "cache-control": "private, max-age=86400",
          // The bytes are opaque image data; forbid them being treated as anything else.
          "content-security-policy": "default-src 'none'; sandbox",
          "x-content-type-options": "nosniff",
        },
      });
    })

    .get("/:id/raw", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const msg = await requireEntityAccess(db, user.id, message, id, Perm.READ);
      if (!msg.rawR2Key) throw new HTTPException(404, { message: "Not found." });
      const obj = await c.env.BLOBS.get(msg.rawR2Key);
      if (!obj) throw new HTTPException(404, { message: "This message is no longer available." });
      const headers: Record<string, string> = { "content-type": "message/rfc822" };
      // `?download` forces a save (Export) with a subject-derived filename;
      // otherwise the bytes are served inline for in-app viewing.
      if (c.req.query("download") !== undefined) {
        const name = `${slugifyForFile(msg.subject) || "email"}.eml`;
        headers["content-disposition"] = `attachment; filename="${name}"`;
      }
      return new Response(obj.body, { headers });
    })

    // Serve a stored attachment's bytes. Inline (cid) images load this directly in
    // the body iframe; `?download` forces a save dialog with the real filename.
    .get("/:id/attachments/:attId/raw", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const attId = c.req.param("attId");
      // Gate on the parent message's mailbox RBAC, then confirm the attachment
      // belongs to it — an attacker can't graft another message's attachment id on.
      await requireEntityAccess(db, user.id, message, id, Perm.READ);
      const att = await db.query.attachment.findFirst({
        where: and(eq(attachment.id, attId), eq(attachment.messageId, id)),
      });
      if (!att) throw new HTTPException(404, { message: "Not found." });
      const obj = await c.env.BLOBS.get(att.r2Key);
      if (!obj)
        throw new HTTPException(404, { message: "That attachment is no longer available." });

      const headers: Record<string, string> = {
        "content-type": att.contentType,
        // The bytes are opaque user data — forbid sniffing them into active content
        // and deny any sub-resource loads if a viewer ever renders them as a doc.
        "content-security-policy": "default-src 'none'; sandbox",
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=31536000, immutable",
      };
      if (c.req.query("download") !== undefined) {
        headers["content-disposition"] = contentDisposition(att.filename);
      }
      return new Response(obj.body, { headers });
    });

  return r;
}

// RFC 6266 Content-Disposition for a download: an ASCII-folded fallback plus a
// UTF-8 `filename*` so non-ASCII names survive. CR/LF/quotes are stripped to
// keep a crafted filename from injecting headers.
function contentDisposition(filename: string): string {
  const clean = filename.replace(/[\r\n"\\]/g, "").trim() || "attachment";
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
  const encoded = encodeURIComponent(clean);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
