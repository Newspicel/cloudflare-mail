import {
  domainGrant,
  mailbox,
  pushDevice,
  pushSubscription,
  session,
  systemConfig,
  user,
  userInvite,
} from "@cfmail/db/schema";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApi } from "../../src/api/index.ts";
import { usersRoutes } from "../../src/api/users.ts";
import type { Env } from "../../src/env.ts";
import { applyMigrationsOnce, db, e, mountApp, request, resetDb } from "../support/app.ts";
import {
  ADMIN_ID,
  admin,
  DOMAIN_ID,
  MEMBER_ID,
  member,
  OUTSIDER_ID,
  OWNER_ID,
  outsider,
  owner,
  seedBase,
} from "../support/seed.ts";

const asAdmin = () => mountApp(usersRoutes, admin);
const asOwner = () => mountApp(usersRoutes, owner);
const asAnon = () => mountApp(usersRoutes, null);

let inviteSeq = 0;

async function seedInvite(overrides: Partial<typeof userInvite.$inferInsert> = {}): Promise<{
  id: string;
  token: string;
  email: string;
}> {
  const n = ++inviteSeq;
  const id = `inv-${n}`;
  const token = `token-${n}-abcdefgh`;
  const email = `invitee${n}@example.com`;
  await db()
    .insert(userInvite)
    .values({
      id,
      email,
      role: "user",
      token,
      invitedByUserId: ADMIN_ID,
      expiresAt: new Date(Date.now() + 86_400_000),
      ...overrides,
    });
  return { id, token, email };
}

async function authPostStatus(path: string): Promise<number> {
  const res = await buildApi().request(
    `http://localhost/api/auth${path}`,
    {
      method: "POST",
      body: JSON.stringify({ userId: OWNER_ID }),
      headers: { "content-type": "application/json" },
    },
    e as unknown as Env,
  );
  return res.status;
}

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
  // system_config is not truncated between tests; keep auth-from unset so invite
  // creation reports sentEmail:false deterministically.
  await db().delete(systemConfig).where(eq(systemConfig.key, "auth_from_address"));
});

