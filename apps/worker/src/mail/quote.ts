// Builds the quoted-original block appended to a reply or forward. Resolved
// server-side from the original message's `.eml` (the decrypted one for
// gateway-PGP mail) so the quote keeps its real remote image URLs (the rendered
// `/body` rewrites those to same-origin proxy paths, which would be dead links
// for the recipient). The HTML/text are concatenated onto the composed body in
// `sendFromMailbox`, which also attaches the original's files listed here.

import type { DB } from "@cfmail/db";
import { attachment, message } from "@cfmail/db/schema";
import { Perm } from "@cfmail/shared/permissions";
import { eq } from "drizzle-orm";
import type { Env } from "../env.ts";
import { escapeHtml } from "../lib/encoding.ts";
import { requirePerm } from "../permissions.ts";
import { loadServedRaw } from "./blobs.ts";
import { htmlToText, parseMime } from "./mime.ts";

export interface QuoteRef {
  messageId: string;
  kind: "reply" | "forward";
  // Attachments of the original the user removed from the forward.
  omitAttachmentIds?: string[];
}

export interface QuoteAttachment {
  r2Key: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  inline: boolean;
  contentId: string | null;
}

export interface BuiltQuote {
  html: string;
  text: string;
  // Forward: every attachment of the original. Reply: only the inline parts the
  // quoted HTML references by `cid:`. Never one the user left out.
  attachments: QuoteAttachment[];
}

export async function buildQuote(
  env: Env,
  db: DB,
  userId: string,
  ref: QuoteRef,
): Promise<BuiltQuote | undefined> {
  const orig = await db.query.message.findFirst({
    where: eq(message.id, ref.messageId),
    columns: {
      mailboxId: true,
      rawR2Key: true,
      plainR2Key: true,
      fromName: true,
      fromAddr: true,
      subject: true,
      sentAt: true,
      receivedAt: true,
      createdAt: true,
      toAddrs: true,
      ccAddrs: true,
    },
  });
  if (!orig) return undefined;
  await requirePerm(db, userId, orig.mailboxId, Perm.READ);

  let origHtml: string | null = null;
  let origText: string | null = null;
  const served = await loadServedRaw(env, orig);
  if (served) {
    const parsed = await parseMime(served);
    origHtml = parsed.html ?? null;
    origText = parsed.text ?? null;
  }

  const when = new Date(orig.sentAt ?? orig.receivedAt ?? orig.createdAt).toUTCString();
  const from = orig.fromName ? `${orig.fromName} <${orig.fromAddr}>` : orig.fromAddr;
  const bodyHtml = origHtml ? await bodyContent(origHtml) : textToHtml(origText ?? "");
  const bodyText = origText ?? htmlToText(origHtml ?? "");
  const omit = new Set(ref.omitAttachmentIds);
  const atts = (
    await db
      .select({
        id: attachment.id,
        r2Key: attachment.r2Key,
        filename: attachment.filename,
        contentType: attachment.contentType,
        sizeBytes: attachment.sizeBytes,
        inline: attachment.inline,
        contentId: attachment.contentId,
      })
      .from(attachment)
      .where(eq(attachment.messageId, ref.messageId))
  ).filter((a) => !omit.has(a.id));

  if (ref.kind === "reply") {
    const intro = `On ${when}, ${from} wrote:`;
    const html =
      `<div class="cfmail-quote">` +
      `<p style="margin:1em 0 8px;color:#6b7280;">${escapeHtml(intro)}</p>` +
      `<blockquote style="margin:0;padding-left:12px;border-left:2px solid #d1d5db;color:#4b5563;">${bodyHtml}</blockquote>` +
      `</div>`;
    const text = `\n\n${intro}\n${quotePlain(bodyText)}`;
    const cids = new Set(
      [...bodyHtml.matchAll(/cid:([^"'\s)>]+)/gi)].map((m) => bareCid(decodeCid(m[1]!))),
    );
    return {
      html,
      text,
      attachments: atts.filter((a) => a.inline && a.contentId && cids.has(bareCid(a.contentId))),
    };
  }

  const to = (orig.toAddrs ?? []).map((a) => a.address).join(", ");
  const cc = (orig.ccAddrs ?? []).map((a) => a.address).join(", ");
  const headerLines = [
    "---------- Forwarded message ----------",
    `From: ${from}`,
    `Date: ${when}`,
    `Subject: ${orig.subject}`,
    to ? `To: ${to}` : null,
    cc ? `Cc: ${cc}` : null,
  ].filter((l): l is string => l !== null);
  const html =
    `<div class="cfmail-forward">` +
    `<p style="margin:1em 0 8px;color:#6b7280;">${headerLines.map(escapeHtml).join("<br>")}</p>` +
    bodyHtml +
    `</div>`;
  const text = `\n\n${headerLines.join("\n")}\n\n${bodyText}`;
  return { html, text, attachments: atts };
}

function decodeCid(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function bareCid(cid: string): string {
  return cid.replace(/^<|>$/g, "").toLowerCase();
}

function quotePlain(s: string): string {
  return s
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

function textToHtml(s: string): string {
  return escapeHtml(s).replace(/\r?\n/g, "<br>");
}

// The original's body markup alone. Its document shell, `<style>` sheets and
// scripts would otherwise apply to the whole outgoing message, the reply text
// around the quote included.
async function bodyContent(html: string): Promise<string> {
  const drop = { element: (el: Element) => void el.remove() };
  return new HTMLRewriter()
    .on("head, style, script, link, meta, title, base", drop)
    .on("html, body", { element: (el) => void el.removeAndKeepContent() })
    .onDocument({ comments: (c) => void c.remove() })
    .transform(new Response(html.replace(/<!doctype[^>]*>/i, "")))
    .text();
}
