import type { DB } from "@cfmail/db";
import {
  contactKey,
  domain,
  mailbox,
  mailboxAiUsage,
  mailboxInvite,
  mailboxMember,
  mailboxSpamUsage,
  message,
  reminder,
  thread,
  user,
} from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { grant, Perm } from "@cfmail/shared/permissions";
import type {
  ContactKeysDto,
  MailboxInviteCreatedDto,
  MailboxInvitesDto,
  MailboxListDto,
  MailboxMembersDto,
  MailboxSettingsDto,
  PgpKeyResultDto,
} from "@cfmail/shared/responses";
import {
  addContactKey,
  createMailbox,
  createMailboxInvite,
  grantMember,
  importPgpKey,
  normalizeMessageId,
  type PgpMode,
  updateMailboxSettings,
  verifyContactKey,
} from "@cfmail/shared/schemas";
import { and, eq, exists, inArray, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { getOrCreatePgpMasterKey } from "../config.ts";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { wrapUnique } from "../errors.ts";
import { materializeInvites } from "../invites.ts";
import { ingestRaw, MAX_EMAIL_BYTES } from "../mail/ingest.ts";
import { bodyForIndex, parseMime } from "../mail/mime.ts";
import {
  generateKeypair,
  importPrivateKey,
  type MailboxKeyMaterial,
  readPublicKeyInfo,
  wrapSecret,
} from "../mail/pgp.ts";
import { recountUnread, unreadByMailbox } from "../mail/thread-ops.ts";
import { authorizeMailboxCreate } from "../mailbox-access.ts";
import { markMailboxPurge } from "../mailbox-purge.ts";
import { requireUser } from "../middleware.ts";
import { mailboxNotDeletePending, requirePerm } from "../permissions.ts";
import { validate } from "./util.ts";

export function mailboxesRoutes() {
  // Suppress unused-import warning from tree-shaking of `or`.
  void or;
  const r = new Hono<AppBindings>()

    .use("*", requireUser)

    .get("/", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;

      // Invites for an already-signed-in user materialize here (login covers the
      // rest via the session hook) so a fresh grant shows up without re-login.
      await materializeInvites(db, u.id, u.email);

      // Owned + shared mailboxes in one pass: left-join membership for this user so
      // a row is owned (ownerUserId match) and/or shared (non-null perms). Owner
      // wins when both — it gets full perms regardless of any member grant.
      // service mailboxes are key-driven, never user-facing — keep them out.
      // Hide mailboxes being hard-deleted; empty-pending ones stay (shown empty).
      const rows = await db
        .select({
          id: mailbox.id,
          localPart: mailbox.localPart,
          displayName: mailbox.displayName,
          type: mailbox.type,
          expiresAt: mailbox.expiresAt,
          domainName: domain.name,
          pgpMode: mailbox.pgpMode,
          aiFeatures: mailbox.aiFeatures,
          excludeFromAll: mailbox.excludeFromAll,
          ownerUserId: mailbox.ownerUserId,
          perms: mailboxMember.perms,
        })
        .from(mailbox)
        .innerJoin(domain, eq(mailbox.domainId, domain.id))
        .leftJoin(
          mailboxMember,
          and(eq(mailboxMember.mailboxId, mailbox.id), eq(mailboxMember.userId, u.id)),
        )
        .where(
          and(
            or(eq(mailbox.ownerUserId, u.id), eq(mailboxMember.userId, u.id)),
            ne(mailbox.type, "service"),
            mailboxNotDeletePending,
          ),
        )
        .limit(1000);

      const all = rows.map((m) => {
        const isOwner = m.ownerUserId === u.id;
        return {
          id: m.id,
          address: `${m.localPart}@${m.domainName}`,
          displayName: m.displayName,
          type: m.type,
          expiresAt: m.expiresAt,
          pgpMode: m.pgpMode,
          aiFeatures: m.aiFeatures,
          excludeFromAll: m.excludeFromAll,
          role: isOwner ? ("owner" as const) : ("member" as const),
          perms: isOwner ? 7 : (m.perms ?? 0),
        };
      });

      // Unread badge per mailbox: active (non-trash/spam) threads with unread
      // inbound mail. `unreadCount > 0` already implies an unseen inbound message.
      // Threads the user filed into a custom folder are "moved away" and excluded.
      const unreadMap = await unreadByMailbox(
        db,
        u.id,
        all.map((m) => m.id),
      );

      return c.json({
        mailboxes: all.map((m) => ({
          ...m,
          expiresAt: m.expiresAt?.toISOString() ?? null,
          unread: unreadMap.get(m.id) ?? 0,
        })),
      } satisfies MailboxListDto);
    })

    .post("/", validate("json", createMailbox), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const body = c.req.valid("json");

      if (body.type === "service") {
        throw new HTTPException(400, {
          message: "Service mailboxes are created from the Admin page.",
        });
      }
      // Only /api/temp sets the expiry the cron reaps; a temp without one would
      // live forever, and an expiry on any other kind would bounce mail for good.
      if (body.type === "temp") {
        throw new HTTPException(400, { message: "Temporary mailboxes can't be created here." });
      }
      await authorizeMailboxCreate(db, u, body.domainId, body.type);

      const id = crypto.randomUUID();

      await wrapUnique(
        () =>
          db.insert(mailbox).values({
            id,
            domainId: body.domainId,
            localPart: body.localPart.toLowerCase(),
            displayName: body.displayName ?? null,
            type: body.type,
            ownerUserId: u.id,
            signature: body.signature ?? null,
            replyTo: body.replyTo ?? null,
          }),
        "That address is already in use.",
      );

      return c.json({ id }, 201);
    })

    .get("/:id/settings", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      await requirePerm(db, u.id, id, Perm.READ);
      return c.json(await loadSettings(db, id));
    })

    .patch("/:id/settings", validate("json", updateMailboxSettings), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      await requirePerm(db, u.id, id, Perm.MANAGE);

      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { type: true, pgpPublicKey: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });
      if (mb.type === "temp") {
        throw new HTTPException(400, { message: "Temporary mailboxes can't be edited." });
      }

      // Spam filter level + AI budget are admin-only (see /api/admin/mailboxes/:id/settings);
      // owners can edit identity fields but not the spam policy applied to their mailbox.
      const patch: Partial<{
        displayName: string | null;
        signature: string | null;
        replyTo: string | null;
        pgpMode: PgpMode;
        pgpAutoFetch: boolean;
        excludeFromAll: boolean;
      }> = {};
      if (body.displayName !== undefined) {
        patch.displayName = body.displayName?.trim() ? body.displayName.trim() : null;
      }
      if (body.signature !== undefined) {
        patch.signature = body.signature?.trim() ? body.signature : null;
      }
      if (body.replyTo !== undefined) {
        patch.replyTo = body.replyTo ? body.replyTo : null;
      }
      if (body.pgpMode !== undefined) {
        // Can't sign/encrypt without a keypair — make the owner add one first.
        if (body.pgpMode !== "off" && !mb.pgpPublicKey) {
          throw new HTTPException(400, { message: "Generate or import a PGP key first." });
        }
        patch.pgpMode = body.pgpMode;
      }
      if (body.pgpAutoFetch !== undefined) {
        patch.pgpAutoFetch = body.pgpAutoFetch;
      }
      if (body.excludeFromAll !== undefined) {
        patch.excludeFromAll = body.excludeFromAll;
      }
      if (Object.keys(patch).length > 0) {
        await db.update(mailbox).set(patch).where(eq(mailbox.id, id));
      }
      return c.json(await loadSettings(db, id));
    })

    // ─── Gateway PGP key management (owner, Perm.MANAGE) ──────────────────────

    // Generate a fresh keypair for the mailbox. Returns the fingerprint + public
    // key once; the private key never leaves the server (wrapped at rest).
    .post("/:id/pgp/generate", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      const mb = await loadPgpTarget(db, id);
      const addr = `${mb.localPart}@${mb.domainName}`;
      const km = await generateKeypair(mb.displayName ?? addr, addr);
      await storeKeypair(db, id, km);
      return c.json({
        fingerprint: km.fingerprint,
        publicKey: km.publicArmored,
      } satisfies PgpKeyResultDto);
    })

    // Import an existing armored private key. Re-wrapped under our own passphrase.
    .post("/:id/pgp/import", validate("json", importPgpKey), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      await loadPgpTarget(db, id);
      let km: Awaited<ReturnType<typeof importPrivateKey>>;
      try {
        km = await importPrivateKey(body.privateKey, body.passphrase);
      } catch {
        throw new HTTPException(400, {
          message: "That private key couldn't be imported. Check the key and its passphrase.",
        });
      }
      await storeKeypair(db, id, km);
      return c.json({
        fingerprint: km.fingerprint,
        publicKey: km.publicArmored,
      } satisfies PgpKeyResultDto);
    })

    // Remove the keypair and disable PGP.
    .delete("/:id/pgp", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      await db
        .update(mailbox)
        .set({
          pgpMode: "off",
          pgpPublicKey: null,
          pgpPrivateKeyWrapped: null,
          pgpPassphraseWrapped: null,
          pgpFingerprint: null,
        })
        .where(eq(mailbox.id, id));
      return c.json({ ok: true });
    })

    // ─── Contact (correspondent) public keys ──────────────────────────────────

    .get("/:id/contacts", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      await requirePerm(db, u.id, id, Perm.READ);
      const rows = await db.query.contactKey.findMany({
        where: eq(contactKey.mailboxId, id),
        columns: {
          id: true,
          email: true,
          fingerprint: true,
          source: true,
          verified: true,
          expiresAt: true,
          createdAt: true,
        },
      });
      return c.json({
        keys: rows.map((row) => ({
          id: row.id,
          email: row.email,
          fingerprint: row.fingerprint,
          source: row.source,
          verified: row.verified,
          expiresAt: row.expiresAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        })),
      } satisfies ContactKeysDto);
    })

    .post("/:id/contacts", validate("json", addContactKey), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      let info: Awaited<ReturnType<typeof readPublicKeyInfo>>;
      try {
        info = await readPublicKeyInfo(body.publicKey);
      } catch {
        throw new HTTPException(400, { message: "That public key couldn't be read." });
      }
      const email = (body.email ?? info.emails[0])?.toLowerCase();
      if (!email) {
        throw new HTTPException(400, { message: "The key has no email address. Enter one." });
      }
      // An owner pasting a key is an explicit trust decision — mark it verified.
      const expiresAt = info.expiresAt ? new Date(info.expiresAt) : null;
      await db
        .insert(contactKey)
        .values({
          id: crypto.randomUUID(),
          mailboxId: id,
          email,
          publicKey: info.publicArmored,
          fingerprint: info.fingerprint,
          source: "import",
          verified: true,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: [contactKey.mailboxId, contactKey.email],
          set: {
            publicKey: info.publicArmored,
            fingerprint: info.fingerprint,
            source: "import",
            verified: true,
            expiresAt,
          },
        });
      return c.json({ ok: true }, 201);
    })

    // Mark a contact key verified/unverified — the owner confirming a fingerprint
    // out-of-band. Lifts an auto-captured (tofu/wkd) key to fully trusted.
    .patch("/:id/contacts/:contactId", validate("json", verifyContactKey), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const contactId = c.req.param("contactId");
      const body = c.req.valid("json");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      await db
        .update(contactKey)
        .set({ verified: body.verified })
        .where(and(eq(contactKey.id, contactId), eq(contactKey.mailboxId, id)));
      return c.json({ ok: true });
    })

    .delete("/:id/contacts/:contactId", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const contactId = c.req.param("contactId");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      await db
        .delete(contactKey)
        .where(and(eq(contactKey.id, contactId), eq(contactKey.mailboxId, id)));
      return c.json({ ok: true });
    })

    // Import a single exported message (raw .eml bytes). The browser extracts
    // .eml/.mbox/.zip client-side and POSTs one message per request, which keeps
    // each call within Worker CPU/memory/body limits regardless of archive size.
    .post("/:id/import", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      await requirePerm(db, u.id, id, Perm.WRITE);

      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { id: true, localPart: true, domainId: true, type: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });
      if (mb.type === "service") {
        throw new HTTPException(400, { message: "Mail can't be imported into a service mailbox." });
      }

      const raw = await c.req.raw.arrayBuffer();
      if (!raw.byteLength) throw new HTTPException(400, { message: "The message is empty." });
      if (raw.byteLength > MAX_EMAIL_BYTES) {
        throw new HTTPException(413, {
          message: `This message is larger than the ${MAX_EMAIL_BYTES / 1024 / 1024} MB import limit.`,
        });
      }

      const parsed = await parseMime(raw);

      // Skip content-free fragments. An mbox split can emit stray separators or
      // truncated tails that parse into a message with no subject, no body, and no
      // attachments — importing those just litters the mailbox with blank rows.
      const isEmpty =
        !parsed.subject?.trim() &&
        !bodyForIndex(parsed.text, parsed.html).trim() &&
        !(parsed.attachments?.length ?? 0);
      if (isEmpty) return c.json({ skipped: true });

      // Dedup by Message-ID within this mailbox so re-importing is idempotent.
      // Rows from before ingest normalized the id still hold the raw header.
      if (parsed.messageId) {
        const ids = [
          ...new Set([parsed.messageId, normalizeMessageId(parsed.messageId) ?? parsed.messageId]),
        ];
        const dup = await db.query.message.findFirst({
          where: and(eq(message.mailboxId, id), inArray(message.messageIdHdr, ids)),
          columns: { id: true },
        });
        if (dup) return c.json({ duplicate: true });
      }

      const dom = await db.query.domain.findFirst({
        where: eq(domain.id, mb.domainId),
        columns: { name: true },
      });
      const ownAddr = dom ? `${mb.localPart}@${dom.name}`.toLowerCase() : "";
      const fromAddr = (parsed.from?.address ?? "").trim().toLowerCase();
      // Mail this mailbox sent is filed as outbound; everything else is inbound.
      const direction = fromAddr && fromAddr === ownAddr ? "out" : "in";

      const parsedDate = parsed.date ? new Date(parsed.date) : null;
      const when = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date();

      // Optional per-message state hints (e.g. a Proton export carries read/star
      // and folder placement in sidecar metadata). Absent for plain .eml/.mbox,
      // where mail defaults to read so it doesn't inflate badges.
      const seen = c.req.query("seen") !== "0";
      const starred = c.req.query("starred") === "1";
      const wantTrash = c.req.query("trashed") === "1";
      const wantSpam = c.req.query("spam") === "1" && !wantTrash;

      let flags = direction === "out" ? Flag.SENT : 0;
      if (seen) flags |= Flag.SEEN;
      if (starred) flags |= Flag.STARRED;

      const result = await ingestRaw(c.env, db, {
        mailboxId: id,
        raw,
        parsed,
        direction,
        deliveredTo: direction === "in" ? ownAddr || null : null,
        flags,
        receivedAt: direction === "in" ? when : null,
        sentAt: direction === "out" ? when : null,
        spam: null,
      });

      // A deleted message is trashed on its own, not its thread: it often joins a
      // conversation whose other messages are live. Retention counts from now, not
      // from its (often years-old) Date header. Spam is thread-wide, so it only
      // files a thread this message started.
      if (wantTrash) {
        await db
          .update(message)
          .set({ flags: sql`${message.flags} | ${Flag.TRASH}`, trashedAt: new Date() })
          .where(eq(message.id, result.messageId));
        await recountUnread(db, [result.threadId]);
      } else if (wantSpam && result.isNewThread) {
        await db.update(thread).set({ spam: true }).where(eq(thread.id, result.threadId));
      }

      return c.json({ messageId: result.messageId, threadId: result.threadId, duplicate: false });
    })

    .delete("/:id", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { ownerUserId: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });
      if (mb.ownerUserId !== u.id)
        throw new HTTPException(403, { message: "Only the mailbox owner can do that." });
      // Mark for background purge; the cron drains threads/blobs, then drops the
      // row. The mailbox reads as gone immediately (mailboxNotDeletePending).
      await markMailboxPurge(db, id, "delete");
      return c.body(null, 204);
    })

    .get("/:id/members", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { ownerUserId: true },
      });
      const rows = await db
        .select({
          userId: mailboxMember.userId,
          perms: mailboxMember.perms,
          email: user.email,
          name: user.name,
        })
        .from(mailboxMember)
        .innerJoin(user, eq(user.id, mailboxMember.userId))
        .where(eq(mailboxMember.mailboxId, id));
      return c.json({
        ownerUserId: mb?.ownerUserId ?? null,
        members: rows,
      } satisfies MailboxMembersDto);
    })

    .post("/:id/members", validate("json", grantMember), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { type: true, ownerUserId: true },
      });
      if (mb?.type !== "group") {
        throw new HTTPException(400, { message: "Only group mailboxes can be shared." });
      }

      let perms = 0;
      if (body.read) perms = grant(perms, Perm.READ);
      if (body.write) perms = grant(perms, Perm.WRITE);
      if (body.manage) perms = grant(perms, Perm.MANAGE);
      if (!perms) {
        throw new HTTPException(400, {
          message: "Pick at least one permission. To take all access away, remove the member.",
        });
      }

      const found = await db.query.user.findFirst({
        where: eq(user.id, body.userId),
        columns: { id: true },
      });
      if (!found) throw new HTTPException(404, { message: "That user doesn't exist." });
      if (found.id === mb.ownerUserId) {
        throw new HTTPException(400, { message: "The owner already has full access." });
      }

      await db
        .insert(mailboxMember)
        .values({ mailboxId: id, userId: found.id, perms })
        .onConflictDoUpdate({
          target: [mailboxMember.mailboxId, mailboxMember.userId],
          set: { perms },
        });
      return c.json({ ok: true, userId: found.id });
    })

    // An existing account is granted at once; anyone else gets an invite that
    // materializes when their account signs in. Never creates an account or sends
    // mail, and never touches an existing membership: that is the member routes' job.
    .post("/:id/invites", validate("json", createMailboxInvite), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { type: true, ownerUserId: true },
      });
      if (mb?.type !== "group") {
        throw new HTTPException(400, { message: "Only group mailboxes can be shared." });
      }

      let perms = 0;
      if (body.read) perms = grant(perms, Perm.READ);
      if (body.write) perms = grant(perms, Perm.WRITE);
      if (body.manage) perms = grant(perms, Perm.MANAGE);
      if (!perms) throw new HTTPException(400, { message: "Pick at least one permission." });

      const found = await db.query.user.findFirst({
        where: sql`lower(${user.email}) = ${body.email}`,
        columns: { id: true, email: true, name: true },
      });
      if (found?.id === mb.ownerUserId) {
        throw new HTTPException(400, { message: "The owner already has full access." });
      }
      if (found?.id === u.id) {
        throw new HTTPException(400, { message: "You can't invite yourself." });
      }

      if (found) {
        await wrapUnique(
          () =>
            db.batch([
              db.insert(mailboxMember).values({ mailboxId: id, userId: found.id, perms }),
              db
                .delete(mailboxInvite)
                .where(and(eq(mailboxInvite.mailboxId, id), eq(mailboxInvite.email, body.email))),
            ]),
          "That person is already a member of this mailbox. Change their permissions in the member list.",
        );
        return c.json({
          status: "member",
          member: { userId: found.id, perms, email: found.email, name: found.name },
        } satisfies MailboxInviteCreatedDto);
      }

      const [inv] = await db
        .insert(mailboxInvite)
        .values({
          id: crypto.randomUUID(),
          mailboxId: id,
          email: body.email,
          perms,
          invitedByUserId: u.id,
        })
        .onConflictDoUpdate({
          target: [mailboxInvite.mailboxId, mailboxInvite.email],
          set: { perms, invitedByUserId: u.id },
        })
        .returning({
          id: mailboxInvite.id,
          email: mailboxInvite.email,
          perms: mailboxInvite.perms,
          createdAt: mailboxInvite.createdAt,
        });
      return c.json({
        status: "invited",
        invite: { ...inv!, createdAt: inv!.createdAt.toISOString() },
      } satisfies MailboxInviteCreatedDto);
    })

    .get("/:id/invites", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      const rows = await db
        .select({
          id: mailboxInvite.id,
          email: mailboxInvite.email,
          perms: mailboxInvite.perms,
          createdAt: mailboxInvite.createdAt,
        })
        .from(mailboxInvite)
        .where(eq(mailboxInvite.mailboxId, id));
      return c.json({
        invites: rows.map((inv) => ({ ...inv, createdAt: inv.createdAt.toISOString() })),
      } satisfies MailboxInvitesDto);
    })

    .delete("/:id/invites/:inviteId", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const inviteId = c.req.param("inviteId");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      await db
        .delete(mailboxInvite)
        .where(and(eq(mailboxInvite.id, inviteId), eq(mailboxInvite.mailboxId, id)));
      return c.body(null, 204);
    })

    .delete("/:id/members/:userId", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const uid = c.req.param("userId");
      await requirePerm(db, u.id, id, Perm.MANAGE);
      const membership = and(eq(mailboxMember.mailboxId, id), eq(mailboxMember.userId, uid));
      // Reminders go only with a membership this removes, never the owner's or
      // a non-member's.
      await db.batch([
        db
          .delete(reminder)
          .where(
            and(
              eq(reminder.mailboxId, id),
              eq(reminder.userId, uid),
              eq(reminder.status, "pending"),
              exists(db.select({ one: sql`1` }).from(mailboxMember).where(membership)),
            ),
          ),
        db.delete(mailboxMember).where(membership),
      ]);
      return c.body(null, 204);
    });

  return r;
}

