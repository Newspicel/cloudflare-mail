import { normalizeMessageId } from "@cfmail/shared";
import { has, Perm } from "@cfmail/shared/permissions";
import type { MailboxSummary } from "@/lib/queries.ts";
import type { ComposeState } from "./compose-store.ts";
import {
  type BodyFormat,
  collectRecipients,
  hasRecipients,
  mentionsAttachment,
  parseAddressList,
  plusBase,
  prefixSubject,
  type RecipientsValue,
  recipientsValid,
  replyRecipients,
  type UploadedAttachment,
} from "./compose-utils.ts";
import type { QuoteRef } from "./use-draft-persistence.ts";

// How the composer's state is seeded from what opened it, and what it may send.

// Seeded recipients (mailto, `/compose?to=`) may carry display names.
const seedList = (list: string[] | undefined) => (list ?? []).flatMap(parseAddressList);

const field = (items: RecipientsValue["items"]): RecipientsValue => ({ items, input: "" });

/** Mailboxes the user may send from. */
export function sendableMailboxes(mailboxes: MailboxSummary[]): MailboxSummary[] {
  return mailboxes.filter((m) => has(m.perms, Perm.WRITE));
}

/**
 * Base addresses that are "us" (plus-tags stripped), kept out of reply
 * recipients: the reply mailbox's own address plus the envelope recipient the
 * mail was delivered to.
 */
export function selfAddresses(
  mailboxAddress: string | undefined,
  deliveredTo: string | null | undefined,
): Set<string> {
  const set = new Set<string>();
  for (const a of [mailboxAddress, deliveredTo]) {
    const base = a && plusBase(a);
    if (base) set.add(base);
  }
  return set;
}

/** The form's starting fields: a reopened draft as saved, a reply or forward derived from its original, else the seed. */
export function initialFields(
  s: ComposeState,
  self: Set<string>,
  defaultMode: BodyFormat | undefined,
) {
  const d = s.draft;
  const rep = s.replyToMessage;
  const fwd = s.forwardMessage;
  const reply = rep ? replyRecipients(rep, Boolean(s.replyAll), self) : null;
  const to = field(d ? (d.toAddrs ?? []) : reply ? reply.to : seedList(s.initialTo));
  const cc = field(d ? (d.ccAddrs ?? []) : reply && s.replyAll ? reply.cc : seedList(s.initialCc));
  const bcc = field(d?.bccAddrs ?? seedList(s.initialBcc));
  // A seeded body (AI smart-reply) opens in plain text so it lands in the text
  // buffer regardless of the user's default editor.
  const mode: BodyFormat =
    d?.format ?? (d?.markdown ? "markdown" : s.initialBody ? "text" : (defaultMode ?? "text"));
  return {
    to,
    cc,
    bcc,
    showCc: Boolean(
      (d?.ccAddrs?.length ?? 0) ||
        (d?.bccAddrs?.length ?? 0) ||
        cc.items.length ||
        bcc.items.length,
    ),
    subject: d
      ? d.subject
      : rep
        ? prefixSubject(rep.subject, "Re")
        : fwd
          ? prefixSubject(fwd.subject, "Fwd")
          : (s.initialSubject ?? ""),
    mode,
    text: d && mode !== "html" ? d.body : (s.initialBody ?? ""),
    html: d && mode === "html" ? d.body : "",
  };
}

/**
 * The original message to quote: a live reply/forward, or a reopened draft
 * that persisted its quote. A forward names the original attachments the user
 * removed.
 */
export function quoteRefFor(
  s: Pick<ComposeState, "replyToMessage" | "forwardMessage" | "draft">,
  omitted: string[],
): QuoteRef | null {
  const rep = s.replyToMessage;
  const fwd = s.forwardMessage;
  const d = s.draft;
  const base: QuoteRef | null = rep
    ? { messageId: rep.id, kind: "reply" }
    : fwd
      ? { messageId: fwd.id, kind: "forward" }
      : d?.quoteMessageId && d.quoteKind
        ? { messageId: d.quoteMessageId, kind: d.quoteKind }
        : null;
  return base?.kind === "forward" && omitted.length
    ? { ...base, omitAttachmentIds: omitted }
    : base;
}

/** The original's files a forward carries along (attached server-side at send). */
export function forwardedFiles<A extends { id: string; inline: boolean }>(
  quote: QuoteRef | null,
  original: A[] | undefined,
  omitted: string[],
): A[] {
  if (quote?.kind !== "forward") return [];
  return (original ?? []).filter((a) => !a.inline && !omitted.includes(a.id));
}

