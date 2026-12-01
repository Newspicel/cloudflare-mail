import {
  contactKey,
  domain,
  mailbox,
  mailboxInvite,
  mailboxMember,
  message,
  reminder,
  thread,
  user,
} from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { MailboxKind, Perm } from "@cfmail/shared/permissions";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mailboxesRoutes } from "../../src/api/mailboxes.ts";
import { materializeInvites } from "../../src/invites.ts";
import { generateKeypair } from "../../src/mail/pgp.ts";
import { applyMigrationsOnce, db, mountApp, request, resetDb } from "../support/app.ts";
import {
  ADMIN_ID,
  admin,
  DOMAIN_ID,
  grantMember,
  MAILBOX_ID,
  member,
  OTHER_MAILBOX_ID,
  OUTSIDER_ID,
  OWNER_ID,
  outsider,
  owner,
  seedBase,
  seedContactKey,
  seedThread,
} from "../support/seed.ts";

const asOwner = () => mountApp(mailboxesRoutes, owner);
const asMember = () => mountApp(mailboxesRoutes, member);
const asOutsider = () => mountApp(mailboxesRoutes, outsider);
const asAdmin = () => mountApp(mailboxesRoutes, admin);
const asAnon = () => mountApp(mailboxesRoutes, null);

// ── Local seed helpers (kept in-file per harness convention) ────────────────

const SERVICE_MAILBOX_ID = "mailbox-service";
const TEMP_MAILBOX_ID = "mailbox-temp";

async function insertMailbox(
  id: string,
  overrides: Partial<typeof mailbox.$inferInsert> = {},
): Promise<void> {
  await db()
    .insert(mailbox)
    .values({
      id,
      domainId: DOMAIN_ID,
      localPart: id,
      type: "group",
      ownerUserId: OWNER_ID,
      ...overrides,
    });
}

async function setDomainKinds(kinds: number): Promise<void> {
  await db().update(domain).set({ allowedKinds: kinds }).where(eq(domain.id, DOMAIN_ID));
}

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
});

describe("GET /", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(asAnon(), "GET", "/");
    expect(res.status).toBe(401);
  });

  it("lists owned mailboxes with owner role and full perms", async () => {
    const res = await request(asOwner(), "GET", "/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mailboxes: { id: string; role: string; perms: number; address: string }[];
    };
    expect(body.mailboxes).toHaveLength(2);
    for (const m of body.mailboxes) {
      expect(m.role).toBe("owner");
      expect(m.perms).toBe(7);
    }
    expect(body.mailboxes.map((m) => m.address)).toContain("team@example.com");
  });

  it("shows a shared mailbox with member role and granted perms", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "GET", "/");
    const body = (await res.json()) as { mailboxes: { id: string; role: string; perms: number }[] };
    expect(body.mailboxes).toHaveLength(1);
    expect(body.mailboxes[0]).toMatchObject({ id: MAILBOX_ID, role: "member", perms: Perm.READ });
  });

  it("hides service mailboxes from the listing", async () => {
    await insertMailbox(SERVICE_MAILBOX_ID, { type: "service" });
    const res = await request(asOwner(), "GET", "/");
    const body = (await res.json()) as { mailboxes: { id: string }[] };
    expect(body.mailboxes.map((m) => m.id)).not.toContain(SERVICE_MAILBOX_ID);
  });

  it("counts only mail newer than the cutoff while a mailbox is being emptied", async () => {
    const old = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    await db()
      .update(message)
      .set({ createdAt: new Date(Date.now() - 3_600_000) })
      .where(eq(message.id, old.messageId));
    await db()
      .update(mailbox)
      .set({ pendingPurge: "empty", pendingPurgeAt: new Date(Date.now() - 600_000) })
      .where(eq(mailbox.id, MAILBOX_ID));
    const res = await request(asOwner(), "GET", "/");
    const body = (await res.json()) as { mailboxes: { id: string; unread: number }[] };
    expect(body.mailboxes.find((m) => m.id === MAILBOX_ID)?.unread).toBe(1);
  });

  it("returns an empty list for a user with no mailboxes", async () => {
    const res = await request(asOutsider(), "GET", "/");
    const body = (await res.json()) as { mailboxes: unknown[] };
    expect(body.mailboxes).toHaveLength(0);
  });
});

