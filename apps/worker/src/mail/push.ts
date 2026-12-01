import type { DB } from "@cfmail/db";
import type { AiPriority } from "@cfmail/db/enums";
import { mailboxNotify, pushSubscription, systemConfig } from "@cfmail/db/schema";
import { APNS_DEFAULT_TIERS } from "@cfmail/shared/push";
import { and, eq, inArray } from "drizzle-orm";
import { getConfig } from "../config.ts";
import { bytesToB64url } from "../lib/encoding.ts";
import { safeRedirectFetch } from "../ssrf.ts";
import { type AlertStyle, sendApnsAlert } from "./apns.ts";
import { chunk } from "./thread-ops.ts";
import { b64urlToBytes, buildPushRequest } from "./webpush.ts";

const VAPID_PRIVATE = "vapid_private_jwk";
// Anonymous contact required by the VAPID spec; never receives mail.
const ADMIN_CONTACT = "mailto:push@cfmail.invalid";

export interface VapidKeys {
  publicKey: string;
  privateJWK: string;
}

// Returns the server VAPID key pair, generating + persisting one on first call.
// Only the private JWK is stored (its x/y are the public key), written
// if-absent and read back, so racing first calls all hand out the one key the
// server signs with.
export async function getOrCreateVapid(db: DB): Promise<VapidKeys> {
  let privateJWK = await getConfig(db, VAPID_PRIVATE);
  if (!privateJWK) {
    const keypair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", keypair.privateKey)) as JsonWebKey;
    await db
      .insert(systemConfig)
      .values({
        key: VAPID_PRIVATE,
        value: JSON.stringify({ alg: "ES256", ...jwk }),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    privateJWK = await getConfig(db, VAPID_PRIVATE);
    if (!privateJWK) throw new Error("failed to persist VAPID key");
  }
  const { x, y } = JSON.parse(privateJWK) as JsonWebKey;
  const raw = new Uint8Array([0x04, ...b64urlToBytes(x!), ...b64urlToBytes(y!)]);
  return { publicKey: bytesToB64url(raw.buffer), privateJWK };
}
// The encrypted payload a service worker renders. `threadId` is the stable tag
// peers use to dismiss/coalesce a notification per thread. `mailboxId` marks
// new-mail alerts so a mailbox-wide "mark all as read" can sweep them; reminders
// omit it and stay put — they aren't unread mail.
export type PushPayload = {
  title: string;
  body: string;
  url: string;
  threadId: string;
  mailboxId?: string;
  // Resolved notification style the SW renders. "important" is sticky/vibrates.
  level?: "normal" | "important";
};

export interface MailNotification extends Omit<PushPayload, "level"> {
  mailboxId: string;
  mailboxAddress: string;
  messageId: string;
  userIds: string[];
  // AI-judged priority of the message; resolved per-user against the mailbox's
  // per-tier config to pick the notification style (or skip).
  priority: AiPriority;
}

// A new-mail alert's wording, shared by Web Push and the APNs preview the iOS
// extension fetches. `unverified` (stored auth without dmarc=pass) is surfaced
// so a spoofed From isn't rendered as a trusted sender.
export function mailAlertText(m: {
  fromName: string | null | undefined;
  fromAddr: string;
  subject: string | null | undefined;
  unverified: boolean;
}): { title: string; body: string } {
  const sender = m.fromName ? `${m.fromName} <${m.fromAddr}>` : m.fromAddr;
  return {
    title: m.unverified ? `⚠ Unverified sender: ${sender}` : sender,
    body: m.subject?.trim() ? m.subject : "(no subject)",
  };
}

// Best-effort push fan-out to every device of the given users; prunes
// subscriptions the push service has retired (404/410). Never throws — a push
// failure must not fail the operation that triggered it.
export async function pushToUsers(db: DB, userIds: string[], payload: PushPayload): Promise<void> {
  try {
    if (userIds.length === 0) return;

    const subs = (
      await Promise.all(
        chunk(userIds).map((part) =>
          db
            .select({
              id: pushSubscription.id,
              endpoint: pushSubscription.endpoint,
              p256dh: pushSubscription.p256dh,
              auth: pushSubscription.auth,
            })
            .from(pushSubscription)
            .where(inArray(pushSubscription.userId, part)),
        ),
      )
    ).flat();
    if (subs.length === 0) return;

    const { publicKey, privateJWK } = await getOrCreateVapid(db);
    const dead: string[] = [];

    await Promise.all(
      subs.map(async (sub) => {
        try {
          const { endpoint, headers, body } = await buildPushRequest({
            privateJWK,
            publicKey,
            subscription: {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            payload,
            ttl: 12 * 60 * 60,
            urgency: "high",
            adminContact: ADMIN_CONTACT,
          });
          // Endpoints are validated at registration, but re-guard each hop:
          // a push host that 302s elsewhere must not steer us at an internal
          // target (blind status-only oracle otherwise).
          const res = await safeRedirectFetch(new URL(endpoint), { method: "POST", headers, body });
          if ("blocked" in res) return;
          if (res.status === 404 || res.status === 410) dead.push(sub.id);
          else if (!res.ok) {
            // Surface rejections (bad VAPID, bad encoding, …) in `wrangler tail`
            // — these were silently dropped before, hiding delivery failures.
            const detail = (await res.text().catch(() => "")).slice(0, 200);
            console.error("push rejected", res.status, new URL(endpoint).hostname, detail);
          }
        } catch (err) {
          console.error("push send failed", err);
        }
      }),
    );

    await Promise.all(
      chunk(dead).map((part) =>
        db.delete(pushSubscription).where(inArray(pushSubscription.id, part)),
      ),
    );
  } catch (err) {
    console.error("pushToUsers failed", err);
  }
}

// Push fan-out gated on each user's per-mailbox config. The message's AI
// priority selects which configured tier (high/normal/low) applies; each user's
// tier value maps to a notification style — "none" skips them, otherwise we fan
// out with the resolved "normal"/"important" style. Web Push needs a saved row;
// APNs falls back to APNS_DEFAULT_TIERS without one. Never throws (invariant 8).
export async function notifyMailbox(db: DB, n: MailNotification): Promise<void> {
  try {
    if (n.userIds.length === 0) return;

    const rows = (
      await Promise.all(
        chunk(n.userIds).map((part) =>
          db
            .select({
              userId: mailboxNotify.userId,
              high: mailboxNotify.high,
              normal: mailboxNotify.normal,
              low: mailboxNotify.low,
            })
            .from(mailboxNotify)
            .where(
              and(eq(mailboxNotify.mailboxId, n.mailboxId), inArray(mailboxNotify.userId, part)),
            ),
        ),
      )
    ).flat();
    const saved = new Map(rows.map((r) => [r.userId, r]));

    const byStyle: Record<AlertStyle, string[]> = { normal: [], important: [] };
    const apns = new Map<string, AlertStyle>();
    for (const userId of n.userIds) {
      const row = saved.get(userId);
      const web = row?.[n.priority];
      if (web && web !== "none") byStyle[web].push(userId);
      const style = (row ?? APNS_DEFAULT_TIERS)[n.priority];
      if (style !== "none") apns.set(userId, style);
    }

    const payload = {
      title: n.title,
      body: n.body,
      url: n.url,
      threadId: n.threadId,
      mailboxId: n.mailboxId,
    };
    await Promise.all([
      ...(["normal", "important"] as const)
        .filter((style) => byStyle[style].length > 0)
        .map((style) => pushToUsers(db, byStyle[style], { ...payload, level: style })),
      sendApnsAlert(db, apns, {
        mailboxId: n.mailboxId,
        mailboxAddress: n.mailboxAddress,
        threadId: n.threadId,
        messageId: n.messageId,
      }),
    ]);
  } catch (err) {
    console.error("notifyMailbox failed", err);
  }
}
