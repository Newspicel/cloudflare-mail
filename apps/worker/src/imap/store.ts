// The IMAP view of one mailbox for one user. Folders are *derived* from the
// existing thread/message model on every load (nothing in the mail pipelines
// knows IMAP exists); this module only owns the per-folder UID space
// (imap_folder / imap_uid) and translates IMAP mutations back into the same
// thread/message state the web app writes.
//
// Folder ↔ model mapping (per user U, mailbox M):
//   INBOX   inbound live messages of active threads not filed by U
//   Sent    outbound live messages of active threads not filed by U
//   Spam    every message of a spam thread
//   Trash   every message of a trashed thread, plus TRASH-flagged messages of
//           active threads
//   <name>  live messages of active threads U filed into custom folder <name>
// "active" = not trashed, not spam; "live" = no TRASH flag.
/* eslint-disable no-await-in-loop -- per-thread cleanup runs in order to keep D1 statement sizes bounded */

import type { DB } from "@cfmail/db";
import type { ImapFolderKind } from "@cfmail/db/enums";
import {
  appPassword,
  domain,
  folder,
  imapFolder,
  imapUid,
  mailbox,
  message,
  thread,
  threadFolder,
  user,
} from "@cfmail/db/schema";
import { Flag, has, isBanActive, normalizeMessageId, Perm } from "@cfmail/shared";
import { and, asc, eq, gt, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import { getConfig, setConfig } from "../config.ts";
import type { Env } from "../env.ts";
import { AppError, wrapUnique } from "../errors.ts";
import { broadcastToMailbox, broadcastToUsers, type WaitUntil } from "../hub.ts";
import { loadServedRaw } from "../mail/blobs.ts";
import { ingestRaw } from "../mail/ingest.ts";
import { parseMime } from "../mail/mime.ts";
import {
  ACTIVE_THREAD,
  activeFor,
  deleteMessages,
  type FlagChange,
  filedBy,
  fileThreads,
  LIVE_MSG,
  type OpsCtx,
  SPAM_THREAD,
  type ThreadPatch,
  TRASHED_MSG,
  unfileThreads,
  updateMessageFlags,
  updateThreads,
} from "../mail/thread-ops.ts";
import { resolveAccess } from "../permissions.ts";

const FOLDER_NAME_RULE = "A folder name needs 1 to 64 characters.";

export interface Account {
  // The app_password row the session logged in with.
  id: string;
  userId: string;
  mailboxId: string;
  address: string;
  perms: number;
}

export interface FolderRef {
  kind: ImapFolderKind;
  folderId: string | null;
  // Display name (decoded); "INBOX", "Sent", "Spam", "Trash" or the custom name.
  name: string;
  key: string;
}

export const SYSTEM_FOLDERS: { kind: ImapFolderKind; name: string; specialUse: string | null }[] = [
  { kind: "inbox", name: "INBOX", specialUse: null },
  { kind: "sent", name: "Sent", specialUse: "\\Sent" },
  { kind: "spam", name: "Spam", specialUse: "\\Junk" },
  { kind: "trash", name: "Trash", specialUse: "\\Trash" },
];

export function specialUseOf(ref: FolderRef): string | null {
  return SYSTEM_FOLDERS.find((s) => s.kind === ref.kind)?.specialUse ?? null;
}

// The message columns the session works from, held for every folder member on
// each reconcile — so no body text here; the raw body comes from R2 and SEARCH
// loads the indexed text on demand (`texts`).
export interface MessageRow {
  id: string;
  threadId: string;
  direction: "in" | "out";
  flags: number;
  // The exact length of what `raw()` serves; null on rows from before it was
  // recorded, filled in on first read.
  rfc822Size: number | null;
  subject: string;
  fromAddr: string;
  fromName: string | null;
  toAddrs: { name?: string; address: string }[];
  ccAddrs: { name?: string; address: string }[] | null;
  bccAddrs: { name?: string; address: string }[] | null;
  messageIdHdr: string | null;
  inReplyTo: string | null;
  receivedAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  rawR2Key: string | null;
  plainR2Key: string | null;
  sizeBytes: number;
}

export interface MessageText {
  bodyText: string | null;
  toText: string | null;
}

export interface UidEntry {
  uid: number;
  msg: MessageRow;
  // \Answered is derived: an outbound message in this mailbox replies to it.
  answered: boolean;
}

export interface FolderState {
  id: string;
  uidValidity: number;
  uidNext: number;
}

export interface FolderView {
  ref: FolderRef;
  state: FolderState;
  // Sorted by UID ascending — sequence numbers are 1-based positions here.
  entries: UidEntry[];
}

export type ImapFlag = "\\Seen" | "\\Flagged" | "\\Deleted" | "\\Draft" | "\\Answered";

// IMAP flag ↔ message.flags bit. \Answered is read-only (derived).
const FLAG_BITS: Record<Exclude<ImapFlag, "\\Answered">, number> = {
  "\\Seen": Flag.SEEN,
  "\\Flagged": Flag.STARRED,
  "\\Deleted": Flag.DELETED,
  "\\Draft": Flag.DRAFT,
};
const IMAP_BITS = Flag.SEEN | Flag.STARRED | Flag.DELETED | Flag.DRAFT;

export function internalDate(m: Pick<MessageRow, "receivedAt" | "sentAt" | "createdAt">): Date {
  return m.receivedAt ?? m.sentAt ?? m.createdAt;
}

export function flagsOf(entry: UidEntry): string[] {
  const out: string[] = [];
  const f = entry.msg.flags;
  if (f & Flag.SEEN) out.push("\\Seen");
  if (f & Flag.STARRED) out.push("\\Flagged");
  if (f & Flag.DELETED) out.push("\\Deleted");
  if (f & Flag.DRAFT) out.push("\\Draft");
  if (entry.answered) out.push("\\Answered");
  return out;
}

export function flagBits(flags: string[]): number {
  let bits = 0;
  for (const f of flags) {
    const bit = FLAG_BITS[f as Exclude<ImapFlag, "\\Answered">];
    if (bit) bits |= bit;
  }
  return bits;
}

// D1 caps bound parameters per statement; keep every IN list under it.
const CHUNK = 90;
function chunk<T>(arr: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export class ImapStore {
  private readonly ops: OpsCtx;

  constructor(
    private readonly env: Env,
    private readonly db: DB,
    readonly account: Account,
    waitUntil?: WaitUntil,
  ) {
    this.ops = { env, db, waitUntil };
  }

  // Re-confirm a long-lived login: the app password still exists, the user is
  // not banned, and permissions.ts still grants READ. Adopts the current perms.
  async revalidate(): Promise<boolean> {
    const [row] = await this.db
      .select({ banned: user.banned, banExpires: user.banExpires })
      .from(appPassword)
      .innerJoin(user, eq(user.id, appPassword.userId))
      .where(
        and(
          eq(appPassword.id, this.account.id),
          eq(appPassword.userId, this.account.userId),
          eq(appPassword.mailboxId, this.account.mailboxId),
        ),
      )
      .limit(1);
    if (!row || isBanActive(row)) return false;
    const access = await resolveAccess(this.db, this.account.userId, this.account.mailboxId);
    if (!access || !has(access.perms, Perm.READ)) return false;
    this.account.perms = access.perms;
    return true;
  }

  // Seen, starred and every other flag are shared with the mailbox's other
  // members, so without WRITE the session sees its folders read-only.
  get canWrite(): boolean {
    return has(this.account.perms, Perm.WRITE);
  }

  private requireWrite(): void {
    if (!this.canWrite) {
      throw new AppError("forbidden", "You need write access to this mailbox to do that.");
    }
  }

  // ─── Folders ──────────────────────────────────────────────────────────────

  async listFolders(): Promise<FolderRef[]> {
    const custom = await this.db
      .select({ id: folder.id, name: folder.name })
      .from(folder)
      .where(eq(folder.userId, this.account.userId))
      .orderBy(asc(folder.position), asc(folder.createdAt));
    return [
      ...SYSTEM_FOLDERS.map((s) => ({ kind: s.kind, folderId: null, name: s.name, key: s.kind })),
      ...custom.map((f) => ({
        kind: "folder" as const,
        folderId: f.id,
        name: f.name,
        key: `folder:${f.id}`,
      })),
    ];
  }

  // INBOX is case-insensitive per RFC 3501; everything else matches exactly,
  // then case-insensitively when that's unambiguous.
  async resolveFolder(name: string): Promise<FolderRef | null> {
    const all = await this.listFolders();
    if (name.toUpperCase() === "INBOX") return all[0]!;
    const exact = all.find((f) => f.name === name);
    if (exact) return exact;
    const ci = all.filter((f) => f.name.toLowerCase() === name.toLowerCase());
    return ci.length === 1 ? ci[0]! : null;
  }

  async createFolder(name: string): Promise<FolderRef> {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 64) throw new AppError("bad_request", FOLDER_NAME_RULE);
    await this.assertNameFree(trimmed);
    const max = await this.db
      .select({ m: sql<number>`coalesce(max(${folder.position}), -1)` })
      .from(folder)
      .where(eq(folder.userId, this.account.userId));
    const id = crypto.randomUUID();
    await wrapUnique(
      () =>
        this.db.insert(folder).values({
          id,
          userId: this.account.userId,
          name: trimmed,
          position: (max[0]?.m ?? -1) + 1,
        }),
      "A folder with that name already exists.",
    );
    await this.notify();
    return { kind: "folder", folderId: id, name: trimmed, key: `folder:${id}` };
  }

  // Folder names are compared case-insensitively even though the underlying
  // unique index is exact: `resolveFolder` falls back to a case-insensitive
  // match, which two names differing only in case would make ambiguous.
  private async assertNameFree(name: string, exceptFolderId?: string | null): Promise<void> {
    const lower = name.toLowerCase();
    const taken = (await this.listFolders()).some(
      (f) => f.name.toLowerCase() === lower && f.folderId !== exceptFolderId,
    );
    if (taken) throw new AppError("conflict", "A folder with that name already exists.");
  }

  async deleteFolder(ref: FolderRef): Promise<void> {
    if (ref.kind !== "folder" || !ref.folderId) {
      throw new AppError("forbidden", "System folders can't be deleted.");
    }
    // Unfile first so every mailbox the folder held threads of hears they're
    // back in view; the imap_folder row cascades on the FK.
    const filed = await this.db
      .select({ threadId: threadFolder.threadId })
      .from(threadFolder)
      .where(
        and(eq(threadFolder.folderId, ref.folderId), eq(threadFolder.userId, this.account.userId)),
      );
    await unfileThreads(
      this.ops,
      this.account.userId,
      filed.map((f) => f.threadId),
      ref.folderId,
    );
    await this.db
      .delete(folder)
      .where(and(eq(folder.id, ref.folderId), eq(folder.userId, this.account.userId)));
    await this.notify();
  }

  async renameFolder(ref: FolderRef, newName: string): Promise<void> {
    if (ref.kind !== "folder" || !ref.folderId) {
      throw new AppError("forbidden", "System folders can't be renamed.");
    }
    const trimmed = newName.trim();
    if (!trimmed || trimmed.length > 64) throw new AppError("bad_request", FOLDER_NAME_RULE);
    await this.assertNameFree(trimmed, ref.folderId);
    await wrapUnique(
      () =>
        this.db
          .update(folder)
          .set({ name: trimmed })
          .where(and(eq(folder.id, ref.folderId!), eq(folder.userId, this.account.userId))),
      "A folder with that name already exists.",
    );
    await this.notify();
  }

  // ─── Contents ─────────────────────────────────────────────────────────────

  private membershipFilter(ref: FolderRef): SQL {
    const mine = eq(message.mailboxId, this.account.mailboxId);
    const active = activeFor(this.account.userId);
    switch (ref.kind) {
      case "inbox":
        return and(mine, active, LIVE_MSG, eq(message.direction, "in"))!;
      case "sent":
        return and(mine, active, LIVE_MSG, eq(message.direction, "out"))!;
      case "spam":
        return and(mine, SPAM_THREAD)!;
      case "trash":
        return and(mine, or(eq(thread.trashed, true), and(ACTIVE_THREAD, TRASHED_MSG)))!;
      case "folder":
        return and(mine, ACTIVE_THREAD, LIVE_MSG, filedBy(this.account.userId, ref.folderId!))!;
    }
  }

  private async members(ref: FolderRef): Promise<MessageRow[]> {
    return this.db
      .select({
        id: message.id,
        threadId: message.threadId,
        direction: message.direction,
        flags: message.flags,
        rfc822Size: message.rfc822Size,
        subject: message.subject,
        fromAddr: message.fromAddr,
        fromName: message.fromName,
        toAddrs: message.toAddrs,
        ccAddrs: message.ccAddrs,
        bccAddrs: message.bccAddrs,
        messageIdHdr: message.messageIdHdr,
        inReplyTo: message.inReplyTo,
        receivedAt: message.receivedAt,
        sentAt: message.sentAt,
        createdAt: message.createdAt,
        rawR2Key: message.rawR2Key,
        plainR2Key: message.plainR2Key,
        sizeBytes: message.sizeBytes,
      })
      .from(message)
      .innerJoin(thread, eq(thread.id, message.threadId))
      .where(this.membershipFilter(ref));
  }

  private async folderState(ref: FolderRef): Promise<FolderState> {
    const where = and(
      eq(imapFolder.userId, this.account.userId),
      eq(imapFolder.mailboxId, this.account.mailboxId),
      eq(imapFolder.key, ref.key),
    );
    const existing = await this.db.query.imapFolder.findFirst({
      where,
      columns: { id: true, uidValidity: true, uidNext: true },
    });
    if (existing) return existing;
    if (ref.kind === "folder") {
      const live = await this.db.query.folder.findFirst({
        where: and(eq(folder.id, ref.folderId!), eq(folder.userId, this.account.userId)),
        columns: { id: true },
      });
      if (!live) throw new AppError("not_found", "That folder doesn't exist.");
    }
    // Seconds since the epoch fits the 32-bit UIDVALIDITY and is fresh per
    // (re)creation; concurrent first loads collapse via the unique key.
    await this.db
      .insert(imapFolder)
      .values({
        id: crypto.randomUUID(),
        userId: this.account.userId,
        mailboxId: this.account.mailboxId,
        kind: ref.kind,
        folderId: ref.folderId,
        key: ref.key,
        uidValidity: Math.floor(Date.now() / 1000),
        uidNext: 1,
      })
      .onConflictDoNothing();
    const row = await this.db.query.imapFolder.findFirst({
      where,
      columns: { id: true, uidValidity: true, uidNext: true },
    });
    if (!row) throw new AppError("internal", "The folder couldn't be opened. Try again.");
    return row;
  }

  // Reconcile the folder's UID map with its current contents: new members get
  // fresh UIDs (in arrival order), departed ones lose their row so a return
  // gets a higher UID. Returns the sorted view.
  async loadView(ref: FolderRef): Promise<FolderView> {
    const state = await this.folderState(ref);
    // Mappings before members: a message another session maps in between then
    // looks fresh (its insert is absorbed below) instead of looking departed.
    // uidNext is re-read after the mappings so it stays above every mapped UID.
    const mapped = await this.db
      .select({ uid: imapUid.uid, messageId: imapUid.messageId })
      .from(imapUid)
      .where(eq(imapUid.imapFolderId, state.id));
    const [rows, answeredRows, current] = await Promise.all([
      this.members(ref),
      this.db
        .select({ inReplyTo: message.inReplyTo })
        .from(message)
        .where(
          and(
            eq(message.mailboxId, this.account.mailboxId),
            eq(message.direction, "out"),
            isNotNull(message.inReplyTo),
          ),
        ),
      this.db.query.imapFolder.findFirst({
        where: eq(imapFolder.id, state.id),
        columns: { uidNext: true },
      }),
    ]);
    if (current) state.uidNext = Math.max(state.uidNext, current.uidNext);
    const answered = new Set(answeredRows.map((r) => r.inReplyTo!));
    const present = new Set(rows.map((r) => r.id));
    const uidByMsg = new Map(mapped.map((r) => [r.messageId, r.uid]));

    const gone = mapped.filter((r) => !present.has(r.messageId)).map((r) => r.uid);
    if (gone.length) {
      await Promise.all(
        chunk(gone).map((part) =>
          this.db
            .delete(imapUid)
            .where(and(eq(imapUid.imapFolderId, state.id), inArray(imapUid.uid, part))),
        ),
      );
    }

    const fresh = rows
      .filter((r) => !uidByMsg.has(r.id))
      .toSorted(
        (a, b) =>
          internalDate(a).getTime() - internalDate(b).getTime() ||
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.id < b.id ? -1 : 1),
      );
    if (fresh.length) {
      // Reserve the UID range atomically so two sessions of the same user can't
      // hand out the same numbers.
      const reserved = await this.db
        .update(imapFolder)
        .set({ uidNext: sql`${imapFolder.uidNext} + ${fresh.length}` })
        .where(eq(imapFolder.id, state.id))
        .returning({ uidNext: imapFolder.uidNext });
      const next = reserved[0]?.uidNext ?? state.uidNext + fresh.length;
      let uid = next - fresh.length;
      const values = fresh.map((r) => ({ imapFolderId: state.id, uid: uid++, messageId: r.id }));
      await Promise.all(
        chunk(values, 30).map((part) => this.db.insert(imapUid).values(part).onConflictDoNothing()),
      );
      state.uidNext = next;
      // Another session may have mapped some of these first; read the truth.
      const now = await this.db
        .select({ uid: imapUid.uid, messageId: imapUid.messageId })
        .from(imapUid)
        .where(eq(imapUid.imapFolderId, state.id));
      uidByMsg.clear();
      for (const r of now) uidByMsg.set(r.messageId, r.uid);
    }

    const entries: UidEntry[] = [];
    for (const msg of rows) {
      const uid = uidByMsg.get(msg.id);
      if (uid === undefined) continue;
      entries.push({
        uid,
        msg,
        answered: !!msg.messageIdHdr && answered.has(msg.messageIdHdr),
      });
    }
    entries.sort((a, b) => a.uid - b.uid);
    return { ref, state, entries };
  }

  // ─── Raw bytes ────────────────────────────────────────────────────────────

  // Decrypted plaintext is preferred for gateway-PGP mail (mirrors the body
  // endpoint). A missing blob degrades to a stub built from the row so a FETCH
  // never fails the whole batch.
  async raw(msg: MessageRow): Promise<Uint8Array> {
    const served =
      (await loadServedRaw(this.env, msg)) ??
      stubRaw(msg, (await this.texts([msg.id])).get(msg.id)?.bodyText ?? null);
    if (msg.rfc822Size === null) {
      await this.db
        .update(message)
        .set({ rfc822Size: served.length })
        .where(
          and(
            eq(message.id, msg.id),
            eq(message.mailboxId, this.account.mailboxId),
            isNull(message.rfc822Size),
          ),
        );
      msg.rfc822Size = served.length;
    }
    return served;
  }

  // RFC822.SIZE: the length of exactly what `raw()` serves, so FETCH and SEARCH
  // agree with BODY[]. A row from before that was recorded (until the cron's
  // backfill reaches it) answers with its stored length, exact unless the blob
  // has bare LFs; only a decrypted PGP body has to be loaded to be measured.
  async size(msg: MessageRow, raw?: Uint8Array | null): Promise<number> {
    if (msg.rfc822Size !== null) return msg.rfc822Size;
    if (raw) return raw.length;
    return msg.plainR2Key ? (await this.raw(msg)).length : msg.sizeBytes;
  }

  // The indexed text columns, for SEARCH BODY/TEXT and the stub above.
  async texts(ids: string[]): Promise<Map<string, MessageText>> {
    const out = new Map<string, MessageText>();
    for (const part of chunk(ids)) {
      const rows = await this.db
        .select({ id: message.id, bodyText: message.bodyText, toText: message.toText })
        .from(message)
        .where(and(eq(message.mailboxId, this.account.mailboxId), inArray(message.id, part)));
      for (const r of rows) out.set(r.id, r);
    }
    return out;
  }

  // ─── Flags ────────────────────────────────────────────────────────────────

  // Apply a STORE to the given messages. Only \Seen/\Flagged/\Deleted/\Draft
  // persist; anything else is ignored. Returns the new flag bits per message
  // (messages another session already expunged are left out).
  async storeFlags(
    entries: UidEntry[],
    mode: "set" | "add" | "remove",
    flags: string[],
  ): Promise<Map<string, number>> {
    const bits = flagBits(flags);
    const out = new Map<string, number>();
    if (entries.length === 0) return out;
    const change =
      mode === "add"
        ? { add: bits }
        : mode === "remove"
          ? { remove: bits }
          : { remove: IMAP_BITS, add: bits };
    const rows = await this.flag(entries, change);
    const byId = new Map(rows.map((r) => [r.messageId, r.flags]));
    for (const e of entries) {
      const next = byId.get(e.msg.id);
      if (next === undefined) continue;
      e.msg.flags = next;
      out.set(e.msg.id, next);
    }
    return out;
  }

  // The shared flag write, tolerating a batch that vanished under a peer's
  // expunge: IMAP answers for what is left rather than failing the command.
  private async flag(entries: UidEntry[], change: FlagChange) {
    if (entries.length === 0) return [];
    try {
      return await updateMessageFlags(
        this.ops,
        this.account,
        entries.map((e) => e.msg.id),
        change,
      );
    } catch (err) {
      if (err instanceof AppError && err.code === "not_found") return [];
      throw err;
    }
  }

  // ─── Moves / deletes ──────────────────────────────────────────────────────

  // updateThreads, tolerating threads a peer already deleted, like `flag`.
  private async threads(ids: string[], patch: ThreadPatch): Promise<void> {
    try {
      await updateThreads(this.ops, this.account, ids, patch);
    } catch (err) {
      if (!(err instanceof AppError && err.code === "not_found")) throw err;
    }
  }

  // Trash the given messages: whole threads when every live message of the
  // thread is included (so the cron's retention applies), else per-message
  // TRASH flags. Never both — the web's "restore" only clears thread.trashed.
  private async trash(entries: UidEntry[]): Promise<void> {
    this.requireWrite();
    const byThread = new Map<string, UidEntry[]>();
    for (const e of entries) {
      const list = byThread.get(e.msg.threadId) ?? [];
      list.push(e);
      byThread.set(e.msg.threadId, list);
    }
    const threadIds = [...byThread.keys()];
    const liveCounts = new Map<string, number>();
    for (const part of chunk(threadIds)) {
      const rows = await this.db
        .select({ threadId: message.threadId, c: sql<number>`count(*)` })
        .from(message)
        .where(and(inArray(message.threadId, part), LIVE_MSG))
        .groupBy(message.threadId);
      for (const r of rows) liveCounts.set(r.threadId, Number(r.c));
    }
    const wholeThreads: string[] = [];
    const flagOnly: string[] = [];
    for (const [tid, list] of byThread) {
      const liveHere = list.filter((e) => !(e.msg.flags & Flag.TRASH)).length;
      if (liveHere >= (liveCounts.get(tid) ?? 0)) wholeThreads.push(tid);
      else flagOnly.push(...list.map((e) => e.msg.id));
    }
    if (wholeThreads.length) {
      await this.threads(wholeThreads, { trashed: true });
    }
    const single = new Set(flagOnly);
    await this.flag(
      entries.filter((e) => single.has(e.msg.id)),
      { add: Flag.TRASH, remove: Flag.DELETED },
    );
    await this.flag(
      entries.filter((e) => !single.has(e.msg.id)),
      { remove: Flag.DELETED },
    );
  }

  // Bring messages back into the active views: clear per-message trash marks,
  // un-trash/un-spam their threads, and unfile them from any custom folder.
  // Out of Trash/Spam that is shared state (the caller required WRITE); from
  // anywhere else the messages were live in active threads already.
  private async restore(source: FolderRef, entries: UidEntry[]): Promise<void> {
    const threadIds = [...new Set(entries.map((e) => e.msg.threadId))];
    if (source.kind === "trash" || source.kind === "spam") {
      await this.flag(entries, { remove: Flag.TRASH | Flag.DELETED });
      await this.threads(threadIds, { trashed: false, spam: false });
    } else {
      await this.flag(entries, { remove: Flag.DELETED });
    }
    await unfileThreads(this.ops, this.account.userId, threadIds);
  }

  async moveMessages(source: FolderRef, entries: UidEntry[], target: FolderRef): Promise<void> {
    if (entries.length === 0) return;
    if (source.key === target.key) return;
    const threadIds = [...new Set(entries.map((e) => e.msg.threadId))];
    switch (target.kind) {
      case "trash":
        await this.trash(entries);
        break;
      case "spam": {
        this.requireWrite();
        await this.threads(threadIds, { spam: true });
        await this.flag(entries, { remove: Flag.TRASH | Flag.DELETED });
        break;
      }
      case "inbox":
      case "sent": {
        // A message's direction fixes which of the two it lands in; moving an
        // outbound message "to INBOX" just restores it (it reappears in Sent).
        if (source.kind === "inbox" || source.kind === "sent") {
          throw new AppError("bad_request", "Messages can't move between INBOX and Sent.");
        }
        if (source.kind === "trash" || source.kind === "spam") this.requireWrite();
        await this.restore(source, entries);
        break;
      }
      case "folder": {
        if (source.kind === "trash" || source.kind === "spam") this.requireWrite();
        await this.restore(source, entries);
        await fileThreads(this.ops, this.account.userId, target.folderId!, threadIds);
        break;
      }
    }
  }

  // EXPUNGE: \Deleted messages leave the folder. From the active folders that
  // means Trash; from Trash/Spam it's permanent.
  async expunge(ref: FolderRef, entries: UidEntry[]): Promise<void> {
    if (entries.length === 0) return;
    this.requireWrite();
    if (ref.kind === "trash" || ref.kind === "spam") {
      await deleteMessages(
        this.ops,
        this.account,
        entries.map((e) => e.msg.id),
      ).catch((err) => {
        if (!(err instanceof AppError && err.code === "not_found")) throw err;
      });
    } else {
      await this.trash(entries);
    }
  }

  // ─── APPEND ───────────────────────────────────────────────────────────────

  // Store a client-supplied message through the normal ingest pipeline and
  // place it per the target folder. Re-appending the very same bytes into a
  // folder that already shows them is a no-op (clients retry APPEND after
  // timeouts); a matching Message-ID alone is not — revised drafts keep theirs.
  async append(
    ref: FolderRef,
    raw: Uint8Array,
    flags: string[],
    date: Date | null,
  ): Promise<{ messageId: string; duplicate: boolean }> {
    this.requireWrite();
    // The session hands over the literal in a buffer of its own; only a view
    // into something larger needs copying out.
    const buf = (
      raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
        ? raw.buffer
        : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
    ) as ArrayBuffer;
    const parsed = await parseMime(buf);
    const dup = await this.sameMessage(ref, parsed.messageId, raw);
    if (dup) return { messageId: dup, duplicate: true };
    const own = this.account.address.toLowerCase();
    const from = (parsed.from?.address ?? "").trim().toLowerCase();
    const direction: "in" | "out" =
      ref.kind === "inbox" ? "in" : ref.kind === "sent" ? "out" : from === own ? "out" : "in";
    const headerDate = parsed.date ? new Date(parsed.date) : null;
    const when =
      date ?? (headerDate && !Number.isNaN(headerDate.getTime()) ? headerDate : new Date());
    let bits = flagBits(flags);
    if (direction === "out") bits |= Flag.SENT;
    if (ref.kind === "trash") bits |= Flag.TRASH;
    const result = await ingestRaw(this.env, this.db, {
      mailboxId: this.account.mailboxId,
      raw: buf,
      parsed,
      direction,
      deliveredTo: direction === "in" ? own : null,
      flags: bits,
      receivedAt: direction === "in" ? when : null,
      sentAt: direction === "out" ? when : null,
      spam: null,
    });
    if (ref.kind === "spam") {
      await updateThreads(this.ops, this.account, [result.threadId], { spam: true });
    } else if (ref.kind === "folder") {
      await fileThreads(this.ops, this.account.userId, ref.folderId!, [result.threadId]);
    }
    await broadcastToMailbox(this.env, this.db, this.account.mailboxId, {
      type: "mailbox_changed",
      mailboxId: this.account.mailboxId,
    });
    return { messageId: result.messageId, duplicate: false };
  }

  // A message in `ref` with this Message-ID (raw or normalized) whose stored
  // bytes are identical to `raw`.
  private async sameMessage(
    ref: FolderRef,
    messageIdHdr: string | undefined,
    raw: Uint8Array,
  ): Promise<string | null> {
    if (!messageIdHdr) return null;
    const ids = [...new Set([messageIdHdr, normalizeMessageId(messageIdHdr) ?? messageIdHdr])];
    const candidates = await this.db
      .select({ id: message.id, rawR2Key: message.rawR2Key })
      .from(message)
      .innerJoin(thread, eq(thread.id, message.threadId))
      .where(and(this.membershipFilter(ref), inArray(message.messageIdHdr, ids)))
      .limit(10);
    for (const c of candidates) {
      if (!c.rawR2Key) continue;
      const head = await this.env.BLOBS.head(c.rawR2Key);
      if (head?.size !== raw.byteLength) continue;
      const obj = await this.env.BLOBS.get(c.rawR2Key);
      if (!obj) continue;
      const stored = new Uint8Array(await obj.arrayBuffer());
      if (stored.every((b, i) => b === raw[i])) return c.id;
    }
    return null;
  }

  // Folders are the user's own: their other sessions and devices re-list.
  private async notify(): Promise<void> {
    await broadcastToUsers(this.env, [this.account.userId], {
      type: "mailbox_changed",
      mailboxId: this.account.mailboxId,
    });
  }
}