describe("POST /", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(asAnon(), "POST", "/", {});
    expect(res.status).toBe(401);
  });

  it("400s an invalid body (bad local part)", async () => {
    const res = await request(asAdmin(), "POST", "/", {
      domainId: DOMAIN_ID,
      localPart: "bad+part",
      type: "personal",
    });
    expect(res.status).toBe(400);
  });

  it("400s creating a service mailbox (admin-only path)", async () => {
    const res = await request(asAdmin(), "POST", "/", {
      domainId: DOMAIN_ID,
      localPart: "svc",
      type: "service",
    });
    expect(res.status).toBe(400);
  });

  it("400s when the domain does not allow the kind", async () => {
    // allowedKinds defaults to 0 → no kind permitted.
    const res = await request(asAdmin(), "POST", "/", {
      domainId: DOMAIN_ID,
      localPart: "nope",
      type: "personal",
    });
    expect(res.status).toBe(400);
  });

  it("403s a non-admin without a domain grant", async () => {
    await setDomainKinds(MailboxKind.PERSONAL);
    const res = await request(asOutsider(), "POST", "/", {
      domainId: DOMAIN_ID,
      localPart: "mine",
      type: "personal",
    });
    expect(res.status).toBe(403);
  });

  it("400s a temp mailbox (only /api/temp sets an expiry)", async () => {
    await setDomainKinds(MailboxKind.TEMP);
    const res = await request(asAdmin(), "POST", "/", {
      domainId: DOMAIN_ID,
      localPart: "promo",
      type: "temp",
    });
    expect(res.status).toBe(400);
  });

  it("never sets an expiry on a regular mailbox", async () => {
    await setDomainKinds(MailboxKind.PERSONAL);
    const res = await request(asAdmin(), "POST", "/", {
      domainId: DOMAIN_ID,
      localPart: "keep",
      type: "personal",
      ttlSeconds: 3600,
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, id) });
    expect(row?.expiresAt).toBeNull();
  });

  it("creates a mailbox as admin when the domain allows the kind", async () => {
    await setDomainKinds(MailboxKind.PERSONAL);
    const res = await request(asAdmin(), "POST", "/", {
      domainId: DOMAIN_ID,
      localPart: "MixedCase",
      type: "personal",
      displayName: "Mine",
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, id) });
    expect(row?.localPart).toBe("mixedcase"); // lowercased
    expect(row?.ownerUserId).toBe(ADMIN_ID);
  });

  it("409s an address that is already taken", async () => {
    await setDomainKinds(MailboxKind.PERSONAL);
    const res = await request(asAdmin(), "POST", "/", {
      domainId: DOMAIN_ID,
      localPart: "Team",
      type: "personal",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "That address is already in use.",
      code: "conflict",
    });
  });
});

describe("GET /:id/settings", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(asAnon(), "GET", `/${MAILBOX_ID}/settings`);
    expect(res.status).toBe(401);
  });

  it("403s an outsider", async () => {
    const res = await request(asOutsider(), "GET", `/${MAILBOX_ID}/settings`);
    expect(res.status).toBe(403);
  });

  it("403s a missing mailbox (requirePerm runs before the row lookup)", async () => {
    const res = await request(asOwner(), "GET", "/does-not-exist/settings");
    expect(res.status).toBe(403);
  });

  it("returns settings to the owner and never leaks the private key", async () => {
    await db()
      .update(mailbox)
      .set({ pgpPublicKey: "PUB", pgpPrivateKeyWrapped: "SECRET", pgpFingerprint: "FPR" })
      .where(eq(mailbox.id, MAILBOX_ID));
    const res = await request(asOwner(), "GET", `/${MAILBOX_ID}/settings`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("Wrapped");
    const body = JSON.parse(text) as { pgpConfigured: boolean; pgpPublicKey: string };
    expect(body.pgpConfigured).toBe(true);
    expect(body.pgpPublicKey).toBe("PUB");
  });

  it("lets a member with READ view settings", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "GET", `/${MAILBOX_ID}/settings`);
    expect(res.status).toBe(200);
  });
});

