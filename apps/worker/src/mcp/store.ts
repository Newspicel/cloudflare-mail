// MCP's view of the mail model — a transport-owned adapter in the same spirit as
// imap/store.ts. It reads the model straight from D1 and leans on the shared
// modules (search-query, send, quote, hub) for anything cross-cutting, so the
// tool surface never restates a rule that lives elsewhere. Everything here
// throws AppError; translating to MCP is api/mcp.ts's job (invariant 9).

import type { DB } from "@cfmail/db";
import {
  attachment,
  domain,
  label,
  mailbox,
  message,
  messageLabel,
  thread,
} from "@cfmail/db/schema";
import { Flag, hasFlag } from "@cfmail/shared/flags";
import { has, Perm } from "@cfmail/shared/permissions";
import { type ReplySource, replyAddresses } from "@cfmail/shared/reply";
import {
  type AddressObject,
  normalizeMessageId,
  type SearchFilters,
  splitMessageIds,
  trimReferences,
} from "@cfmail/shared/schemas";
import { displaySubject } from "@cfmail/shared/subject";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Env } from "../env.ts";
import { AppError } from "../errors.ts";
import { buildQuote } from "../mail/quote.ts";
import { buildSearchQuery, type SearchRow } from "../mail/search-query.ts";
import { sendFromMailbox } from "../mail/send.ts";
import {
  LIVE_MSG,
  MSG_DATE,
  type OpsCtx,
  setLabel,
  updateMessageFlags,
  updateThreads,
  viewFilter,
} from "../mail/thread-ops.ts";
import { ALL_MAILBOXES, accessibleMailboxAccess } from "../permissions.ts";
import { enforceRateLimit } from "../rate-limit.ts";

// Who is calling: the user an OAuth access token was issued to, through which
// client. An MCP connection acts as the whole user, across every mailbox the
// user can reach — never as one mailbox, never as anyone else.
export interface McpCaller {
  userId: string;
  clientId: string;
}

// One mailbox as this caller may touch it on this call. Perms are re-resolved
// per request (loadMailboxes), so a revoked share stops the next tool call.
export interface McpMailbox {
  userId: string;
  mailboxId: string;
  address: string;
  displayName: string | null;
  type: string;
  perms: number;
}

// Bodies are the bulk of any tool result, so cap them: a model gets far more
// use out of twenty readable messages than one verbatim newsletter.
const BODY_CHARS = 4_000;
const MAX_THREAD_MESSAGES = 50;

export type ThreadView = "inbox" | "spam" | "trash" | "all";

export interface SearchArgs {
  query: string;
  searchIn: SearchFilters["searchIn"];
  from?: string;
  to?: string;
  subject?: string;
  exclude?: string;
  after?: string;
  before?: string;
  direction?: "in" | "out";
  hasAttachment?: boolean;
  folder: SearchFilters["folder"];
  sort: SearchFilters["sort"];
  limit: number;
  page: number;
}

export async function searchMail(env: Env, _db: DB, mbs: McpMailbox[], a: SearchArgs) {
  const ids = mbs.map((m) => m.mailboxId);
  const addressOf = new Map(mbs.map((m) => [m.mailboxId, m.address]));
  const filters: SearchFilters = {
    q: a.query,
    searchIn: a.searchIn,
    from: a.from,
    to: a.to,
    subject: a.subject,
    exclude: a.exclude,
    after: a.after,
    before: a.before,
    direction: a.direction,
    hasAttachment: a.hasAttachment,
    folder: a.folder,
    sort: a.sort,
    mailboxId: ids.length === 1 ? ids[0]! : ALL_MAILBOXES,
    limit: a.limit,
    page: a.page,
  };
  if (ids.length === 0) return { hasMore: false, results: [] };
  const { sql: stmt, binds } = buildSearchQuery(filters, ids, mbs[0]!.userId);
  const res = await env.DB.prepare(stmt)
    .bind(...binds)
    .all<SearchRow>();
  const rows = res.results ?? [];
  const hasMore = rows.length > a.limit;

  return {
    hasMore,
    results: (hasMore ? rows.slice(0, a.limit) : rows).map((r) => ({
      mailbox: addressOf.get(r.mailboxId) ?? null,
      messageId: r.messageId,
      threadId: r.threadId,
      subject: r.subject,
      snippet: r.snippet,
      from: formatAddress(r.fromName, r.fromAddr),
      direction: r.direction,
      unread: !hasFlag(r.flags, Flag.SEEN),
      starred: hasFlag(r.flags, Flag.STARRED),
      hasAttachments: r.hasAttachments === 1,
      date: epochToIso(r.receivedAt ?? r.sentAt),
    })),
  };
}

