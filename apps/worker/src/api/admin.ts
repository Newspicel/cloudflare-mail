import {
  domain,
  mailbox,
  mailboxAiUsage,
  mailboxMember,
  mailboxSpamUsage,
  message,
  redirect,
  systemConfig,
  user,
} from "@cfmail/db/schema";
import type { ApnsConfigDto } from "@cfmail/shared/responses";
import {
  adminCreateMailbox,
  adminDeleteMailbox,
  createRedirect,
  createServiceMailbox,
  migrateMailbox,
  setApnsConfig,
  updateMailboxSettings,
  updateRedirect,
  updateServiceMailbox,
} from "@cfmail/shared/schemas";
import { aliasedTable, and, asc, count, desc, eq, inArray, max, ne } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { APNS_CONFIG_KEY, type ApnsConfig, getApnsConfig, setConfig } from "../config.ts";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { wrapUnique } from "../errors.ts";
import { randomToken } from "../lib/encoding.ts";
import { APNS_TOKEN_KEY, importApnsKey } from "../mail/apns.ts";
import { authorizeMailboxCreate } from "../mailbox-access.ts";
import { markMailboxPurge } from "../mailbox-purge.ts";
import { requireAdmin, requireUser } from "../middleware.ts";
import { mailboxNotDeletePending } from "../permissions.ts";
import { sha256Hex } from "./svc.ts";
import { buildPatch, validate } from "./util.ts";