// Load a mailbox for PGP key ops and resolve its full address. Rejects temp
// mailboxes (no durable identity to bind a key to).
// The settings document both GET and PATCH answer with.
async function loadSettings(db: DB, id: string): Promise<MailboxSettingsDto> {
  const mb = await db.query.mailbox.findFirst({
    where: eq(mailbox.id, id),
    columns: {
      id: true,
      displayName: true,
      signature: true,
      replyTo: true,
      type: true,
      spamFilter: true,
      spamAiTokenCap: true,
      aiFeatures: true,
      aiTokenCap: true,
      pgpMode: true,
      pgpFingerprint: true,
      pgpPublicKey: true,
      pgpAutoFetch: true,
      excludeFromAll: true,
    },
  });
  if (!mb) throw new HTTPException(404, { message: "Not found." });
  const [usage, aiUsage] = await Promise.all([
    db.query.mailboxSpamUsage.findFirst({
      where: eq(mailboxSpamUsage.mailboxId, id),
      columns: { period: true, calls: true, tokensIn: true, tokensOut: true },
    }),
    db.query.mailboxAiUsage.findFirst({
      where: eq(mailboxAiUsage.mailboxId, id),
      columns: { period: true, calls: true, tokensIn: true, tokensOut: true },
    }),
  ]);
  return {
    id: mb.id,
    type: mb.type,
    displayName: mb.displayName,
    signature: mb.signature,
    replyTo: mb.replyTo,
    spamFilter: mb.spamFilter,
    spamAiTokenCap: mb.spamAiTokenCap,
    spamUsage: usage
      ? {
          period: usage.period,
          calls: usage.calls,
          tokens: usage.tokensIn + usage.tokensOut,
        }
      : null,
    aiFeatures: mb.aiFeatures,
    aiTokenCap: mb.aiTokenCap,
    aiUsage: aiUsage
      ? {
          period: aiUsage.period,
          calls: aiUsage.calls,
          tokens: aiUsage.tokensIn + aiUsage.tokensOut,
        }
      : null,
    pgpMode: mb.pgpMode,
    pgpFingerprint: mb.pgpFingerprint,
    pgpPublicKey: mb.pgpPublicKey,
    pgpConfigured: Boolean(mb.pgpPublicKey),
    pgpAutoFetch: mb.pgpAutoFetch,
    excludeFromAll: mb.excludeFromAll,
  };
}