describe("users", () => {
  // ── POST /invites/accept (public, token-gated) ──────────────────────────
  it("400s an invalid accept body via the validator", async () => {
    const res = await request(asAnon(), "POST", "/invites/accept", {
      token: "short",
      name: "X",
      password: "password123",
    });
    expect(res.status).toBe(400);
  });

  it("404s accepting an unknown invite token", async () => {
    const res = await request(asAnon(), "POST", "/invites/accept", {
      token: "does-not-exist-token",
      name: "Nobody",
      password: "password123",
    });
    expect(res.status).toBe(404);
  });

  it("410s accepting an already-used invite", async () => {
    const { token } = await seedInvite({ usedAt: new Date() });
    const res = await request(asAnon(), "POST", "/invites/accept", {
      token,
      name: "Used",
      password: "password123",
    });
    expect(res.status).toBe(410);
  });

  it("410s accepting an expired invite", async () => {
    const { token } = await seedInvite({ expiresAt: new Date(Date.now() - 1000) });
    const res = await request(asAnon(), "POST", "/invites/accept", {
      token,
      name: "Late",
      password: "password123",
    });
    expect(res.status).toBe(410);
  });

  it("accepts an invite: creates the user and consumes the invite", async () => {
    const { id, token, email } = await seedInvite();
    const res = await request(asAnon(), "POST", "/invites/accept", {
      token,
      name: "Fresh User",
      password: "password123",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const created = await db().query.user.findFirst({ where: eq(user.email, email) });
    expect(created).toMatchObject({ name: "Fresh User", role: "user", email });

    const inv = await db().query.userInvite.findFirst({ where: eq(userInvite.id, id) });
    expect(inv?.usedAt).not.toBeNull();
  });

  // ── GET /invites/by-token/:token (public) ───────────────────────────────
  it("looks up an invite by token without consuming it", async () => {
    const { token, email } = await seedInvite();
    const res = await request(asAnon(), "GET", `/invites/by-token/${token}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email, role: "user", used: false, expired: false });
    // Still unused afterwards.
    const inv = await db().query.userInvite.findFirst({ where: eq(userInvite.token, token) });
    expect(inv?.usedAt).toBeNull();
  });

  it("reports an expired invite as expired in the by-token lookup", async () => {
    const { token } = await seedInvite({ expiresAt: new Date(Date.now() - 1000) });
    const res = await request(asAnon(), "GET", `/invites/by-token/${token}`);
    const body = (await res.json()) as { expired: boolean };
    expect(body.expired).toBe(true);
  });

  it("404s an unknown by-token lookup", async () => {
    const res = await request(asAnon(), "GET", "/invites/by-token/nope");
    expect(res.status).toBe(404);
  });

  // ── GET /directory (any signed-in user) ─────────────────────────────────
  it("401s an anonymous caller hitting the directory", async () => {
    const res = await request(asAnon(), "GET", "/directory");
    expect(res.status).toBe(401);
  });

  it("lists the directory for a non-admin signed-in user", async () => {
    const res = await request(asOwner(), "GET", "/directory");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { users: { email: string }[] };
    expect(body.users.map((u) => u.email)).toEqual([
      admin.email,
      member.email,
      outsider.email,
      owner.email,
    ]);
  });

  it("excludes banned users from the directory", async () => {
    await db().update(user).set({ banned: true }).where(eq(user.id, OUTSIDER_ID));
    const res = await request(asOwner(), "GET", "/directory");
    const body = (await res.json()) as { users: { email: string }[] };
    expect(body.users.map((u) => u.email)).not.toContain(outsider.email);
  });

  // ── Admin gate on the rest ──────────────────────────────────────────────
  it("401s an anonymous caller listing users", async () => {
    const res = await request(asAnon(), "GET", "/");
    expect(res.status).toBe(401);
  });

  it("403s a non-admin listing users", async () => {
    const res = await request(asOwner(), "GET", "/");
    expect(res.status).toBe(403);
  });

  // ── GET / (admin) ───────────────────────────────────────────────────────
  it("lists users ordered by createdAt", async () => {
    const res = await request(asAdmin(), "GET", "/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { users: { id: string; role: string }[] };
    expect(body.users).toHaveLength(4);
    expect(body.users.find((u) => u.id === ADMIN_ID)?.role).toBe("admin");
  });

  // ── POST / (admin create user) ──────────────────────────────────────────
  it("400s an invalid create-user body via the validator", async () => {
    const res = await request(asAdmin(), "POST", "/", {
      email: "new@example.com",
      name: "New",
      password: "short",
    });
    expect(res.status).toBe(400);
  });

  it("403s a non-admin creating a user", async () => {
    const res = await request(asOwner(), "POST", "/", {
      email: "x@example.com",
      name: "X",
      password: "password123",
    });
    expect(res.status).toBe(403);
  });

  it("creates a user with a password", async () => {
    const res = await request(asAdmin(), "POST", "/", {
      email: "Created@Example.com",
      name: "Created",
      password: "password123",
      role: "user",
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const row = await db().query.user.findFirst({ where: eq(user.id, id) });
    expect(row).toMatchObject({ email: "created@example.com", name: "Created", role: "user" });
  });

  it("409s creating a user whose email already exists", async () => {
    const res = await request(asAdmin(), "POST", "/", {
      email: owner.email,
      name: "Dup",
      password: "password123",
    });
    expect(res.status).toBe(409);
  });

  // ── PATCH /:id (admin update user) ──────────────────────────────────────
  it("400s an invalid update-user body via the validator", async () => {
    const res = await request(asAdmin(), "PATCH", `/${MEMBER_ID}`, { role: "superuser" });
    expect(res.status).toBe(400);
  });

  it("403s a non-admin updating a user", async () => {
    const res = await request(asOwner(), "PATCH", `/${MEMBER_ID}`, { banned: true });
    expect(res.status).toBe(403);
  });

  it("bans and promotes another user", async () => {
    const res = await request(asAdmin(), "PATCH", `/${MEMBER_ID}`, {
      banned: true,
      role: "admin",
    });
    expect(res.status).toBe(200);
    const row = await db().query.user.findFirst({ where: eq(user.id, MEMBER_ID) });
    expect(row).toMatchObject({ banned: true, role: "admin" });
  });

  it("400s an admin trying to demote themselves", async () => {
    const res = await request(asAdmin(), "PATCH", `/${ADMIN_ID}`, { role: "user" });
    expect(res.status).toBe(400);
  });

  it("400s an admin trying to ban themselves", async () => {
    const res = await request(asAdmin(), "PATCH", `/${ADMIN_ID}`, { banned: true });
    expect(res.status).toBe(400);
  });

  it("ends the banned user's sessions and drops a stale ban expiry", async () => {
    await db()
      .update(user)
      .set({ banExpires: new Date(Date.now() - 1000) })
      .where(eq(user.id, MEMBER_ID));
    await db()
      .insert(session)
      .values([
        {
          id: "s-member",
          userId: MEMBER_ID,
          token: "tok-member",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        {
          id: "s-owner",
          userId: OWNER_ID,
          token: "tok-owner",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ]);
    const res = await request(asAdmin(), "PATCH", `/${MEMBER_ID}`, { banned: true });
    expect(res.status).toBe(200);
    const sessions = await db().select({ id: session.id }).from(session);
    expect(sessions.map((s) => s.id)).toEqual(["s-owner"]);
    const row = await db().query.user.findFirst({ where: eq(user.id, MEMBER_ID) });
    expect(row).toMatchObject({ banned: true, banExpires: null });
  });

  it("unbinds the banned user's APNs devices and Web Push subscriptions", async () => {
    const bundleId = "dev.newspicel.cfmail";
    await db()
      .insert(pushDevice)
      .values([
        { id: "a1", userId: MEMBER_ID, token: "a".repeat(64), environment: "production", bundleId },
        { id: "b2", userId: OWNER_ID, token: "b".repeat(64), environment: "production", bundleId },
      ]);
    await db()
      .insert(pushSubscription)
      .values(
        [
          ["s1", MEMBER_ID],
          ["s2", OWNER_ID],
        ].map(([id, userId]) => ({
          id: id!,
          userId: userId!,
          endpoint: `https://push.example.com/${id}`,
          p256dh: "p",
          auth: "a",
        })),
      );
    const res = await request(asAdmin(), "PATCH", `/${MEMBER_ID}`, { banned: true });
    expect(res.status).toBe(200);
    expect((await db().select().from(pushDevice)).map((d) => d.id)).toEqual(["b2"]);
    expect((await db().select().from(pushSubscription)).map((s) => s.id)).toEqual(["s2"]);
  });

  it("no-ops an empty update with 200", async () => {
    const res = await request(asAdmin(), "PATCH", `/${MEMBER_ID}`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("404s patching an unknown user", async () => {
    const res = await request(asAdmin(), "PATCH", "/ghost", { role: "user" });
    expect(res.status).toBe(404);
  });

  // ── DELETE /:id (admin) ─────────────────────────────────────────────────
  it("403s a non-admin deleting a user", async () => {
    const res = await request(asOwner(), "DELETE", `/${MEMBER_ID}`);
    expect(res.status).toBe(403);
  });

  it("404s deleting an unknown user", async () => {
    const res = await request(asAdmin(), "DELETE", "/ghost");
    expect(res.status).toBe(404);
  });

  it("400s an admin deleting themselves", async () => {
    const res = await request(asAdmin(), "DELETE", `/${ADMIN_ID}`);
    expect(res.status).toBe(400);
  });

  it("409s deleting a user who still owns mailboxes, naming them", async () => {
    await db()
      .update(mailbox)
      .set({ pendingPurge: "delete", pendingPurgeAt: new Date() })
      .where(eq(mailbox.localPart, "other"));
    const res = await request(asAdmin(), "DELETE", `/${OWNER_ID}`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe("conflict");
    expect(body.error).toContain("team@example.com");
    expect(body.error).toContain("other@example.com (still being deleted)");
    expect(await db().query.user.findFirst({ where: eq(user.id, OWNER_ID) })).toBeDefined();
    expect(await db().select({ id: mailbox.id }).from(mailbox)).toHaveLength(2);
  });

  it("hands a deleted user's service mailboxes to the deleting admin", async () => {
    await db().insert(mailbox).values({
      id: "svc-1",
      domainId: DOMAIN_ID,
      localPart: "alerts",
      type: "service",
      ownerUserId: OUTSIDER_ID,
    });
    const res = await request(asAdmin(), "DELETE", `/${OUTSIDER_ID}`);
    expect(res.status).toBe(204);
    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, "svc-1") });
    expect(row?.ownerUserId).toBe(ADMIN_ID);
  });

  it("leaves service mailboxes alone when the delete is refused", async () => {
    await db().insert(mailbox).values({
      id: "svc-1",
      domainId: DOMAIN_ID,
      localPart: "alerts",
      type: "service",
      ownerUserId: OWNER_ID,
    });
    const res = await request(asAdmin(), "DELETE", `/${OWNER_ID}`);
    expect(res.status).toBe(409);
    expect((await res.json()) as { error: string }).not.toMatchObject({
      error: expect.stringContaining("alerts@"),
    });
    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, "svc-1") });
    expect(row?.ownerUserId).toBe(OWNER_ID);
  });

  it("deletes another user", async () => {
    const res = await request(asAdmin(), "DELETE", `/${OUTSIDER_ID}`);
    expect(res.status).toBe(204);
    const row = await db().query.user.findFirst({ where: eq(user.id, OUTSIDER_ID) });
    expect(row).toBeUndefined();
  });

  it("closes Better Auth's admin user writes, which would skip these checks", async () => {
    expect(await authPostStatus("/admin/remove-user")).toBe(404);
    expect(await authPostStatus("/admin/set-role")).toBe(404);
    expect(await authPostStatus("/admin/ban-user")).toBe(404);
    expect(await authPostStatus("/admin/impersonate-user")).toBe(404);
    expect(await authPostStatus("/admin/has-permission")).not.toBe(404);
  });

  // ── GET/POST/DELETE /invites (admin) ────────────────────────────────────
  it("403s a non-admin listing invites", async () => {
    const res = await request(asOwner(), "GET", "/invites");
    expect(res.status).toBe(403);
  });

  it("400s an invalid invite email via the validator", async () => {
    const res = await request(asAdmin(), "POST", "/invites", { email: "not-an-email" });
    expect(res.status).toBe(400);
  });

  it("creates an invite and lists it", async () => {
    const res = await request(asAdmin(), "POST", "/invites", {
      email: "Invitee@Example.com",
      role: "user",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { ok: boolean; id: string; url: string; sentEmail: boolean };
    expect(body.ok).toBe(true);
    expect(body.sentEmail).toBe(false);
    expect(body.url).toContain("/accept-invite?token=");

    const row = await db().query.userInvite.findFirst({ where: eq(userInvite.id, body.id) });
    expect(row).toMatchObject({ email: "invitee@example.com", role: "user" });

    const list = await request(asAdmin(), "GET", "/invites");
    const listBody = (await list.json()) as { invites: { id: string }[] };
    expect(listBody.invites.map((i) => i.id)).toContain(body.id);
  });

  it("409s inviting an email that already has an account", async () => {
    const res = await request(asAdmin(), "POST", "/invites", { email: owner.email });
    expect(res.status).toBe(409);
  });

  it("deletes an invite", async () => {
    const { id } = await seedInvite();
    const res = await request(asAdmin(), "DELETE", `/invites/${id}`);
    expect(res.status).toBe(204);
    const row = await db().query.userInvite.findFirst({ where: eq(userInvite.id, id) });
    expect(row).toBeUndefined();
  });

  it("404s deleting an unknown invite", async () => {
    const res = await request(asAdmin(), "DELETE", "/invites/ghost");
    expect(res.status).toBe(404);
  });

  // ── Domain grants (admin) ───────────────────────────────────────────────
  it("403s a non-admin reading domain grants", async () => {
    const res = await request(asOwner(), "GET", `/${MEMBER_ID}/domain-grants`);
    expect(res.status).toBe(403);
  });

  it("starts with no domain grants for a user", async () => {
    const res = await request(asAdmin(), "GET", `/${MEMBER_ID}/domain-grants`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ grants: [] });
  });

  it("400s an out-of-range allowedKinds via the validator", async () => {
    const res = await request(asAdmin(), "PUT", `/${MEMBER_ID}/domain-grants/${DOMAIN_ID}`, {
      userId: MEMBER_ID,
      allowedKinds: 99,
    });
    expect(res.status).toBe(400);
  });

  it("upserts and then lists a domain grant (joined with the domain name)", async () => {
    const put = await request(asAdmin(), "PUT", `/${MEMBER_ID}/domain-grants/${DOMAIN_ID}`, {
      userId: MEMBER_ID,
      allowedKinds: 3,
    });
    expect(put.status).toBe(200);

    const list = await request(asAdmin(), "GET", `/${MEMBER_ID}/domain-grants`);
    expect(await list.json()).toEqual({
      grants: [{ domainId: DOMAIN_ID, domainName: "example.com", allowedKinds: 3 }],
    });

    // Upsert again updates in place.
    await request(asAdmin(), "PUT", `/${MEMBER_ID}/domain-grants/${DOMAIN_ID}`, {
      userId: MEMBER_ID,
      allowedKinds: 7,
    });
    const after = await request(asAdmin(), "GET", `/${MEMBER_ID}/domain-grants`);
    const body = (await after.json()) as { grants: { allowedKinds: number }[] };
    expect(body.grants).toHaveLength(1);
    expect(body.grants[0]?.allowedKinds).toBe(7);
  });

  it("deletes a domain grant", async () => {
    await request(asAdmin(), "PUT", `/${MEMBER_ID}/domain-grants/${DOMAIN_ID}`, {
      userId: MEMBER_ID,
      allowedKinds: 1,
    });
    const res = await request(asAdmin(), "DELETE", `/${MEMBER_ID}/domain-grants/${DOMAIN_ID}`);
    expect(res.status).toBe(204);
    const rows = await db().select().from(domainGrant).where(eq(domainGrant.userId, MEMBER_ID));
    expect(rows).toHaveLength(0);
  });
});