describe("PATCH /:id/settings", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(asAnon(), "PATCH", `/${MAILBOX_ID}/settings`, { displayName: "x" });
    expect(res.status).toBe(401);
  });

  it("400s an invalid body (bad spam filter level)", async () => {
    const res = await request(asOwner(), "PATCH", `/${MAILBOX_ID}/settings`, {
      spamFilter: "loud",
    });
    expect(res.status).toBe(400);
  });

  it("403s a member with READ only", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "PATCH", `/${MAILBOX_ID}/settings`, { displayName: "x" });
    expect(res.status).toBe(403);
  });

  it("updates identity fields for a member with MANAGE", async () => {
    await grantMember(db(), Perm.READ | Perm.MANAGE);
    const res = await request(asMember(), "PATCH", `/${MAILBOX_ID}/settings`, {
      displayName: "  Team Inbox  ",
    });
    expect(res.status).toBe(200);
    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, MAILBOX_ID) });
    expect(row?.displayName).toBe("Team Inbox"); // trimmed
  });

  it("answers with the updated settings document, as GET does", async () => {
    const res = await request(asOwner(), "PATCH", `/${MAILBOX_ID}/settings`, {
      signature: "-- \nAnn",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; signature: string; spamFilter: string };
    expect(body.id).toBe(MAILBOX_ID);
    expect(body.signature).toBe("-- \nAnn");
    expect(body.spamFilter).toBe("standard");
  });

  it("400s a temp mailbox", async () => {
    await insertMailbox(TEMP_MAILBOX_ID, { type: "temp" });
    const res = await request(asOwner(), "PATCH", `/${TEMP_MAILBOX_ID}/settings`, {
      displayName: "x",
    });
    expect(res.status).toBe(400);
  });

  it("400s enabling a pgp mode without a keypair", async () => {
    const res = await request(asOwner(), "PATCH", `/${MAILBOX_ID}/settings`, { pgpMode: "sign" });
    expect(res.status).toBe(400);
  });

  it("allows a pgp mode once a key exists", async () => {
    await db().update(mailbox).set({ pgpPublicKey: "PUB" }).where(eq(mailbox.id, MAILBOX_ID));
    const res = await request(asOwner(), "PATCH", `/${MAILBOX_ID}/settings`, { pgpMode: "sign" });
    expect(res.status).toBe(200);
    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, MAILBOX_ID) });
    expect(row?.pgpMode).toBe("sign");
  });
});

