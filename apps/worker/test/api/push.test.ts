import {
  mailboxNotify,
  message,
  pushDevice,
  pushSubscription,
  systemConfig,
} from "@cfmail/db/schema";
import { Perm } from "@cfmail/shared/permissions";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pushRoutes } from "../../src/api/push.ts";
import { APNS_CONFIG_KEY, setConfig } from "../../src/config.ts";
import { getOrCreateVapid } from "../../src/mail/push.ts";
import { b64urlToBytes } from "../../src/mail/webpush.ts";
import { applyMigrationsOnce, db, mountApp, request, resetDb } from "../support/app.ts";
import {
  grantMember,
  MAILBOX_ID,
  MEMBER_ID,
  member,
  OTHER_MAILBOX_ID,
  OWNER_ID,
  outsider,
  owner,
  seedBase,
  seedThread,
} from "../support/seed.ts";

const asOwner = () => mountApp(pushRoutes, owner);

const sub = (endpoint = "https://push.example.com/abc") => ({
  endpoint,
  keys: { p256dh: "p256dh-key", auth: "auth-key" },
});

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
});

describe("push", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(mountApp(pushRoutes, null), "GET", "/key");
    expect(res.status).toBe(401);
  });

  it("returns a VAPID public key", async () => {
    const res = await request(asOwner(), "GET", "/key");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { publicKey: string };
    expect(body.publicKey.length).toBeGreaterThan(0);
  });

  it("hands racing first callers the one stored key, matching its private half", async () => {
    const keys = await Promise.all([1, 2, 3, 4].map(() => getOrCreateVapid(db())));
    expect(new Set(keys.map((k) => k.publicKey)).size).toBe(1);
    expect(new Set(keys.map((k) => k.privateJWK)).size).toBe(1);
    const pub = await crypto.subtle.importKey(
      "raw",
      b64urlToBytes(keys[0]!.publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["verify"],
    );
    const { x, y } = (await crypto.subtle.exportKey("jwk", pub)) as JsonWebKey;
    const priv = JSON.parse(keys[0]!.privateJWK) as JsonWebKey;
    expect([x, y]).toEqual([priv.x, priv.y]);
    const stored = await db()
      .select()
      .from(systemConfig)
      .where(eq(systemConfig.key, "vapid_private_jwk"));
    expect(stored.map((r) => r.value)).toEqual([keys[0]!.privateJWK]);
  });

  it("subscribes a device and upserts on the same endpoint", async () => {
    const ok = await request(asOwner(), "POST", "/subscribe", sub());
    expect(ok.status).toBe(200);
    const again = await request(asOwner(), "POST", "/subscribe", sub());
    expect(again.status).toBe(200);

    const rows = await db()
      .select()
      .from(pushSubscription)
      .where(eq(pushSubscription.userId, owner.id));
    expect(rows).toHaveLength(1);
  });

  it("rejects a non-https / private endpoint", async () => {
    const res = await request(asOwner(), "POST", "/subscribe", sub("http://localhost/x"));
    expect(res.status).toBe(400);
  });

  it("unsubscribes only the caller's matching endpoint", async () => {
    await request(asOwner(), "POST", "/subscribe", sub());
    const res = await request(asOwner(), "POST", "/unsubscribe", {
      endpoint: "https://push.example.com/abc",
    });
    expect(res.status).toBe(204);
    const rows = await db().select().from(pushSubscription);
    expect(rows).toHaveLength(0);
  });

  it("stores per-mailbox notify config and reads it back", async () => {
    const put = await request(asOwner(), "PUT", `/mailboxes/${MAILBOX_ID}`, {
      high: "important",
      normal: "normal",
      low: "none",
    });
    expect(put.status).toBe(200);

    const list = await request(asOwner(), "GET", "/mailboxes");
    const body = (await list.json()) as { configs: { mailboxId: string; high: string }[] };
    expect(body.configs).toHaveLength(1);
    expect(body.configs[0]).toMatchObject({ mailboxId: MAILBOX_ID, high: "important" });
  });

  it("keeps an all-none config as a saved choice", async () => {
    await request(asOwner(), "PUT", `/mailboxes/${MAILBOX_ID}`, {
      high: "important",
      normal: "normal",
      low: "none",
    });
    const off = await request(asOwner(), "PUT", `/mailboxes/${MAILBOX_ID}`, {
      high: "none",
      normal: "none",
      low: "none",
    });
    expect(off.status).toBe(200);
    const rows = await db().select().from(mailboxNotify);
    expect(rows).toMatchObject([{ high: "none", normal: "none", low: "none" }]);
  });

  it("forbids configuring a mailbox the user can't read", async () => {
    const res = await request(mountApp(pushRoutes, outsider), "PUT", `/mailboxes/${MAILBOX_ID}`, {
      high: "important",
      normal: "normal",
      low: "none",
    });
    expect(res.status).toBe(403);
  });

  it("lets a member with READ configure", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(mountApp(pushRoutes, member), "PUT", `/mailboxes/${MAILBOX_ID}`, {
      high: "important",
      normal: "normal",
      low: "none",
    });
    expect(res.status).toBe(200);
  });

  it("validates the notify config enum", async () => {
    const res = await request(asOwner(), "PUT", `/mailboxes/${MAILBOX_ID}`, {
      high: "loud",
      normal: "normal",
      low: "none",
    });
    expect(res.status).toBe(400);
  });
});