export async function listThreads(
  _env: Env,
  db: DB,
  mbs: McpMailbox[],
  a: { view: ThreadView; limit: number; page: number },
) {
  const addressOf = new Map(mbs.map((m) => [m.mailboxId, m.address]));
  if (mbs.length === 0) return { view: a.view, hasMore: false, threads: [] };
  const rows = await db
    .select()
    .from(thread)
    .where(
      and(inArray(thread.mailboxId, [...addressOf.keys()]), viewFilter(a.view, mbs[0]!.userId)),
    )
    .orderBy(desc(thread.lastMsgAt), desc(thread.id))
    .limit(a.limit + 1)
    .offset(a.page * a.limit);

  const hasMore = rows.length > a.limit;
  const page = hasMore ? rows.slice(0, a.limit) : rows;
  const labelsByThread = await labelsFor(
    db,
    page.map((t) => t.id),
  );

  return {
    view: a.view,
    hasMore,
    threads: page.map((t) => ({
      mailbox: addressOf.get(t.mailboxId) ?? null,
      threadId: t.id,
      subject: displaySubject(t.subject),
      participants: t.participants.map((p) => formatAddress(p.name ?? null, p.address)),
      messageCount: t.msgCount,
      unreadCount: t.unreadCount,
      lastMessageAt: t.lastMsgAt.toISOString(),
      trashed: t.trashed,
      spam: t.spam,
      aiSummary: t.aiSummary,
      aiCategory: t.aiCategory,
      labels: labelsByThread.get(t.id) ?? [],
    })),
  };
}

export async function readThread(_env: Env, db: DB, s: McpMailbox, a: { threadId: string }) {
  const th = await requireThread(db, s, a.threadId);

  // The newest messages, in conversation order: a long thread loses its start,
  // never the end a reply would answer.
  const msgs = (
    await db
      .select()
      .from(message)
      .where(and(eq(message.threadId, th.id), eq(message.mailboxId, s.mailboxId)))
      .orderBy(desc(MSG_DATE), desc(message.createdAt))
      .limit(MAX_THREAD_MESSAGES)
  ).toReversed();

  const ids = msgs.map((m) => m.id);
  const atts = ids.length
    ? await db.select().from(attachment).where(inArray(attachment.messageId, ids))
    : [];
  const attsByMessage = new Map<string, typeof atts>();
  for (const at of atts) {
    const list = attsByMessage.get(at.messageId) ?? [];
    list.push(at);
    attsByMessage.set(at.messageId, list);
  }
  const labelsByThread = await labelsFor(db, [th.id]);

  return {
    mailbox: s.address,
    threadId: th.id,
    subject: displaySubject(th.subject),
    messageCount: th.msgCount,
    unreadCount: th.unreadCount,
    trashed: th.trashed,
    spam: th.spam,
    labels: labelsByThread.get(th.id) ?? [],
    olderOmitted: Math.max(0, th.msgCount - msgs.length),
    messages: msgs.map((m) => ({
      messageId: m.id,
      direction: m.direction,
      from: formatAddress(m.fromName, m.fromAddr),
      to: m.toAddrs.map((x) => formatAddress(x.name ?? null, x.address)),
      cc: (m.ccAddrs ?? []).map((x) => formatAddress(x.name ?? null, x.address)),
      replyTo: (m.replyToAddrs ?? []).map((x) => formatAddress(x.name ?? null, x.address)),
      subject: m.subject,
      date: (m.receivedAt ?? m.sentAt)?.toISOString() ?? null,
      unread: !hasFlag(m.flags, Flag.SEEN),
      starred: hasFlag(m.flags, Flag.STARRED),
      trashed: hasFlag(m.flags, Flag.TRASH),
      pgpSigned: m.pgpSigned,
      pgpEncrypted: m.pgpEncrypted,
      attachments: (attsByMessage.get(m.id) ?? [])
        .filter((at) => !at.inline)
        .map((at) => ({
          filename: at.filename,
          contentType: at.contentType,
          sizeBytes: at.sizeBytes,
        })),
      ...truncate(m.bodyText ?? m.snippet),
    })),
  };
}