describe("PGP key management", () => {
  it("401s generate for an anonymous caller", async () => {
    const res = await request(asAnon(), "POST", `/${MAILBOX_ID}/pgp/generate`);
    expect(res.status).toBe(401);
  });

  it("403s generate for a member without MANAGE", async () => {
    await grantMember(db(), Perm.READ | Perm.WRITE);
    const res = await request(asMember(), "POST", `/${MAILBOX_ID}/pgp/generate`);
    expect(res.status).toBe(403);
  });

  it("400s generate on a temp mailbox", async () => {
    await insertMailbox(TEMP_MAILBOX_ID, { type: "temp" });
    const res = await request(asOwner(), "POST", `/${TEMP_MAILBOX_ID}/pgp/generate`);
    expect(res.status).toBe(400);
  });

  it("generates a keypair, persists it wrapped, and returns only public material", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/pgp/generate`);
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { fingerprint: string; publicKey: string };
    expect(body.fingerprint.length).toBeGreaterThan(0);
    expect(body.publicKey).toContain("BEGIN PGP PUBLIC KEY");
    expect(text).not.toContain("PRIVATE KEY");

    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, MAILBOX_ID) });
    expect(row?.pgpPublicKey).toBeTruthy();
    expect(row?.pgpPrivateKeyWrapped).toBeTruthy();
    expect(row?.pgpPassphraseWrapped).toBeTruthy();
    expect(row?.pgpFingerprint).toBe(body.fingerprint);
  });

  it("400s import of an invalid private key", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/pgp/import`, {
      privateKey: "not a real key",
    });
    expect(res.status).toBe(400);
  });

  it("400s import with a missing body", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/pgp/import`, {});
    expect(res.status).toBe(400);
  });

  it("403s import for a member without MANAGE", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "POST", `/${MAILBOX_ID}/pgp/import`, {
      privateKey: "x",
    });
    expect(res.status).toBe(403);
  });

  it("deletes the keypair and disables pgp", async () => {
    await db()
      .update(mailbox)
      .set({
        pgpMode: "sign",
        pgpPublicKey: "PUB",
        pgpPrivateKeyWrapped: "SECRET",
        pgpFingerprint: "FPR",
      })
      .where(eq(mailbox.id, MAILBOX_ID));
    const res = await request(asOwner(), "DELETE", `/${MAILBOX_ID}/pgp`);
    expect(res.status).toBe(200);
    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, MAILBOX_ID) });
    expect(row?.pgpMode).toBe("off");
    expect(row?.pgpPublicKey).toBeNull();
    expect(row?.pgpPrivateKeyWrapped).toBeNull();
    expect(row?.pgpFingerprint).toBeNull();
  });

  it("403s delete for a member without MANAGE", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "DELETE", `/${MAILBOX_ID}/pgp`);
    expect(res.status).toBe(403);
  });
});

describe("contact keys", () => {
  it("401s listing for an anonymous caller", async () => {
    const res = await request(asAnon(), "GET", `/${MAILBOX_ID}/contacts`);
    expect(res.status).toBe(401);
  });

  it("403s an outsider listing", async () => {
    const res = await request(asOutsider(), "GET", `/${MAILBOX_ID}/contacts`);
    expect(res.status).toBe(403);
  });

  it("lists contact keys for a member with READ", async () => {
    await grantMember(db(), Perm.READ);
    await seedContactKey(db(), MAILBOX_ID, "alice@elsewhere.test");
    const res = await request(asMember(), "GET", `/${MAILBOX_ID}/contacts`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { keys: { email: string; fingerprint: string }[] };
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]?.email).toBe("alice@elsewhere.test");
  });

  it("400s adding an invalid public key", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/contacts`, {
      publicKey: "garbage",
    });
    expect(res.status).toBe(400);
  });

  it("400s adding with no public key (validator)", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/contacts`, {});
    expect(res.status).toBe(400);
  });

  it("403s a member without MANAGE adding a key", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "POST", `/${MAILBOX_ID}/contacts`, { publicKey: "x" });
    expect(res.status).toBe(403);
  });

  it("adds a contact key from valid armored material", async () => {
    const km = await generateKeypair("Contact", "contact@elsewhere.test");
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/contacts`, {
      publicKey: km.publicArmored,
    });
    expect(res.status).toBe(201);
    const row = await db().query.contactKey.findFirst({
      where: eq(contactKey.mailboxId, MAILBOX_ID),
    });
    expect(row?.email).toBe("contact@elsewhere.test");
    expect(row?.verified).toBe(true);
    expect(row?.source).toBe("import");
  });

  it("verifies and unverifies a contact key", async () => {
    const id = await seedContactKey(db(), MAILBOX_ID, "bob@elsewhere.test", { verified: false });
    const res = await request(asOwner(), "PATCH", `/${MAILBOX_ID}/contacts/${id}`, {
      verified: true,
    });
    expect(res.status).toBe(200);
    const row = await db().query.contactKey.findFirst({ where: eq(contactKey.id, id) });
    expect(row?.verified).toBe(true);
  });

  it("400s verify with a bad body", async () => {
    const id = await seedContactKey(db(), MAILBOX_ID, "carol@elsewhere.test");
    const res = await request(asOwner(), "PATCH", `/${MAILBOX_ID}/contacts/${id}`, {
      verified: "yes",
    });
    expect(res.status).toBe(400);
  });

  it("403s a member without MANAGE verifying", async () => {
    await grantMember(db(), Perm.READ);
    const id = await seedContactKey(db(), MAILBOX_ID, "dan@elsewhere.test");
    const res = await request(asMember(), "PATCH", `/${MAILBOX_ID}/contacts/${id}`, {
      verified: true,
    });
    expect(res.status).toBe(403);
  });

  it("deletes a contact key", async () => {
    const id = await seedContactKey(db(), MAILBOX_ID, "erin@elsewhere.test");
    const res = await request(asOwner(), "DELETE", `/${MAILBOX_ID}/contacts/${id}`);
    expect(res.status).toBe(200);
    const row = await db().query.contactKey.findFirst({ where: eq(contactKey.id, id) });
    expect(row).toBeUndefined();
  });

  it("403s a member without MANAGE deleting", async () => {
    await grantMember(db(), Perm.READ);
    const id = await seedContactKey(db(), MAILBOX_ID, "fred@elsewhere.test");
    const res = await request(asMember(), "DELETE", `/${MAILBOX_ID}/contacts/${id}`);
    expect(res.status).toBe(403);
  });
});

const eml = (id: string, extra: string[] = []) =>
  [
    "From: Alice <alice@elsewhere.test>",
    "To: team@example.com",
    `Subject: ${extra.length ? "Re: " : ""}Plan`,
    `Message-ID: <${id}@elsewhere.test>`,
    "Date: Thu, 04 Mar 2021 10:00:00 +0000",
    ...extra,
    "",
    `Body of ${id}`,
  ].join("\r\n");
// Old replies to one root share a thread (the id derives from the root).
const reply = (id: string) =>
  eml(id, ["In-Reply-To: <a@elsewhere.test>", "References: <a@elsewhere.test>"]);
