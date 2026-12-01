import type { DB } from "@cfmail/db";
import type { PushEnvironment } from "@cfmail/db/enums";
import { pushDevice, systemConfig, user } from "@cfmail/db/schema";
import { and, eq, inArray, lte, or, sql } from "drizzle-orm";
import { type ApnsConfig, getApnsConfig, getConfig } from "../config.ts";
import { bytesToB64url } from "../lib/encoding.ts";
import { chunk } from "./thread-ops.ts";

// APNs delivery over token auth. Plain fetch: workerd speaks HTTP/1.1, but in
// production Cloudflare's proxy upgrades to the HTTP/2 APNs requires. No mail
// content goes to Apple, only ids; the app's Notification Service Extension
// fetches the wording itself. Never throws (invariant 8).

const HOSTS: Record<PushEnvironment, string> = {
  production: "https://api.push.apple.com",
  development: "https://api.sandbox.push.apple.com",
};

// Apple wants a provider token replaced between 20 and 60 minutes old and
// answers 429 TooManyProviderTokenUpdates when it changes faster, so every
// isolate signs with the one stored under APNS_TOKEN_KEY.
export const APNS_TOKEN_KEY = "apns_provider_token";
const TOKEN_TTL_SEC = 45 * 60;
const ALERT_TTL_SEC = 12 * 60 * 60;
const READ_TTL_SEC = 60 * 60;
const SEND_TIMEOUT_MS = 5_000;
const PAYLOAD_MAX_BYTES = 4096;

export type AlertStyle = "normal" | "important";

export interface ApnsAlert {
  mailboxId: string;
  mailboxAddress: string;
  threadId: string;
  messageId: string;
}

const nowSec = () => Math.floor(Date.now() / 1000);
const utf8 = (s: string) => new TextEncoder().encode(s);

export async function importApnsKey(keyP8: string): Promise<CryptoKey> {
  const b64 = keyP8.replace(/-----(BEGIN|END) PRIVATE KEY-----|\s+/g, "");
  const der = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
  ]);
}

interface ProviderToken {
  token: string;
  iat: number;
  keyId: string;
  teamId: string;
}

const isFresh = (t: ProviderToken | null, cfg: ApnsConfig, now: number): t is ProviderToken =>
  t !== null &&
  t.keyId === cfg.keyId &&
  t.teamId === cfg.teamId &&
  t.iat <= now &&
  now - t.iat < TOKEN_TTL_SEC;

function parseToken(raw: string | null): ProviderToken | null {
  if (!raw) return null;
  try {
    const t = JSON.parse(raw) as Partial<ProviderToken>;
    if (typeof t.token !== "string" || typeof t.iat !== "number") return null;
    return { token: t.token, iat: t.iat, keyId: String(t.keyId), teamId: String(t.teamId) };
  } catch {
    return null;
  }
}