type StubFields = Pick<
  MessageRow,
  | "fromName"
  | "fromAddr"
  | "toAddrs"
  | "subject"
  | "messageIdHdr"
  | "receivedAt"
  | "sentAt"
  | "createdAt"
>;

function stubRaw(msg: StubFields, bodyText: string | null): Uint8Array {
  const lines = [
    `From: ${msg.fromName ? `${msg.fromName} <${msg.fromAddr}>` : msg.fromAddr}`,
    `To: ${msg.toAddrs.map((a) => a.address).join(", ")}`,
    `Subject: ${msg.subject}`,
    `Date: ${internalDate(msg).toUTCString()}`,
    ...(msg.messageIdHdr ? [`Message-ID: ${msg.messageIdHdr}`] : []),
    "Content-Type: text/plain; charset=utf-8",
    "",
    bodyText ?? "",
    "",
  ];
  return new TextEncoder().encode(lines.join("\r\n"));
}

const SIZE_BACKFILL_KEY = "rfc822_size_backfill";
const SIZE_BACKFILL_BATCH = 100;

// Measure what `raw()` serves for rows stored before rfc822_size existed, a
// bounded batch per cron tick, walking message ids with a cursor in
// system_config so no tick rescans what an earlier one measured.
export async function backfillRfc822Size(env: Env, db: DB): Promise<void> {
  const cursor = (await getConfig(db, SIZE_BACKFILL_KEY)) ?? "";
  if (cursor === "done") return;
  const rows = await db
    .select({
      id: message.id,
      rawR2Key: message.rawR2Key,
      plainR2Key: message.plainR2Key,
      fromName: message.fromName,
      fromAddr: message.fromAddr,
      toAddrs: message.toAddrs,
      subject: message.subject,
      messageIdHdr: message.messageIdHdr,
      receivedAt: message.receivedAt,
      sentAt: message.sentAt,
      createdAt: message.createdAt,
    })
    .from(message)
    .where(and(gt(message.id, cursor), isNull(message.rfc822Size)))
    .orderBy(asc(message.id))
    .limit(SIZE_BACKFILL_BATCH);
  const writes = [];
  for (const r of rows) {
    let served = await loadServedRaw(env, r);
    if (!served) {
      const [t] = await db
        .select({ bodyText: message.bodyText })
        .from(message)
        .where(eq(message.id, r.id));
      served = stubRaw(r, t?.bodyText ?? null);
    }
    writes.push(
      db
        .update(message)
        .set({ rfc822Size: served.length })
        .where(and(eq(message.id, r.id), isNull(message.rfc822Size))),
    );
  }
  const [first, ...rest] = writes;
  if (first) await db.batch([first, ...rest]);
  await setConfig(
    db,
    SIZE_BACKFILL_KEY,
    rows.length < SIZE_BACKFILL_BATCH ? "done" : rows[rows.length - 1]!.id,
  );
}

// Resolve a mailbox's full address for the account object / APPEND direction.
export async function mailboxAddress(db: DB, mailboxId: string): Promise<string | null> {
  const rows = await db
    .select({ localPart: mailbox.localPart, domainName: domain.name })
    .from(mailbox)
    .innerJoin(domain, eq(domain.id, mailbox.domainId))
    .where(eq(mailbox.id, mailboxId))
    .limit(1);
  const r = rows[0];
  return r ? `${r.localPart}@${r.domainName}` : null;
}
