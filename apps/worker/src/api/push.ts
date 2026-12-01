import { NOTIFY_LEVELS } from "@cfmail/db/enums";
import { mailboxNotify, message, pushDevice, pushSubscription } from "@cfmail/db/schema";
import { Perm } from "@cfmail/shared/permissions";
import type { PushConfigDto, PushDeviceDto, PushPreviewDto } from "@cfmail/shared/responses";
import { registerPushDevice } from "@cfmail/shared/schemas";
import { and, desc, eq, ne, notInArray } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { getApnsConfig } from "../config.ts";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { getOrCreateVapid, mailAlertText } from "../mail/push.ts";
import { unreadByMailbox } from "../mail/thread-ops.ts";
import { requireUser } from "../middleware.ts";
import { accessibleMailboxIds, requirePerm } from "../permissions.ts";
import { clientIp, enforceRateLimit } from "../rate-limit.ts";
import { isBlockedHost } from "../ssrf.ts";
import { validate } from "./util.ts";

// Push endpoints are always public HTTPS hosts handed out by a browser push
// service. Reject anything else at registration so the fan-out fetch can never
// be steered at a non-HTTPS scheme, an IP literal, or a loopback/internal host.
const pushEndpoint = z
  .string()
  .url()
  .refine((u) => {
    let url: URL;
    try {
      url = new URL(u);
    } catch {
      return false;
    }
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    // Bracketed IPv6 literal or no dot (bare hostname) — never a real push
    // service. `isBlockedHost` additionally rejects loopback/private/reserved
    // targets in any IPv4 encoding (e.g. `127.1`, `0x7f000001`).
    if (host.includes(":") || !host.includes(".")) return false;
    if (isBlockedHost(host)) return false;
    return true;
  }, "endpoint must be a public https URL");

const subscribeBody = z.object({
  endpoint: pushEndpoint,
  keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
});

const lvl = z.enum(NOTIFY_LEVELS);
const MAX_DEVICES_PER_USER = 10;
const configBody = z.object({ high: lvl, normal: lvl, low: lvl });