async function loadPgpTarget(db: DB, id: string) {
  const mb = await db.query.mailbox.findFirst({
    where: eq(mailbox.id, id),
    columns: { id: true, localPart: true, domainId: true, displayName: true, type: true },
  });
  if (!mb) throw new HTTPException(404, { message: "Not found." });
  if (mb.type === "temp") {
    throw new HTTPException(400, { message: "Temporary mailboxes can't use PGP." });
  }
  const dom = await db.query.domain.findFirst({
    where: eq(domain.id, mb.domainId),
    columns: { name: true },
  });
  if (!dom) throw new HTTPException(500, { message: "This mailbox's domain no longer exists." });
  return { ...mb, domainName: dom.name };
}

// Wrap the private key + passphrase under the master key and persist. The public
// key + fingerprint are stored in the clear (they're public).
async function storeKeypair(db: DB, id: string, km: MailboxKeyMaterial): Promise<void> {
  const masterKey = await getOrCreatePgpMasterKey(db);
  const [privateKeyWrapped, passphraseWrapped] = await Promise.all([
    wrapSecret(masterKey, km.privateArmored),
    wrapSecret(masterKey, km.passphrase),
  ]);
  await db
    .update(mailbox)
    .set({
      pgpPublicKey: km.publicArmored,
      pgpPrivateKeyWrapped: privateKeyWrapped,
      pgpPassphraseWrapped: passphraseWrapped,
      pgpFingerprint: km.fingerprint,
    })
    .where(eq(mailbox.id, id));
}