describe("push — APNs devices", () => {
  const BUNDLE = "dev.newspicel.cfmail";
  const TOKEN = "AB".repeat(32);
  const device = (over: Record<string, string> = {}) => ({
    token: TOKEN,
    environment: "production",
    bundleId: BUNDLE,
    ...over,
  });
  const configure = () =>
    setConfig(
      db(),
      APNS_CONFIG_KEY,
      JSON.stringify({ keyP8: "pem", keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: BUNDLE }),
    );

  afterEach(async () => {
    await db().delete(systemConfig).where(eq(systemConfig.key, APNS_CONFIG_KEY));
  });

  it("reports the configured topic, or null", async () => {
    const off = await request(asOwner(), "GET", "/config");
    expect(await off.json()).toEqual({ apnsTopic: null });
    await configure();
    const on = await request(asOwner(), "GET", "/config");
    expect(await on.json()).toEqual({ apnsTopic: BUNDLE });
  });

  it("registers a lowercased token, active only for the configured topic", async () => {
    const unconfigured = await request(asOwner(), "PUT", "/devices", device());
    expect(await unconfigured.json()).toEqual({ active: false });
    await configure();
    const res = await request(asOwner(), "PUT", "/devices", device());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ active: true });
    const other = await request(
      asOwner(),
      "PUT",
      "/devices",
      device({ bundleId: "com.other.app" }),
    );
    expect(await other.json()).toEqual({ active: false });
    const rows = await db().select().from(pushDevice);
    expect(rows).toMatchObject([{ userId: OWNER_ID, token: TOKEN.toLowerCase() }]);
  });

  it("re-binds a token to whoever registers it", async () => {
    await request(asOwner(), "PUT", "/devices", device());
    await request(
      mountApp(pushRoutes, member),
      "PUT",
      "/devices",
      device({ environment: "development" }),
    );
    const rows = await db().select().from(pushDevice);
    expect(rows).toMatchObject([{ userId: MEMBER_ID, environment: "development" }]);
  });

  it("rejects a malformed token", async () => {
    const res = await request(asOwner(), "PUT", "/devices", device({ token: "not-hex" }));
    expect(res.status).toBe(400);
  });

  it("deletes a device by its token alone, with or without a session, and always answers 204", async () => {
    await request(asOwner(), "PUT", "/devices", device());
    const unknown = await request(
      mountApp(pushRoutes, null),
      "DELETE",
      `/devices/${"cd".repeat(32)}`,
    );
    expect(unknown.status).toBe(204);
    expect(await db().select().from(pushDevice)).toHaveLength(1);
    const expired = await request(mountApp(pushRoutes, null), "DELETE", `/devices/${TOKEN}`);
    expect(expired.status).toBe(204);
    expect(await db().select().from(pushDevice)).toHaveLength(0);
  });

  it("rate-limits deleting devices without a session", async () => {
    const anon = mountApp(pushRoutes, null);
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) {
      // eslint-disable-next-line no-await-in-loop -- counted one at a time
      codes.push((await request(anon, "DELETE", `/devices/${TOKEN}`)).status);
    }
    expect(codes.slice(0, 20).every((s) => s === 204)).toBe(true);
    expect(codes[20]).toBe(429);
  });

  it("keeps a user's 10 most recently registered devices", async () => {
    const tokens = Array.from({ length: 11 }, (_, i) => i.toString(16).padStart(64, "a"));
    await db()
      .insert(pushDevice)
      .values(
        tokens.slice(0, 10).map((token, i) => ({
          id: `d${i}`,
          userId: OWNER_ID,
          token,
          environment: "production" as const,
          bundleId: BUNDLE,
          updatedAt: new Date(Date.now() - (10 - i) * 60_000),
        })),
      );
    await request(asOwner(), "PUT", "/devices", device({ token: tokens[10]! }));
    const left = (await db().select().from(pushDevice)).map((d) => d.token).toSorted();
    expect(left).toEqual(tokens.slice(1).toSorted());
  });

  it("401s an anonymous caller", async () => {
    const res = await request(mountApp(pushRoutes, null), "PUT", "/devices", device());
    expect(res.status).toBe(401);
  });
});