const importOne = async (raw: string, query = "") => {
  const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/import${query}`, raw);
  expect(res.status).toBe(200);
  return (await res.json()) as { messageId: string; threadId: string };
};

describe("POST /:id/import", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(asAnon(), "POST", `/${MAILBOX_ID}/import`, "raw");
    expect(res.status).toBe(401);
  });

  it("403s a member with READ only (needs WRITE)", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "POST", `/${MAILBOX_ID}/import`, "raw");
    expect(res.status).toBe(403);
  });

  it("400s an empty body", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/import`);
    expect(res.status).toBe(400);
  });

  it("trashes an imported deleted reply on its own, with a fresh retention clock", async () => {
    const a = await importOne(reply("a2"));
    const b = await importOne(reply("b"), "?trashed=1&seen=0");
    expect(b.threadId).toBe(a.threadId);

    const t = await db().query.thread.findFirst({ where: eq(thread.id, a.threadId) });
    expect(t).toMatchObject({ trashed: false, spam: false, unreadCount: 0 });
    const msgs = await db().query.message.findMany({ where: eq(message.threadId, a.threadId) });
    const byId = new Map(msgs.map((m) => [m.id, m]));
    expect((byId.get(a.messageId)?.flags ?? 0) & Flag.TRASH).toBe(0);
    expect(byId.get(a.messageId)?.trashedAt).toBeNull();
    expect((byId.get(b.messageId)?.flags ?? 0) & Flag.TRASH).toBe(Flag.TRASH);
    expect(byId.get(b.messageId)?.trashedAt?.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("files spam only for a thread the import started", async () => {
    const a = await importOne(reply("a2"));
    await importOne(reply("b"), "?spam=1");
    expect((await db().query.thread.findFirst({ where: eq(thread.id, a.threadId) }))?.spam).toBe(
      false,
    );
    const c = await importOne(eml("c"), "?spam=1");
    expect((await db().query.thread.findFirst({ where: eq(thread.id, c.threadId) }))?.spam).toBe(
      true,
    );
  });

  it("400s importing into a service mailbox", async () => {
    await insertMailbox(SERVICE_MAILBOX_ID, { type: "service" });
    const res = await request(asOwner(), "POST", `/${SERVICE_MAILBOX_ID}/import`, "raw bytes");
    expect(res.status).toBe(400);
  });
});

describe("DELETE /:id", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(asAnon(), "DELETE", `/${MAILBOX_ID}`);
    expect(res.status).toBe(401);
  });

  it("404s a missing mailbox", async () => {
    const res = await request(asOwner(), "DELETE", "/does-not-exist");
    expect(res.status).toBe(404);
  });

  it("403s a member with MANAGE (owner-only route)", async () => {
    await grantMember(db(), Perm.READ | Perm.WRITE | Perm.MANAGE);
    const res = await request(asMember(), "DELETE", `/${MAILBOX_ID}`);
    expect(res.status).toBe(403);
  });

  it("lets the owner delete their mailbox (marked for background purge)", async () => {
    const res = await request(asOwner(), "DELETE", `/${OTHER_MAILBOX_ID}`);
    expect(res.status).toBe(204);
    const row = await db().query.mailbox.findFirst({ where: eq(mailbox.id, OTHER_MAILBOX_ID) });
    expect(row?.pendingPurge).toBe("delete");
  });
});