export async function listMailboxes(db: DB, mbs: McpMailbox[]) {
  const ids = mbs.map((m) => m.mailboxId);
  const counts = ids.length
    ? await db
        .select({
          mailboxId: thread.mailboxId,
          threads: sql<number>`count(*)`,
          unread: sql<number>`coalesce(sum(case when ${thread.unreadCount} > 0 then 1 else 0 end), 0)`,
        })
        .from(thread)
        .where(and(inArray(thread.mailboxId, ids), viewFilter("inbox", mbs[0]!.userId)))
        .groupBy(thread.mailboxId)
    : [];
  const byId = new Map(counts.map((c) => [c.mailboxId, c]));

  return {
    mailboxes: mbs.map((m) => ({
      address: m.address,
      displayName: m.displayName,
      type: m.type,
      // What this connection may do there — a tool call needing more is refused.
      canWrite: has(m.perms, Perm.WRITE),
      inboxThreads: byId.get(m.mailboxId)?.threads ?? 0,
      inboxUnreadThreads: byId.get(m.mailboxId)?.unread ?? 0,
    })),
  };
}

export async function listLabels(_env: Env, db: DB, s: McpMailbox) {
  const rows = await db
    .select({ id: label.id, name: label.name, color: label.color })
    .from(label)
    .where(eq(label.mailboxId, s.mailboxId))
    .orderBy(asc(label.name));
  return { mailbox: s.address, labels: rows };
}

export interface SendArgs {
  to: AddressObject[];
  cc?: AddressObject[];
  bcc?: AddressObject[];
  subject: string;
  text: string;
}

export async function sendMail(env: Env, db: DB, s: McpMailbox, a: SendArgs) {
  // Same budget the web app spends — an agent sending on the user's behalf
  // draws from one pool, not a second one.
  await enforceRateLimit(db, "send", s.userId, 60, 60 * 60 * 1000);
  const out = await sendFromMailbox(env, db, s.userId, {
    mailboxId: s.mailboxId,
    to: a.to,
    cc: a.cc,
    bcc: a.bcc,
    subject: a.subject,
    text: a.text,
  });
  return { messageId: out.messageId, threadId: out.threadId, pgpWarning: out.pgpWarning };
}

export async function replyToThread(
  env: Env,
  db: DB,
  s: McpMailbox,
  a: { threadId: string; text: string; replyAll: boolean; quoteOriginal: boolean },
) {
  const th = await requireThread(db, s, a.threadId);
  await enforceRateLimit(db, "send", s.userId, 60, 60 * 60 * 1000);

  // Reply to the newest message in the thread — the one a person would have
  // open when they hit Reply — preferring one that isn't in the Trash.
  const target = await db.query.message.findFirst({
    where: and(eq(message.threadId, th.id), eq(message.mailboxId, s.mailboxId)),
    orderBy: [desc(LIVE_MSG), desc(MSG_DATE), desc(message.createdAt)],
  });
  if (!target) throw new AppError("not_found", "This conversation has no message to reply to.");

  const recipients = replyRecipients(target, s.address, a.replyAll);
  if (recipients.to.length === 0) {
    throw new AppError("unprocessable", "No one could be found to send the reply to.");
  }

  const quote = a.quoteOriginal
    ? await buildQuote(env, db, s.userId, { messageId: target.id, kind: "reply" })
    : undefined;

  // Stored headers are only as tidy as the sender made them: send what the
  // REST schema would accept, the root kept when the chain is trimmed.
  const parent = normalizeMessageId(target.messageIdHdr);
  const prior = (target.references ?? []).flatMap((r) => {
    const ids = splitMessageIds(r);
    if (ids.length) return ids;
    const one = normalizeMessageId(r);
    return one ? [one] : [];
  });
  const chain = trimReferences([...prior, parent].filter((x): x is string => !!x));
  const out = await sendFromMailbox(
    env,
    db,
    s.userId,
    {
      mailboxId: s.mailboxId,
      to: recipients.to,
      cc: recipients.cc.length ? recipients.cc : undefined,
      subject: replySubject(target.subject),
      text: a.text,
      inReplyTo: parent ?? undefined,
      references: chain.length ? chain : undefined,
    },
    quote,
  );
  return {
    messageId: out.messageId,
    threadId: out.threadId,
    to: recipients.to.map((x) => formatAddress(x.name ?? null, x.address)),
    cc: recipients.cc.map((x) => formatAddress(x.name ?? null, x.address)),
    pgpWarning: out.pgpWarning,
  };
}