describe("push — APNs preview", () => {
  it("returns Web Push's wording, the snippet and the All Mail unread total", async () => {
    const { messageId } = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    await seedThread(db(), OTHER_MAILBOX_ID, { unreadCount: 1 });
    await seedThread(db(), MAILBOX_ID, { unreadCount: 0 });
    await db()
      .update(message)
      .set({ spamAuth: { dmarc: "pass" } })
      .where(eq(message.id, messageId));
    const res = await request(asOwner(), "GET", `/preview/${messageId}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      title: "Sender <sender@elsewhere.test>",
      subtitle: "Hello",
      body: "Hello there",
      unreadTotal: 2,
    });
  });

  it("flags an unverified sender and an empty subject", async () => {
    const { messageId } = await seedThread(db());
    await db()
      .update(message)
      .set({ spamAuth: { dmarc: "fail" }, subject: "  ", fromName: null })
      .where(eq(message.id, messageId));
    const res = await request(asOwner(), "GET", `/preview/${messageId}`);
    expect(await res.json()).toMatchObject({
      title: "⚠ Unverified sender: sender@elsewhere.test",
      subtitle: "(no subject)",
    });
  });

  it("does not flag mail stored without auth results (filter off)", async () => {
    const { messageId } = await seedThread(db());
    const res = await request(asOwner(), "GET", `/preview/${messageId}`);
    expect(((await res.json()) as { title: string }).title).toBe("Sender <sender@elsewhere.test>");
  });

  it("marks nothing read", async () => {
    const { messageId } = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    await request(asOwner(), "GET", `/preview/${messageId}`);
    const row = await db().query.message.findFirst({ where: eq(message.id, messageId) });
    expect(row!.flags).toBe(0);
  });

  it("403s a caller without READ on the mailbox, 404s a missing message", async () => {
    const { messageId } = await seedThread(db());
    const denied = await request(mountApp(pushRoutes, outsider), "GET", `/preview/${messageId}`);
    expect(denied.status).toBe(403);
    const missing = await request(asOwner(), "GET", "/preview/nope");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: "This message no longer exists.",
      code: "not_found",
    });
  });

  it("lets a READ member preview", async () => {
    const { messageId } = await seedThread(db());
    await grantMember(db(), Perm.READ);
    const res = await request(mountApp(pushRoutes, member), "GET", `/preview/${messageId}`);
    expect(res.status).toBe(200);
  });
});