async function mint(cfg: ApnsConfig, iat: number): Promise<ProviderToken> {
  const key = await importApnsKey(cfg.keyP8);
  const enc = (o: unknown) => bytesToB64url(utf8(JSON.stringify(o)).buffer as ArrayBuffer);
  const input = `${enc({ alg: "ES256", kid: cfg.keyId })}.${enc({ iss: cfg.teamId, iat })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(input));
  return { token: `${input}.${bytesToB64url(sig)}`, iat, keyId: cfg.keyId, teamId: cfg.teamId };
}

// The stored token while it is fresh; otherwise a new one, written only over
// the row this isolate read (compare-and-swap), so racing isolates all end up
// signing with whichever write won.
async function sharedToken(db: DB, cfg: ApnsConfig): Promise<ProviderToken> {
  const now = nowSec();
  const raw = await getConfig(db, APNS_TOKEN_KEY);
  const stored = parseToken(raw);
  if (isFresh(stored, cfg, now)) return stored;
  const minted = await mint(cfg, now);
  const value = JSON.stringify(minted);
  await db
    .insert(systemConfig)
    .values({ key: APNS_TOKEN_KEY, value, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: systemConfig.key,
      set: { value, updatedAt: new Date() },
      setWhere: raw === null ? sql`0` : eq(systemConfig.value, raw),
    });
  const won = parseToken(await getConfig(db, APNS_TOKEN_KEY));
  return isFresh(won, cfg, now) ? won : minted;
}

// Per isolate: the token in use, with the key that signed it (a key re-uploaded
// under the same ids is noticed here; the admin route drops the stored token),
// and the lookup in flight, so concurrent callers on a cold isolate share one.
let cached: (ProviderToken & { keyP8: string }) | null = null;
let pending: Promise<ProviderToken> | null = null;

async function providerToken(db: DB, cfg: ApnsConfig): Promise<string> {
  if (cached?.keyP8 === cfg.keyP8 && isFresh(cached, cfg, nowSec())) return cached.token;
  pending ??= sharedToken(db, cfg).finally(() => {
    pending = null;
  });
  const t = await pending;
  cached = { ...t, keyP8: cfg.keyP8 };
  return t.token;
}

// Apple says the token is past its hour: forget it here and in storage (only
// if no other isolate has replaced it yet), so the next push mints a new one.
async function dropToken(db: DB, token: string): Promise<void> {
  if (cached?.token === token) cached = null;
  await db
    .delete(systemConfig)
    .where(
      and(
        eq(systemConfig.key, APNS_TOKEN_KEY),
        sql`json_extract(${systemConfig.value}, '$.token') = ${token}`,
      ),
    );
}

interface Device {
  id: string;
  userId: string;
  token: string;
  environment: PushEnvironment;
}

// The users' devices for the configured app, leaving out users under a ban.
async function devicesOf(db: DB, cfg: ApnsConfig, userIds: string[]): Promise<Device[]> {
  const now = new Date();
  const parts = chunk([...new Set(userIds)]).map((part) =>
    db
      .select({
        id: pushDevice.id,
        userId: pushDevice.userId,
        token: pushDevice.token,
        environment: pushDevice.environment,
      })
      .from(pushDevice)
      .innerJoin(user, eq(user.id, pushDevice.userId))
      .where(
        and(
          inArray(pushDevice.userId, part),
          eq(pushDevice.bundleId, cfg.bundleId),
          or(eq(user.banned, false), lte(user.banExpires, now)),
        ),
      ),
  );
  return (await Promise.all(parts)).flat();
}

interface ApnsRequest {
  headers: Record<string, string>;
  payload: unknown;
}

// Every request to every device, each cut off after SEND_TIMEOUT_MS; prunes
// tokens Apple says are gone for good. A rejection is logged once per kind, not
// per device. Only ExpiredProviderToken replaces the token: re-signing cures
// nothing else, and a 429 means it already changes too often.
async function deliver(
  db: DB,
  cfg: ApnsConfig,
  devices: Device[],
  requests: (d: Device) => ApnsRequest[],
): Promise<void> {
  if (devices.length === 0) return;
  const jwt = await providerToken(db, cfg);
  const dead = new Set<string>();
  const failures = new Map<string, number>();
  const fail = (kind: string) => failures.set(kind, (failures.get(kind) ?? 0) + 1);
  await Promise.all(
    devices.flatMap((d) =>
      requests(d).map(async ({ headers, payload }) => {
        try {
          const res = await fetch(`${HOSTS[d.environment]}/3/device/${d.token}`, {
            method: "POST",
            headers: {
              authorization: `bearer ${jwt}`,
              "apns-topic": cfg.bundleId,
              ...headers,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          });
          if (res.ok) return;
          const reason = await res
            .json()
            .then((b) => (b as { reason?: string }).reason ?? "")
            .catch(() => "");
          if (
            res.status === 410 ||
            (res.status === 400 &&
              (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"))
          ) {
            dead.add(d.id);
            return;
          }
          fail(`${res.status} ${reason}`.trim());
        } catch (err) {
          fail(err instanceof Error ? err.name : "error");
        }
      }),
    ),
  );
  for (const [kind, n] of failures) console.error("apns rejected", kind, `x${n}`);
  if (failures.has("403 ExpiredProviderToken")) await dropToken(db, jwt);
  await Promise.all(
    chunk([...dead]).map((part) => db.delete(pushDevice).where(inArray(pushDevice.id, part))),
  );
}

// New-mail alert to each user's devices in the style their tiers resolved to.
export async function sendApnsAlert(
  db: DB,
  styles: Map<string, AlertStyle>,
  alert: ApnsAlert,
): Promise<void> {
  try {
    if (styles.size === 0) return;
    const cfg = await getApnsConfig(db);
    if (!cfg) return;
    const devices = await devicesOf(db, cfg, [...styles.keys()]);
    const collapse: Record<string, string> =
      utf8(alert.threadId).length <= 64 ? { "apns-collapse-id": alert.threadId } : {};
    await deliver(db, cfg, devices, (d) => [
      {
        headers: {
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(nowSec() + ALERT_TTL_SEC),
          ...collapse,
        },
        payload: {
          aps: {
            alert: { title: "New mail", body: alert.mailboxAddress },
            sound: "default",
            "mutable-content": 1,
            "thread-id": alert.mailboxId,
            "interruption-level":
              styles.get(d.userId) === "important" ? "time-sensitive" : "active",
          },
          kind: "mail",
          mailboxId: alert.mailboxId,
          threadId: alert.threadId,
          messageId: alert.messageId,
        },
      },
    ]);
  } catch (err) {
    console.error("sendApnsAlert failed", err);
  }
}

// The payloads of one read: the whole mailbox, or its thread ids split so each
// payload stays within APNs' 4 KB.
function readPayloads(mailboxId: string, threadIds?: string[]): object[] {
  const base = { aps: { "content-available": 1 }, kind: "read", mailboxId };
  if (!threadIds) return [base];
  const empty = utf8(JSON.stringify({ ...base, threadIds: [] })).length;
  const out: object[] = [];
  let ids: string[] = [];
  let bytes = empty;
  for (const id of threadIds) {
    const size = utf8(JSON.stringify(id)).length;
    if (ids.length > 0 && bytes + 1 + size > PAYLOAD_MAX_BYTES) {
      out.push({ ...base, threadIds: ids });
      ids = [];
      bytes = empty;
    }
    bytes += (ids.length > 0 ? 1 : 0) + size;
    ids.push(id);
  }
  out.push({ ...base, threadIds: ids });
  return out;
}

// Background push telling the users' devices to drop delivered alerts of the
// given threads (or, without threadIds, of the whole mailbox). One config and
// device lookup however many threads.
export async function sendApnsRead(
  db: DB,
  userIds: string[],
  target: { mailboxId: string; threadIds?: string[] },
): Promise<void> {
  try {
    if (userIds.length === 0) return;
    const cfg = await getApnsConfig(db);
    if (!cfg) return;
    const devices = await devicesOf(db, cfg, userIds);
    const headers = {
      "apns-push-type": "background",
      "apns-priority": "5",
      "apns-expiration": String(nowSec() + READ_TTL_SEC),
    };
    const requests = readPayloads(target.mailboxId, target.threadIds).map((payload) => ({
      headers,
      payload,
    }));
    await deliver(db, cfg, devices, () => requests);
  } catch (err) {
    console.error("sendApnsRead failed", err);
  }
}