export async function updateThread(
  ops: OpsCtx,
  s: McpMailbox,
  a: { threadId: string; read?: boolean; trashed?: boolean; spam?: boolean },
) {
  const [state] = await updateThreads(ops, s, [a.threadId], {
    read: a.read,
    trashed: a.trashed,
    spam: a.spam,
  });
  return {
    threadId: state!.threadId,
    read: a.read,
    trashed: state!.trashed,
    spam: state!.spam,
    unreadCount: state!.unreadCount,
  };
}

export async function starMessage(
  ops: OpsCtx,
  s: McpMailbox,
  a: { messageId: string; starred: boolean },
) {
  const [row] = await updateMessageFlags(
    ops,
    s,
    [a.messageId],
    a.starred ? { add: Flag.STARRED } : { remove: Flag.STARRED },
  );
  return { messageId: row!.messageId, starred: a.starred };
}

export async function setThreadLabel(
  ops: OpsCtx,
  s: McpMailbox,
  a: { threadId: string; labelName: string; attached: boolean },
) {
  const lb = await ops.db.query.label.findFirst({
    where: and(eq(label.mailboxId, s.mailboxId), eq(label.name, a.labelName)),
    columns: { id: true, name: true },
  });
  if (!lb) throw new AppError("not_found", `This mailbox has no label named "${a.labelName}".`);
  await setLabel(ops, s, lb.id, { threadId: a.threadId }, a.attached);
  return { threadId: a.threadId, label: lb.name, attached: a.attached };
}

// ─── scope ──────────────────────────────────────────────────────────────────

// Every mailbox the caller can reach right now, with perms resolved through
// permissions.ts on this request — the whole of what a tool call may touch.
export async function loadMailboxes(db: DB, userId: string): Promise<McpMailbox[]> {
  const access = await accessibleMailboxAccess(db, userId);
  if (access.length === 0) return [];
  const rows = await db
    .select({
      id: mailbox.id,
      localPart: mailbox.localPart,
      domainName: domain.name,
      displayName: mailbox.displayName,
      type: mailbox.type,
    })
    .from(mailbox)
    .innerJoin(domain, eq(domain.id, mailbox.domainId))
    .where(
      inArray(
        mailbox.id,
        access.map((a) => a.mailboxId),
      ),
    );
  const permsOf = new Map(access.map((a) => [a.mailboxId, a.perms]));
  return rows
    .map((r) => ({
      userId,
      mailboxId: r.id,
      address: `${r.localPart}@${r.domainName}`,
      displayName: r.displayName,
      type: r.type,
      perms: permsOf.get(r.id) ?? 0,
    }))
    .toSorted((x, y) => x.address.localeCompare(y.address));
}

// What a tool call names: one mailbox by address, an optional filter over all of
// them, or an item whose own mailbox decides.
export type McpTarget =
  | { kind: "mailbox"; address: string }
  | { kind: "mailboxes"; address?: string }
  | { kind: "thread"; id: string }
  | { kind: "message"; id: string };