describe("members", () => {
  it("401s listing members for an anonymous caller", async () => {
    const res = await request(asAnon(), "GET", `/${MAILBOX_ID}/members`);
    expect(res.status).toBe(401);
  });

  it("403s a member with READ listing members (needs MANAGE)", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "GET", `/${MAILBOX_ID}/members`);
    expect(res.status).toBe(403);
  });

  it("lists members for the owner", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asOwner(), "GET", `/${MAILBOX_ID}/members`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { members: { userId: string; email: string }[] };
    expect(body.members).toHaveLength(1);
    expect(body.members[0]).toMatchObject({ userId: member.id, email: member.email });
  });

  it("400s granting with a missing body field", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/members`, {
      mailboxId: MAILBOX_ID,
    });
    expect(res.status).toBe(400);
  });

  it("404s granting to an unknown user", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/members`, {
      mailboxId: MAILBOX_ID,
      userId: "ghost",
      read: true,
    });
    expect(res.status).toBe(404);
  });

  it("403s a member without MANAGE granting", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "POST", `/${MAILBOX_ID}/members`, {
      mailboxId: MAILBOX_ID,
      userId: OUTSIDER_ID,
      read: true,
    });
    expect(res.status).toBe(403);
  });

  it("grants a member with the requested perms", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/members`, {
      mailboxId: MAILBOX_ID,
      userId: OUTSIDER_ID,
      read: true,
      write: true,
    });
    expect(res.status).toBe(200);
    const row = await db().query.mailboxMember.findFirst({
      where: and(eq(mailboxMember.mailboxId, MAILBOX_ID), eq(mailboxMember.userId, OUTSIDER_ID)),
    });
    expect(row?.perms).toBe(Perm.READ | Perm.WRITE);
  });

  it("400s adding the owner as a member, with a sentence, and never writes a row", async () => {
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/members`, {
      mailboxId: MAILBOX_ID,
      userId: owner.id,
      read: true,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "The owner already has full access." });
    const row = await db().query.mailboxMember.findFirst({
      where: and(eq(mailboxMember.mailboxId, MAILBOX_ID), eq(mailboxMember.userId, owner.id)),
    });
    expect(row).toBeUndefined();
  });

  it("names the owner beside the member list", async () => {
    const res = await request(asOwner(), "GET", `/${MAILBOX_ID}/members`);
    expect(((await res.json()) as { ownerUserId: string }).ownerUserId).toBe(owner.id);
  });

  it("400s taking every permission from a member, leaving theirs as it was", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asOwner(), "POST", `/${MAILBOX_ID}/members`, {
      mailboxId: MAILBOX_ID,
      userId: member.id,
      read: false,
      write: false,
      manage: false,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/remove the member/);
    const row = await db().query.mailboxMember.findFirst({
      where: and(eq(mailboxMember.mailboxId, MAILBOX_ID), eq(mailboxMember.userId, member.id)),
    });
    expect(row?.perms).toBe(Perm.READ);
  });

  it("400s sharing a non-group mailbox", async () => {
    await insertMailbox("solo", { type: "personal" });
    const res = await request(asOwner(), "POST", "/solo/members", {
      mailboxId: "solo",
      userId: OUTSIDER_ID,
      read: true,
    });
    expect(res.status).toBe(400);
    expect(
      await db().query.mailboxMember.findFirst({ where: eq(mailboxMember.mailboxId, "solo") }),
    ).toBeUndefined();
  });

  it("removes a member", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asOwner(), "DELETE", `/${MAILBOX_ID}/members/${member.id}`);
    expect(res.status).toBe(204);
    const row = await db().query.mailboxMember.findFirst({
      where: and(eq(mailboxMember.mailboxId, MAILBOX_ID), eq(mailboxMember.userId, member.id)),
    });
    expect(row).toBeUndefined();
  });

  it("drops the removed member's pending reminders on that mailbox, and only those", async () => {
    await grantMember(db(), Perm.READ);
    const { threadId } = await seedThread(db(), MAILBOX_ID);
    const other = await seedThread(db(), OTHER_MAILBOX_ID);
    const remindAt = new Date(Date.now() + 3_600_000);
    const row = (id: string, overrides: Partial<typeof reminder.$inferInsert> = {}) => ({
      id,
      userId: member.id,
      mailboxId: MAILBOX_ID,
      threadId,
      kind: "manual" as const,
      remindAt,
      ...overrides,
    });
    await db()
      .insert(reminder)
      .values([
        row("r-pending"),
        row("r-fired", { status: "fired" }),
        row("r-owner", { userId: OWNER_ID }),
        row("r-elsewhere", { mailboxId: OTHER_MAILBOX_ID, threadId: other.threadId }),
      ]);
    const res = await request(asOwner(), "DELETE", `/${MAILBOX_ID}/members/${member.id}`);
    expect(res.status).toBe(204);
    const left = await db().query.reminder.findMany({ columns: { id: true } });
    expect(left.map((r) => r.id).toSorted()).toEqual(["r-elsewhere", "r-fired", "r-owner"]);
  });

  it("403s a member without MANAGE removing", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "DELETE", `/${MAILBOX_ID}/members/${OUTSIDER_ID}`);
    expect(res.status).toBe(403);
  });

  it("leaves the reminders of someone who was no member: the owner, a stranger", async () => {
    await grantMember(db(), Perm.READ | Perm.MANAGE);
    const { threadId } = await seedThread(db(), MAILBOX_ID);
    const remindAt = new Date(Date.now() + 3_600_000);
    await db()
      .insert(reminder)
      .values(
        [OWNER_ID, OUTSIDER_ID].map((userId) => ({
          id: `r-${userId}`,
          userId,
          mailboxId: MAILBOX_ID,
          threadId,
          kind: "manual" as const,
          remindAt,
        })),
      );
    for (const uid of [OWNER_ID, OUTSIDER_ID]) {
      // eslint-disable-next-line no-await-in-loop -- one removal at a time
      const res = await request(asMember(), "DELETE", `/${MAILBOX_ID}/members/${uid}`);
      expect(res.status).toBe(204);
    }
    expect(await db().query.reminder.findMany()).toHaveLength(2);
  });
});