// Admin-only mailbox & redirect management. Mounted at /api/admin.
export function adminRoutes() {
  const r = new Hono<AppBindings>()
    .use("*", requireUser, requireAdmin)

    // ─── Mailboxes ────────────────────────────────────────────────────────────

    .get("/mailboxes", async (c) => {
      const db = dbFromCtx(c);
      const rows = await db
        .select({
          id: mailbox.id,
          localPart: mailbox.localPart,
          displayName: mailbox.displayName,
          type: mailbox.type,
          domainName: domain.name,
          expiresAt: mailbox.expiresAt,
          createdAt: mailbox.createdAt,
          ownerUserId: mailbox.ownerUserId,
          ownerEmail: user.email,
          ownerName: user.name,
        })
        .from(mailbox)
        .innerJoin(domain, eq(mailbox.domainId, domain.id))
        .innerJoin(user, eq(mailbox.ownerUserId, user.id))
        // service mailboxes have their own section (GET /service); a mailbox being
        // hard-deleted in the background is already gone from the admin's view.
        .where(and(ne(mailbox.type, "service"), mailboxNotDeletePending))
        .orderBy(asc(domain.name), asc(mailbox.localPart))
        .limit(1000);
      return c.json({
        mailboxes: rows.map((m) => ({
          id: m.id,
          address: `${m.localPart}@${m.domainName}`,
          displayName: m.displayName,
          type: m.type,
          expiresAt: m.expiresAt,
          createdAt: m.createdAt,
          ownerUserId: m.ownerUserId,
          ownerEmail: m.ownerEmail,
          ownerName: m.ownerName,
        })),
      });
    })

    .post("/mailboxes", validate("json", adminCreateMailbox), async (c) => {
      const db = dbFromCtx(c);
      const me = c.get("user")!;
      const body = c.req.valid("json");
      if (body.type === "temp") {
        throw new HTTPException(400, { message: "Temporary mailboxes are created separately." });
      }
      if (body.type === "service") {
        throw new HTTPException(400, {
          message: "Service mailboxes are created in their own section.",
        });
      }

      const owner = await db.query.user.findFirst({
        where: eq(user.id, body.ownerUserId),
        columns: { id: true },
      });
      if (!owner) throw new HTTPException(400, { message: "That owner doesn't exist." });

      // Admin bypasses the per-user grant; domain.allowedKinds is still enforced.
      await authorizeMailboxCreate(db, me, body.domainId, body.type);

      const id = crypto.randomUUID();
      await wrapUnique(
        () =>
          db.insert(mailbox).values({
            id,
            domainId: body.domainId,
            localPart: body.localPart.toLowerCase(),
            displayName: body.displayName ?? null,
            type: body.type,
            ownerUserId: body.ownerUserId,
          }),
        "That address is already in use.",
      );
      return c.json({ id }, 201);
    })

    .patch("/mailboxes/:id", validate("json", migrateMailbox), async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const body = c.req.valid("json");

      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { id: true, type: true, ownerUserId: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });
      if (mb.type === "temp")
        throw new HTTPException(400, {
          message: "Temporary mailboxes can't change owner or type.",
        });

      const patch: { ownerUserId?: string; type?: "personal" | "group" } = {};

      if (body.ownerUserId !== undefined && body.ownerUserId !== mb.ownerUserId) {
        const owner = await db.query.user.findFirst({
          where: eq(user.id, body.ownerUserId),
          columns: { id: true },
        });
        if (!owner) throw new HTTPException(400, { message: "That owner doesn't exist." });
        patch.ownerUserId = body.ownerUserId;
      }

      if (body.type !== undefined && body.type !== mb.type) {
        // Only the personal⇄group pair is interchangeable; service is key-driven.
        if (mb.type === "service")
          throw new HTTPException(400, { message: "Service mailboxes can't change type." });
        patch.type = body.type;
      }

      if (patch.ownerUserId === undefined && patch.type === undefined) return c.json({ ok: true });

      // A personal mailbox is single-owner — shed shared members on the way down.
      if (patch.type === "personal")
        await db.delete(mailboxMember).where(eq(mailboxMember.mailboxId, id));

      await db.update(mailbox).set(patch).where(eq(mailbox.id, id));
      return c.json({ ok: true });
    })

    // Full per-mailbox settings, for any mailbox. Mirrors the owner-facing
    // /api/mailboxes/:id/settings but admin-only — the spam filter level is an
    // admin decision (see PATCH below), so it lives here rather than there.
    .get("/mailboxes/:id/settings", async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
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
        },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });
      const usage = await db.query.mailboxSpamUsage.findFirst({
        where: eq(mailboxSpamUsage.mailboxId, id),
        columns: { period: true, calls: true, tokensIn: true, tokensOut: true },
      });
      const aiUsage = await db.query.mailboxAiUsage.findFirst({
        where: eq(mailboxAiUsage.mailboxId, id),
        columns: { period: true, calls: true, tokensIn: true, tokensOut: true },
      });
      return c.json({
        id: mb.id,
        type: mb.type,
        displayName: mb.displayName,
        signature: mb.signature,
        replyTo: mb.replyTo,
        spamFilter: mb.spamFilter,
        spamAiTokenCap: mb.spamAiTokenCap,
        spamUsage: usage
          ? { period: usage.period, calls: usage.calls, tokens: usage.tokensIn + usage.tokensOut }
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
      });
    })

    .patch("/mailboxes/:id/settings", validate("json", updateMailboxSettings), async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const body = c.req.valid("json");

      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { type: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });
      if (mb.type === "temp")
        throw new HTTPException(400, { message: "Temporary mailboxes can't be edited." });

      const patch = buildPatch<typeof mailbox.$inferInsert>(body, {
        displayName: (v: string | null) => (v?.trim() ? v.trim() : null),
        signature: (v: string | null) => (v?.trim() ? v : null),
        replyTo: (v: string | null) => (v ? v : null),
        spamFilter: true,
        spamAiTokenCap: true,
        aiFeatures: true,
        aiTokenCap: true,
      });
      if (Object.keys(patch).length === 0) return c.json({ ok: true });

      await db.update(mailbox).set(patch).where(eq(mailbox.id, id));
      return c.json({ ok: true });
    })

    .delete("/mailboxes/:id", validate("json", adminDeleteMailbox), async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const body = c.req.valid("json");

      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { id: true, domainId: true, localPart: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });

      let target: { id: string; type: string } | undefined;
      if (body.redirectToMailboxId) {
        if (body.redirectToMailboxId === id) {
          throw new HTTPException(400, { message: "A mailbox can't redirect to itself." });
        }
        target = await db.query.mailbox.findFirst({
          where: eq(mailbox.id, body.redirectToMailboxId),
          columns: { id: true, type: true },
        });
        if (!target)
          throw new HTTPException(400, { message: "The redirect target doesn't exist." });
        if (target.type === "service") {
          throw new HTTPException(400, { message: "Service mailboxes can't receive mail." });
        }
      }

      // The redirect can claim the address immediately: receive routing skips a
      // delete-pending mailbox (mailboxNotDeletePending), so its inbound resolves
      // to the target while the cron drains the old threads in the background.
      if (target) {
        await db
          .insert(redirect)
          .values({
            id: crypto.randomUUID(),
            domainId: mb.domainId,
            localPart: mb.localPart,
            targetMailboxId: target.id,
          })
          .onConflictDoUpdate({
            target: [redirect.domainId, redirect.localPart],
            set: { targetMailboxId: target.id },
          });
      }
      // Mark for background purge; the cron drains the threads, then drops the row.
      await markMailboxPurge(db, id, "delete");
      return c.body(null, 204);
    })

    .post("/mailboxes/:id/empty", async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");

      const mb = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, id),
        columns: { id: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });

      // Mark for background purge: the cron drains the threads (the mailbox stays).
      // Its older threads read as gone immediately (resolveAccess sets `purgeCutoff`).
      await markMailboxPurge(db, id, "empty");
      return c.body(null, 204);
    })

    // ─── Service mailboxes ──────────────────────────────────────────────────────
    // Key-driven, no owner/members. The key is shown once on create/rotate and
    // only its SHA-256 hash is stored.

    .get("/service", async (c) => {
      const db = dbFromCtx(c);
      const rows = await db
        .select({
          id: mailbox.id,
          localPart: mailbox.localPart,
          displayName: mailbox.displayName,
          domainName: domain.name,
          mode: mailbox.serviceMode,
          keyHash: mailbox.serviceKeyHash,
          createdAt: mailbox.createdAt,
        })
        .from(mailbox)
        .innerJoin(domain, eq(mailbox.domainId, domain.id))
        .where(and(eq(mailbox.type, "service"), mailboxNotDeletePending))
        .orderBy(asc(domain.name), asc(mailbox.localPart))
        .limit(1000);

      const ids = rows.map((row) => row.id);
      const stats = ids.length
        ? await db
            .select({
              mailboxId: message.mailboxId,
              c: count(),
              last: max(message.createdAt),
            })
            .from(message)
            .where(inArray(message.mailboxId, ids))
            .groupBy(message.mailboxId)
        : [];
      const statMap = new Map(stats.map((s) => [s.mailboxId, s]));

      return c.json({
        services: rows.map((row) => ({
          id: row.id,
          address: `${row.localPart}@${row.domainName}`,
          displayName: row.displayName,
          mode: row.mode,
          hasKey: Boolean(row.keyHash),
          messageCount: statMap.get(row.id)?.c ?? 0,
          lastMessageAt: statMap.get(row.id)?.last ?? null,
          createdAt: row.createdAt,
        })),
      });
    })

    .post("/service", validate("json", createServiceMailbox), async (c) => {
      const db = dbFromCtx(c);
      const me = c.get("user")!;
      const body = c.req.valid("json");

      // Admin bypasses the per-user grant; domain.allowedKinds is still enforced.
      await authorizeMailboxCreate(db, me, body.domainId, "service");

      const id = crypto.randomUUID();
      const key = randomToken(32);
      const keyHash = await sha256Hex(key);
      await wrapUnique(
        () =>
          db.insert(mailbox).values({
            id,
            domainId: body.domainId,
            localPart: body.localPart.toLowerCase(),
            displayName: body.displayName ?? null,
            type: "service",
            ownerUserId: me.id,
            serviceMode: body.mode,
            serviceKeyHash: keyHash,
            spamFilter: "off",
          }),
        "That address is already in use.",
      );
      return c.json({ id, key }, 201);
    })

    .post("/service/:id/rotate", async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const mb = await db.query.mailbox.findFirst({
        where: and(eq(mailbox.id, id), eq(mailbox.type, "service")),
        columns: { id: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });
      const key = randomToken(32);
      await db
        .update(mailbox)
        .set({ serviceKeyHash: await sha256Hex(key) })
        .where(eq(mailbox.id, id));
      return c.json({ key });
    })

    .patch("/service/:id", validate("json", updateServiceMailbox), async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const body = c.req.valid("json");
      const mb = await db.query.mailbox.findFirst({
        where: and(eq(mailbox.id, id), eq(mailbox.type, "service")),
        columns: { id: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });

      const patch = buildPatch<typeof mailbox.$inferInsert>(body, {
        displayName: (v: string | null) => (v?.trim() ? v.trim() : null),
        mode: { to: "serviceMode" },
      });
      if (Object.keys(patch).length === 0) return c.json({ ok: true });

      await db.update(mailbox).set(patch).where(eq(mailbox.id, id));
      return c.json({ ok: true });
    })

    .delete("/service/:id", async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const mb = await db.query.mailbox.findFirst({
        where: and(eq(mailbox.id, id), eq(mailbox.type, "service")),
        columns: { id: true },
      });
      if (!mb) throw new HTTPException(404, { message: "Not found." });
      // Same background purge as regular mailboxes — the cron drains and drops it.
      await markMailboxPurge(db, id, "delete");
      return c.body(null, 204);
    })

    // ─── Redirects ────────────────────────────────────────────────────────────

    .get("/redirects", async (c) => {
      const db = dbFromCtx(c);
      const targetMb = aliasedTable(mailbox, "target_mb");
      const targetDom = aliasedTable(domain, "target_dom");
      const rows = await db
        .select({
          id: redirect.id,
          localPart: redirect.localPart,
          domainName: domain.name,
          createdAt: redirect.createdAt,
          targetMailboxId: redirect.targetMailboxId,
          targetLocalPart: targetMb.localPart,
          targetDomainName: targetDom.name,
        })
        .from(redirect)
        .innerJoin(domain, eq(redirect.domainId, domain.id))
        .innerJoin(targetMb, eq(redirect.targetMailboxId, targetMb.id))
        .innerJoin(targetDom, eq(targetMb.domainId, targetDom.id))
        .orderBy(desc(redirect.createdAt))
        .limit(1000);
      return c.json({
        redirects: rows.map((row) => ({
          id: row.id,
          address: `${row.localPart}@${row.domainName}`,
          targetMailboxId: row.targetMailboxId,
          targetAddress: `${row.targetLocalPart}@${row.targetDomainName}`,
          createdAt: row.createdAt,
        })),
      });
    })

    .post("/redirects", validate("json", createRedirect), async (c) => {
      const db = dbFromCtx(c);
      const body = c.req.valid("json");
      const localPart = body.localPart.toLowerCase();

      const target = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, body.targetMailboxId),
        columns: { id: true, type: true },
      });
      if (!target) throw new HTTPException(400, { message: "The redirect target doesn't exist." });
      if (target.type === "service") {
        throw new HTTPException(400, { message: "Service mailboxes can't receive mail." });
      }

      // A real mailbox at this address always wins in receive.ts — refuse to
      // create a redirect that can never fire. A delete-pending mailbox no longer
      // wins (receive skips it), so it doesn't block the redirect.
      const clash = await db.query.mailbox.findFirst({
        where: and(
          eq(mailbox.domainId, body.domainId),
          eq(mailbox.localPart, localPart),
          mailboxNotDeletePending,
        ),
        columns: { id: true },
      });
      if (clash) throw new HTTPException(409, { message: "A mailbox already uses this address." });

      const id = crypto.randomUUID();
      await db
        .insert(redirect)
        .values({ id, domainId: body.domainId, localPart, targetMailboxId: body.targetMailboxId })
        .onConflictDoUpdate({
          target: [redirect.domainId, redirect.localPart],
          set: { targetMailboxId: body.targetMailboxId },
        });
      return c.json({ ok: true }, 201);
    })

    .patch("/redirects/:id", validate("json", updateRedirect), async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const body = c.req.valid("json");

      const target = await db.query.mailbox.findFirst({
        where: eq(mailbox.id, body.targetMailboxId),
        columns: { id: true, type: true },
      });
      if (!target) throw new HTTPException(400, { message: "The redirect target doesn't exist." });
      if (target.type === "service") {
        throw new HTTPException(400, { message: "Service mailboxes can't receive mail." });
      }

      const res = await db
        .update(redirect)
        .set({ targetMailboxId: target.id })
        .where(eq(redirect.id, id));
      if (res.meta.changes === 0) throw new HTTPException(404, { message: "Not found." });
      return c.json({ ok: true });
    })

    .delete("/redirects/:id", async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const res = await db.delete(redirect).where(eq(redirect.id, id));
      if (res.meta.changes === 0) throw new HTTPException(404, { message: "Not found." });
      return c.body(null, 204);
    })

    // ─── APNs (iOS push) ──────────────────────────────────────────────────────
    // The signing key is write-only: no route ever returns it.

    .get("/apns", async (c) => c.json(apnsStatus(await getApnsConfig(dbFromCtx(c)))))

    .put("/apns", validate("json", setApnsConfig), async (c) => {
      const db = dbFromCtx(c);
      const body = c.req.valid("json");
      try {
        await importApnsKey(body.keyP8);
      } catch {
        throw new HTTPException(400, { message: "That file isn't an APNs signing key (.p8)." });
      }
      // The stored provider token was signed with the old key.
      await setConfig(db, APNS_CONFIG_KEY, JSON.stringify(body));
      await db.delete(systemConfig).where(eq(systemConfig.key, APNS_TOKEN_KEY));
      return c.json(apnsStatus(body));
    })

    .delete("/apns", async (c) => {
      await dbFromCtx(c)
        .delete(systemConfig)
        .where(inArray(systemConfig.key, [APNS_CONFIG_KEY, APNS_TOKEN_KEY]));
      return c.body(null, 204);
    });

  return r;
}

function apnsStatus(cfg: ApnsConfig | null): ApnsConfigDto {
  return {
    configured: cfg !== null,
    keyId: cfg?.keyId ?? null,
    teamId: cfg?.teamId ?? null,
    bundleId: cfg?.bundleId ?? null,
  };
}
