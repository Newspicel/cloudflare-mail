import {
  domain,
  domainGrant,
  mailbox,
  pushDevice,
  pushSubscription,
  session,
  user,
  userInvite,
} from "@cfmail/db/schema";
import {
  acceptInvite,
  adminCreateUser,
  adminUpdateUser,
  createUserInvite,
  upsertDomainGrant,
} from "@cfmail/shared/schemas";
import { and, asc, eq, ne } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { getConfig } from "../config.ts";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { randomToken } from "../lib/encoding.ts";
import { sendMail } from "../mail/notify.ts";
import { requireAdmin, requireUser } from "../middleware.ts";
import { clientIp, enforceRateLimit } from "../rate-limit.ts";
import { createUserWithPassword } from "./bootstrap.ts";
import { refuseWhileMailboxes, validate } from "./util.ts";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function usersRoutes() {
  const r = new Hono<AppBindings>()

    // Public invite acceptance — token-gated, no session required.
    .post("/invites/accept", validate("json", acceptInvite), async (c) => {
      const db = dbFromCtx(c);
      const body = c.req.valid("json");

      // Unauthenticated + creates accounts — throttle token guessing per IP.
      await enforceRateLimit(db, "invite-accept", clientIp(c.req.raw.headers), 10, 60_000);

      const inv = await db.query.userInvite.findFirst({
        where: eq(userInvite.token, body.token),
      });
      if (!inv) throw new HTTPException(404, { message: "This invite doesn't exist." });
      if (inv.usedAt)
        throw new HTTPException(410, { message: "This invite has already been used." });
      if (inv.expiresAt.getTime() < Date.now()) {
        throw new HTTPException(410, { message: "This invite has expired." });
      }

      await createUserWithPassword(db, {
        email: inv.email,
        name: body.name,
        password: body.password,
        role: inv.role,
      });
      await db.update(userInvite).set({ usedAt: new Date() }).where(eq(userInvite.id, inv.id));

      return c.json({ ok: true });
    })

    // Look up an invite by token without consuming it — for the accept page.
    .get("/invites/by-token/:token", async (c) => {
      const db = dbFromCtx(c);
      const token = c.req.param("token");
      const inv = await db.query.userInvite.findFirst({
        where: eq(userInvite.token, token),
        columns: { email: true, role: true, usedAt: true, expiresAt: true },
      });
      if (!inv) throw new HTTPException(404, { message: "This invite doesn't exist." });
      return c.json({
        email: inv.email,
        role: inv.role,
        used: !!inv.usedAt,
        expired: inv.expiresAt.getTime() < Date.now(),
      });
    })

    // Minimal user directory for member selection — any signed-in user, no admin.
    // Used by the group-mailbox members panel to pick existing accounts.
    .get("/directory", requireUser, async (c) => {
      const db = dbFromCtx(c);
      const rows = await db
        .select({ id: user.id, email: user.email, name: user.name })
        .from(user)
        .where(eq(user.banned, false))
        .orderBy(asc(user.email))
        .limit(1000);
      return c.json({ users: rows });
    })

    // Everything below requires admin.
    .use("*", requireUser, requireAdmin)

    .get("/", async (c) => {
      const db = dbFromCtx(c);
      const rows = await db
        .select({
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          banned: user.banned,
          createdAt: user.createdAt,
        })
        .from(user)
        .orderBy(asc(user.createdAt))
        .limit(1000);
      return c.json({ users: rows });
    })

    .post("/", validate("json", adminCreateUser), async (c) => {
      const db = dbFromCtx(c);
      const body = c.req.valid("json");
      const created = await createUserWithPassword(db, {
        email: body.email,
        name: body.name,
        password: body.password,
        role: body.role,
      });
      return c.json({ id: created.id }, 201);
    })

    .patch("/:id", validate("json", adminUpdateUser), async (c) => {
      const db = dbFromCtx(c);
      const me = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");

      if (id === me.id && body.role && body.role !== "admin") {
        throw new HTTPException(400, { message: "You can't demote yourself." });
      }
      if (id === me.id && body.banned) {
        throw new HTTPException(400, { message: "You can't ban yourself." });
      }

      const patch: Partial<{ role: "admin" | "user"; banned: boolean; banExpires: Date | null }> =
        {};
      if (body.role !== undefined) patch.role = body.role;
      // This ban has no expiry; a stale one left by an earlier ban would void it.
      if (body.banned !== undefined) {
        patch.banned = body.banned;
        patch.banExpires = null;
      }
      if (Object.keys(patch).length === 0) return c.json({ ok: true });

      // Better Auth only checks a ban when a session is created, so end the live
      // ones with it (the cookie cache may serve one for up to a minute more),
      // and unbind their devices so no push reaches them either.
      const update = db.update(user).set(patch).where(eq(user.id, id));
      const [res] = body.banned
        ? await db.batch([
            update,
            db.delete(session).where(eq(session.userId, id)),
            db.delete(pushDevice).where(eq(pushDevice.userId, id)),
            db.delete(pushSubscription).where(eq(pushSubscription.userId, id)),
          ])
        : [await update];
      if (res.meta.changes === 0) throw new HTTPException(404, { message: "Not found." });
      return c.json({ ok: true });
    })

    .delete("/:id", async (c) => {
      const db = dbFromCtx(c);
      const me = c.get("user")!;
      const id = c.req.param("id");
      if (id === me.id) throw new HTTPException(400, { message: "You can't delete yourself." });
      await refuseWhileMailboxes(db, and(eq(mailbox.ownerUserId, id), ne(mailbox.type, "service")));
      // A service mailbox is key-driven; its owner is only the admin who made it,
      // and no UI can transfer it, so it passes to the admin deleting that one.
      const [, res] = await db.batch([
        db
          .update(mailbox)
          .set({ ownerUserId: me.id })
          .where(and(eq(mailbox.ownerUserId, id), eq(mailbox.type, "service"))),
        db.delete(user).where(eq(user.id, id)),
      ]);
      if (res.meta.changes === 0) throw new HTTPException(404, { message: "Not found." });
      return c.body(null, 204);
    })

    .get("/invites", async (c) => {
      const db = dbFromCtx(c);
      const rows = await db
        .select()
        .from(userInvite)
        .orderBy(asc(userInvite.createdAt))
        .limit(1000);
      return c.json({ invites: rows });
    })

    .post("/invites", validate("json", createUserInvite), async (c) => {
      const db = dbFromCtx(c);
      const me = c.get("user")!;
      const body = c.req.valid("json");
      const email = body.email.toLowerCase();

      const existingUser = await db.query.user.findFirst({
        where: eq(user.email, email),
        columns: { id: true },
      });
      if (existingUser)
        throw new HTTPException(409, { message: "An account with that email already exists." });

      const token = randomToken(32);
      const id = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + INVITE_TTL_MS);

      await db
        .insert(userInvite)
        .values({
          id,
          email,
          role: body.role,
          token,
          invitedByUserId: me.id,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: userInvite.email,
          set: { token, role: body.role, invitedByUserId: me.id, expiresAt, usedAt: null },
        });

      const baseUrl = c.get("baseUrl");
      const url = `${baseUrl}/accept-invite?token=${encodeURIComponent(token)}`;
      const from = await getConfig(db, "auth_from_address");
      if (from) {
        await sendMail(c.env, {
          from,
          to: email,
          subject: "You've been invited",
          text: `You've been invited to join. Set your password:\n\n${url}\n\nThis link expires in 7 days.`,
        });
      }

      return c.json({ ok: true, id, url, sentEmail: !!from }, 201);
    })

    .delete("/invites/:id", async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const res = await db.delete(userInvite).where(eq(userInvite.id, id));
      if (res.meta.changes === 0) throw new HTTPException(404, { message: "Not found." });
      return c.body(null, 204);
    })

    // Per-user domain grants — controls which mailbox kinds a user may create
    // on a given domain. Admins bypass.
    .get("/:id/domain-grants", async (c) => {
      const db = dbFromCtx(c);
      const id = c.req.param("id");
      const rows = await db
        .select({
          domainId: domainGrant.domainId,
          domainName: domain.name,
          allowedKinds: domainGrant.allowedKinds,
        })
        .from(domainGrant)
        .innerJoin(domain, eq(domain.id, domainGrant.domainId))
        .where(eq(domainGrant.userId, id));
      return c.json({ grants: rows });
    })

    .put("/:id/domain-grants/:domainId", validate("json", upsertDomainGrant), async (c) => {
      const db = dbFromCtx(c);
      const userId = c.req.param("id");
      const domainId = c.req.param("domainId");
      const body = c.req.valid("json");

      await db
        .insert(domainGrant)
        .values({ domainId, userId, allowedKinds: body.allowedKinds })
        .onConflictDoUpdate({
          target: [domainGrant.domainId, domainGrant.userId],
          set: { allowedKinds: body.allowedKinds },
        });
      return c.json({ ok: true });
    })

    .delete("/:id/domain-grants/:domainId", async (c) => {
      const db = dbFromCtx(c);
      const userId = c.req.param("id");
      const domainId = c.req.param("domainId");
      await db
        .delete(domainGrant)
        .where(and(eq(domainGrant.userId, userId), eq(domainGrant.domainId, domainId)));
      return c.body(null, 204);
    });

  return r;
}