async function seedInvite(): Promise<string> {
  const id = "invite-1";
  await db().insert(mailboxInvite).values({
    id,
    mailboxId: MAILBOX_ID,
    email: "invitee@example.com",
    perms: Perm.READ,
    invitedByUserId: OWNER_ID,
  });
  return id;
}

describe("invites", () => {
  it("401s listing invites for an anonymous caller", async () => {
    const res = await request(asAnon(), "GET", `/${MAILBOX_ID}/invites`);
    expect(res.status).toBe(401);
  });

  it("403s a member with READ listing invites", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "GET", `/${MAILBOX_ID}/invites`);
    expect(res.status).toBe(403);
  });

  it("lists invites for the owner", async () => {
    await seedInvite();
    const res = await request(asOwner(), "GET", `/${MAILBOX_ID}/invites`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { invites: { email: string }[] };
    expect(body.invites).toHaveLength(1);
    expect(body.invites[0]?.email).toBe("invitee@example.com");
  });

  it("deletes an invite", async () => {
    const id = await seedInvite();
    const res = await request(asOwner(), "DELETE", `/${MAILBOX_ID}/invites/${id}`);
    expect(res.status).toBe(204);
    const row = await db().query.mailboxInvite.findFirst({ where: eq(mailboxInvite.id, id) });
    expect(row).toBeUndefined();
  });

  it("403s a member without MANAGE deleting an invite", async () => {
    await grantMember(db(), Perm.READ);
    const id = await seedInvite();
    const res = await request(asMember(), "DELETE", `/${MAILBOX_ID}/invites/${id}`);
    expect(res.status).toBe(403);
  });
});

const invite = (as: ReturnType<typeof asOwner>, body: object, mailboxId = MAILBOX_ID) =>
  request(as, "POST", `/${mailboxId}/invites`, body);