export function pushRoutes() {
  const r = new Hono<AppBindings>()

    // Unbinds an app install on sign-out, even one whose session already
    // expired: holding the token proves it is that device, and no API ever
    // hands a token out. 204 whether or not it matched.
    .delete("/devices/:token", async (c) => {
      const db = dbFromCtx(c);
      await enforceRateLimit(db, "push-device-delete", clientIp(c.req.raw.headers), 20, 60_000);
      await db.delete(pushDevice).where(eq(pushDevice.token, c.req.param("token").toLowerCase()));
      return c.body(null, 204);
    })

    .use("*", requireUser)

    // VAPID application server key the browser needs to subscribe.
    .get("/key", async (c) => {
      const { publicKey } = await getOrCreateVapid(dbFromCtx(c));
      return c.json({ publicKey });
    })

    // Register (or refresh) this device's push subscription for the current user.
    .post("/subscribe", validate("json", subscribeBody), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const body = c.req.valid("json");
      await db
        .insert(pushSubscription)
        .values({
          id: crypto.randomUUID(),
          userId: u.id,
          endpoint: body.endpoint,
          p256dh: body.keys.p256dh,
          auth: body.keys.auth,
          userAgent: c.req.header("user-agent") ?? null,
        })
        .onConflictDoUpdate({
          target: pushSubscription.endpoint,
          set: { userId: u.id, p256dh: body.keys.p256dh, auth: body.keys.auth },
        });
      return c.json({ ok: true });
    })

    .post("/unsubscribe", validate("json", z.object({ endpoint: z.string() })), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const { endpoint } = c.req.valid("json");
      await db
        .delete(pushSubscription)
        .where(and(eq(pushSubscription.endpoint, endpoint), eq(pushSubscription.userId, u.id)));
      return c.body(null, 204);
    })

    // Per-mailbox notification config for this user. Each tier (high/normal/low)
    // maps to a style. Web Push treats an absent mailbox as off; iOS, which
    // raises its own alerts, treats it as never configured.
    .get("/mailboxes", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const rows = await db
        .select({
          mailboxId: mailboxNotify.mailboxId,
          high: mailboxNotify.high,
          normal: mailboxNotify.normal,
          low: mailboxNotify.low,
        })
        .from(mailboxNotify)
        .where(eq(mailboxNotify.userId, u.id));
      return c.json({ configs: rows });
    })

    .put("/mailboxes/:id", validate("json", configBody), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const id = c.req.param("id");
      const cfg = c.req.valid("json");
      await requirePerm(db, u.id, id, Perm.READ);
      // All-none is stored, not dropped: iOS alerts by default for a mailbox with
      // no row, so "silent" has to be a saved choice.
      await db
        .insert(mailboxNotify)
        .values({ mailboxId: id, userId: u.id, ...cfg })
        .onConflictDoUpdate({
          target: [mailboxNotify.mailboxId, mailboxNotify.userId],
          set: cfg,
        });
      return c.json({ ok: true });
    })

    // ─── APNs (iOS) ─────────────────────────────────────────────────────────

    .get("/config", async (c) => {
      const cfg = await getApnsConfig(dbFromCtx(c));
      return c.json({ apnsTopic: cfg?.bundleId ?? null } satisfies PushConfigDto);
    })

    // One row per app install: a token re-binds to whoever is signed in now.
    // A user keeps their MAX_DEVICES_PER_USER most recently registered.
    .put("/devices", validate("json", registerPushDevice), async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const body = c.req.valid("json");
      const others = and(eq(pushDevice.userId, u.id), ne(pushDevice.token, body.token));
      await db.batch([
        db
          .insert(pushDevice)
          .values({ id: crypto.randomUUID(), userId: u.id, ...body })
          .onConflictDoUpdate({
            target: pushDevice.token,
            set: {
              userId: u.id,
              environment: body.environment,
              bundleId: body.bundleId,
              updatedAt: new Date(),
            },
          }),
        db.delete(pushDevice).where(
          and(
            others,
            notInArray(
              pushDevice.id,
              db
                .select({ id: pushDevice.id })
                .from(pushDevice)
                .where(others)
                .orderBy(desc(pushDevice.updatedAt), desc(pushDevice.createdAt))
                .limit(MAX_DEVICES_PER_USER - 1),
            ),
          ),
        ),
      ]);
      const cfg = await getApnsConfig(db);
      return c.json({
        active: cfg !== null && body.bundleId === cfg.bundleId,
      } satisfies PushDeviceDto);
    })

    // What the iOS Notification Service Extension shows in place of the
    // generic alert APNs carried. Reads only; marks nothing.
    .get("/preview/:messageId", async (c) => {
      const db = dbFromCtx(c);
      const u = c.get("user")!;
      const m = await db.query.message.findFirst({
        where: eq(message.id, c.req.param("messageId")),
        columns: {
          mailboxId: true,
          fromName: true,
          fromAddr: true,
          subject: true,
          snippet: true,
          spamAuth: true,
        },
      });
      if (!m) throw new HTTPException(404, { message: "This message no longer exists." });
      await requirePerm(db, u.id, m.mailboxId, Perm.READ);
      const { title, body } = mailAlertText({
        fromName: m.fromName,
        fromAddr: m.fromAddr,
        subject: m.subject,
        unverified: m.spamAuth !== null && m.spamAuth.dmarc !== "pass",
      });
      const unread = await unreadByMailbox(
        db,
        u.id,
        await accessibleMailboxIds(db, u.id, { combinedView: true }),
      );
      let unreadTotal = 0;
      for (const n of unread.values()) unreadTotal += n;
      return c.json({
        title,
        subtitle: body,
        body: m.snippet,
        unreadTotal,
      } satisfies PushPreviewDto);
    });

  return r;
}