// Resolve a target to the mailboxes this call may act on with `perm`. An item
// in a mailbox the caller can't reach is "not found" (no existence leak); a
// mailbox it can reach without the bit is "forbidden". An unfiltered listing
// just leaves out what the caller lacks the bit for.
export async function resolveTarget(
  db: DB,
  userId: string,
  target: McpTarget,
  perm: number,
): Promise<McpMailbox[]> {
  const mbs = await loadMailboxes(db, userId);
  if (target.kind === "mailboxes" && target.address === undefined) {
    return mbs.filter((m) => has(m.perms, perm));
  }

  let mb: McpMailbox | undefined;
  if (target.kind === "mailbox" || target.kind === "mailboxes") {
    const want = target.address?.toLowerCase();
    mb = mbs.find((m) => m.address.toLowerCase() === want);
    if (!mb) throw new AppError("not_found", `This account has no mailbox ${target.address}.`);
  } else {
    const id =
      target.kind === "thread"
        ? await mailboxOfThread(db, target.id)
        : await mailboxOfMessage(db, target.id);
    mb = mbs.find((m) => m.mailboxId === id);
    if (!mb)
      throw new AppError(
        "not_found",
        target.kind === "thread"
          ? "This conversation no longer exists."
          : "This message no longer exists.",
      );
  }
  if (!has(mb.perms, perm)) {
    throw new AppError("forbidden", `You don't have permission to do that in ${mb.address}.`);
  }
  return [mb];
}

export async function mailboxOfThread(db: DB, threadId: string): Promise<string | null> {
  const row = await db.query.thread.findFirst({
    where: eq(thread.id, threadId),
    columns: { mailboxId: true },
  });
  return row?.mailboxId ?? null;
}

export async function mailboxOfMessage(db: DB, messageId: string): Promise<string | null> {
  const row = await db.query.message.findFirst({
    where: eq(message.id, messageId),
    columns: { mailboxId: true },
  });
  return row?.mailboxId ?? null;
}

// ─── helpers ────────────────────────────────────────────────────────────────

// The dispatcher already resolved this thread's mailbox and checked access to
// it; scoping the lookup by that mailbox keeps a tool from wandering anyway.
async function requireThread(db: DB, s: McpMailbox, threadId: string) {
  const th = await db.query.thread.findFirst({
    where: and(eq(thread.id, threadId), eq(thread.mailboxId, s.mailboxId)),
  });
  if (!th) throw new AppError("not_found", "This conversation no longer exists.");
  return th;
}

async function labelsFor(db: DB, threadIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (threadIds.length === 0) return out;
  const rows = await db
    .select({ threadId: message.threadId, name: label.name })
    .from(messageLabel)
    .innerJoin(message, eq(message.id, messageLabel.messageId))
    .innerJoin(label, eq(label.id, messageLabel.labelId))
    .where(inArray(message.threadId, threadIds));
  for (const r of rows) {
    const list = out.get(r.threadId) ?? [];
    if (!list.includes(r.name)) list.push(r.name);
    out.set(r.threadId, list);
  }
  return out;
}

// Reply-all adds the rest of the room, never our own address.
function replyRecipients(
  target: ReplySource,
  self: string,
  replyAll: boolean,
): { to: AddressObject[]; cc: AddressObject[] } {
  const { to, others } = replyAddresses(target);
  const primary = dedupe(to, self, []);
  if (!replyAll) return { to: primary, cc: [] };
  return {
    to: primary,
    cc: dedupe(
      others,
      self,
      primary.map((x) => x.address),
    ),
  };
}

function dedupe(list: AddressObject[], self: string, taken: string[]): AddressObject[] {
  const seen = new Set([self.toLowerCase(), ...taken.map((t) => t.toLowerCase())]);
  const out: AddressObject[] = [];
  for (const a of list) {
    const key = a.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: a.name, address: a.address });
  }
  return out;
}

function replySubject(subject: string): string {
  return /^re:/i.test(subject.trim()) ? subject : `Re: ${subject}`;
}

function truncate(body: string): { body: string; bodyTruncated?: true } {
  if (body.length <= BODY_CHARS) return { body };
  return { body: body.slice(0, BODY_CHARS), bodyTruncated: true };
}

function formatAddress(name: string | null, address: string): string {
  return name ? `${name} <${address}>` : address;
}

function epochToIso(seconds: number | null): string | null {
  return seconds ? new Date(seconds * 1000).toISOString() : null;
}