describe("POST /:id/invites", () => {
  it("401s an anonymous caller", async () => {
    const res = await invite(asAnon(), { email: "new@elsewhere.test", read: true });
    expect(res.status).toBe(401);
  });

  it("400s an invalid email", async () => {
    const res = await invite(asOwner(), { email: "bad@@address", read: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "bad_request" });
  });

  it("403s members with READ or WRITE but no MANAGE", async () => {
    await grantMember(db(), Perm.READ | Perm.WRITE);
    const res = await invite(asMember(), { email: "new@elsewhere.test", read: true });
    expect(res.status).toBe(403);
    expect(await db().query.mailboxInvite.findMany()).toHaveLength(0);
  });

  it("lets a member with MANAGE invite", async () => {
    await grantMember(db(), Perm.READ | Perm.MANAGE);
    const res = await invite(asMember(), { email: "new@elsewhere.test", read: true });
    expect(res.status).toBe(200);
    const row = await db().query.mailboxInvite.findFirst();
    expect(row?.invitedByUserId).toBe(member.id);
  });

  it("400s a non-group mailbox", async () => {
    const res = await invite(
      asOwner(),
      { email: "new@elsewhere.test", read: true },
      OTHER_MAILBOX_ID,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "Only group mailboxes can be shared.",
      code: "bad_request",
    });
  });

  it("400s an invite with no permission bit", async () => {
    const res = await invite(asOwner(), { email: "new@elsewhere.test" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Pick at least one permission." });
    expect(await db().query.mailboxInvite.findMany()).toHaveLength(0);
  });

  it("400s inviting the owner, whatever the case of the address", async () => {
    const res = await invite(asOwner(), { email: "Owner@Example.com", read: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "The owner already has full access." });
    expect(
      await db().query.mailboxMember.findFirst({ where: eq(mailboxMember.userId, OWNER_ID) }),
    ).toBeUndefined();
  });

  it("grants an existing account at once and leaves no invite row", async () => {
    await db().insert(mailboxInvite).values({
      id: "stale",
      mailboxId: MAILBOX_ID,
      email: outsider.email,
      perms: Perm.READ,
      invitedByUserId: OWNER_ID,
    });
    const res = await invite(asOwner(), { email: "Outsider@Example.com", read: true, write: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "member",
      member: {
        userId: OUTSIDER_ID,
        perms: Perm.READ | Perm.WRITE,
        email: outsider.email,
        name: "Outsider",
      },
    });
    const row = await db().query.mailboxMember.findFirst({
      where: and(eq(mailboxMember.mailboxId, MAILBOX_ID), eq(mailboxMember.userId, OUTSIDER_ID)),
    });
    expect(row?.perms).toBe(Perm.READ | Perm.WRITE);
    expect(await db().query.mailboxInvite.findMany()).toHaveLength(0);
  });

  it("409s an address that already belongs to a member and leaves their perms", async () => {
    await grantMember(db(), Perm.READ);
    const res = await invite(asOwner(), { email: member.email, read: true, manage: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error:
        "That person is already a member of this mailbox. Change their permissions in the member list.",
      code: "conflict",
    });
    const row = await db().query.mailboxMember.findFirst({
      where: and(eq(mailboxMember.mailboxId, MAILBOX_ID), eq(mailboxMember.userId, member.id)),
    });
    expect(row?.perms).toBe(Perm.READ);
  });

  it("400s a manager inviting their own address, and keeps their MANAGE", async () => {
    await grantMember(db(), Perm.READ | Perm.MANAGE);
    const res = await invite(asMember(), { email: member.email.toUpperCase(), read: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "You can't invite yourself." });
    const row = await db().query.mailboxMember.findFirst({
      where: and(eq(mailboxMember.mailboxId, MAILBOX_ID), eq(mailboxMember.userId, member.id)),
    });
    expect(row?.perms).toBe(Perm.READ | Perm.MANAGE);
  });

  it("stores an invite for an unknown address, lowercased", async () => {
    const res = await invite(asOwner(), { email: "New@Elsewhere.Test", read: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      invite: { id: string; email: string; perms: number; createdAt: string };
    };
    expect(body.status).toBe("invited");
    expect(body.invite).toMatchObject({ email: "new@elsewhere.test", perms: Perm.READ });
    expect(Number.isNaN(Date.parse(body.invite.createdAt))).toBe(false);
    const rows = await db().query.mailboxInvite.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: body.invite.id,
      mailboxId: MAILBOX_ID,
      email: "new@elsewhere.test",
      invitedByUserId: OWNER_ID,
    });
  });

  it("re-posting updates the stored invite's perms and keeps its id", async () => {
    const first = (await (
      await invite(asOwner(), { email: "new@elsewhere.test", read: true })
    ).json()) as { invite: { id: string; createdAt: string } };
    const res = await invite(asOwner(), { email: "new@elsewhere.test", read: true, write: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { invite: { id: string; perms: number; createdAt: string } };
    expect(body.invite).toMatchObject({
      id: first.invite.id,
      createdAt: first.invite.createdAt,
      perms: Perm.READ | Perm.WRITE,
    });
    const rows = await db().query.mailboxInvite.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.perms).toBe(Perm.READ | Perm.WRITE);
  });

  it("materializes into a membership with the invited perms once the account exists", async () => {
    await invite(asOwner(), { email: "late@example.com", read: true, write: true });
    await db().insert(user).values({ id: "user-late", name: "Late", email: "late@example.com" });
    await materializeInvites(db(), "user-late");
    const row = await db().query.mailboxMember.findFirst({
      where: and(eq(mailboxMember.mailboxId, MAILBOX_ID), eq(mailboxMember.userId, "user-late")),
    });
    expect(row?.perms).toBe(Perm.READ | Perm.WRITE);
    expect(await db().query.mailboxInvite.findMany()).toHaveLength(0);
    const list = await request(asOwner(), "GET", `/${MAILBOX_ID}/members`);
    const body = (await list.json()) as { members: { userId: string }[] };
    expect(body.members.map((m) => m.userId)).toContain("user-late");
  });

  it("lists the pending invite and revokes it", async () => {
    await invite(asOwner(), { email: "new@elsewhere.test", manage: true });
    const list = (await (await request(asOwner(), "GET", `/${MAILBOX_ID}/invites`)).json()) as {
      invites: { id: string; email: string; perms: number }[];
    };
    expect(list.invites).toEqual([
      expect.objectContaining({ email: "new@elsewhere.test", perms: Perm.MANAGE }),
    ]);
    const del = await request(asOwner(), "DELETE", `/${MAILBOX_ID}/invites/${list.invites[0]?.id}`);
    expect(del.status).toBe(204);
    expect(await db().query.mailboxInvite.findMany()).toHaveLength(0);
  });
});