/** Threading headers: a reopened draft carries them; a fresh reply derives them from its original. */
export function threadingFor(s: Pick<ComposeState, "replyToMessage" | "draft">): {
  inReplyTo?: string;
  references?: string[];
} {
  const d = s.draft;
  const rep = s.replyToMessage;
  return {
    inReplyTo: d?.inReplyTo ?? normalizeMessageId(rep?.messageIdHdr) ?? undefined,
    references:
      d?.references ??
      (rep
        ? [...(rep.references ?? []), normalizeMessageId(rep.messageIdHdr)].filter(
            (x): x is string => Boolean(x),
          )
        : undefined),
  };
}

export function composeTitle(s: ComposeState, quote: QuoteRef | null): string {
  if (s.replyToMessage) return s.replyAll ? "Reply all" : "Reply";
  if (s.forwardMessage) return "Forward";
  if (quote?.kind === "reply") return "Reply";
  if (quote?.kind === "forward") return "Forward";
  return "New message";
}

export function recipientsOk(...fields: RecipientsValue[]): boolean {
  return fields.every(recipientsValid);
}

/** Send needs a sending mailbox, a To, every address valid, and no upload or send in flight. */
export function canSend(f: {
  mailboxId: string | null | undefined;
  to: RecipientsValue;
  cc: RecipientsValue;
  bcc: RecipientsValue;
  uploading: number;
  busy: boolean;
}): boolean {
  return (
    !f.busy &&
    f.uploading === 0 &&
    Boolean(f.mailboxId) &&
    hasRecipients(f.to) &&
    recipientsOk(f.to, f.cc, f.bcc)
  );
}

/** Committed recipient addresses (chips only), deduped, for the blocklist check. */
export function committedAddresses(...fields: RecipientsValue[]): string[] {
  const all = fields.flatMap((f) => f.items.map((a) => a.address.trim().toLowerCase()));
  return [...new Set(all)].filter((a) => a.includes("@"));
}

/** Nothing typed, addressed or attached: a draft not worth keeping. */
export function isBlank(f: {
  to: RecipientsValue;
  cc: RecipientsValue;
  bcc: RecipientsValue;
  subject: string;
  bodyText: string;
  attachments: number;
}): boolean {
  return (
    !collectRecipients(f.to).length &&
    !collectRecipients(f.cc).length &&
    !collectRecipients(f.bcc).length &&
    !f.subject &&
    !f.bodyText.trim() &&
    f.attachments === 0
  );
}

/**
 * The attachments that go out. Inline images whose <img> left the body are
 * dropped: they'd arrive as orphaned, never-rendered files.
 */
export function sentAttachments(
  attachments: UploadedAttachment[],
  usedCids: ReadonlySet<string>,
): UploadedAttachment[] {
  return attachments.filter((a) => !a.inline || (a.contentId ? usedCids.has(a.contentId) : false));
}

/**
 * Bytes counted against the per-message total: what the send will carry, plus
 * `reserved`, uploads held from their start until their result is in the list.
 */
export function attachedBytes(
  attachments: UploadedAttachment[],
  usedCids: ReadonlySet<string>,
  reserved: number,
): number {
  return sentAttachments(attachments, usedCids).reduce((sum, a) => sum + a.sizeBytes, reserved);
}

/** Attachments as the send request names them. */
export function outboundAttachments(attachments: UploadedAttachment[], usedCids: Set<string>) {
  const out = sentAttachments(attachments, usedCids);
  return out.length
    ? out.map((a) => ({
        r2Key: a.r2Key,
        filename: a.filename,
        contentType: a.contentType,
        ...(a.inline ? { inline: true, contentId: a.contentId } : {}),
      }))
    : undefined;
}

/**
 * Last checks before mail leaves, each one a confirm: a missing subject, the
 * classic "forgot the attachment", and a blocked recipient. `composed` is only
 * what the user wrote; the quoted original lives server-side, so it can't trip
 * a false attachment warning. `attached` counts files attached, carried over
 * by a forward, or still uploading.
 */
export function sendWarnings(f: {
  subject: string;
  composed: string;
  attached: number;
  blocked: string[];
}): { title: string; description: string }[] {
  const out: { title: string; description: string }[] = [];
  if (!f.subject.trim())
    out.push({
      title: "Send without a subject?",
      description: "This message has no subject, so it's easy to miss in the recipient's inbox.",
    });
  if (f.attached === 0 && mentionsAttachment(f.composed))
    out.push({
      title: "Send without an attachment?",
      description: "It looks like you mentioned an attachment, but nothing is attached.",
    });
  if (f.blocked.length > 0)
    out.push({
      title: "Send to a blocked address?",
      description: `You've blocked ${f.blocked.join(", ")}. They can't reach this server, so you won't receive any reply.`,
    });
  return out;
}

/** Why a scheduled send can't go out at `when`, or null. */
export function scheduleProblem(when: Date, now: number): string | null {
  if (Number.isNaN(when.getTime())) return "Pick a valid date and time";
  if (when.getTime() < now + 60_000) return "Pick a time at least a minute from now";
  return null;
}
