// App passwords: per-mailbox secrets for IMAP clients (schema: app_password).
// Generation and hashing live here so the settings API and the IMAP login path
// agree on the format. The plaintext is shown once; only the scrypt hash
// (Better Auth's hasher, same as account passwords) is stored.
/* eslint-disable no-await-in-loop -- candidate hashes are verified one at a time on purpose */

import type { DB } from "@cfmail/db";
import { appPassword, domain, mailbox, user } from "@cfmail/db/schema";
import { has, isBanActive, Perm } from "@cfmail/shared/permissions";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { and, eq, or } from "drizzle-orm";
import { AppError } from "./errors.ts";
import { getDqsConfig, lookupAuthBl } from "./mail/dnsbl.ts";
import { resolveAccess } from "./permissions.ts";
import { enforceRateLimit, refundRateLimit } from "./rate-limit.ts";

// No 0/1/i/l/o so the password survives being read aloud or retyped.
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const LENGTH = 20;

export function generateAppPassword(): string {
  const bytes = new Uint8Array(LENGTH);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < LENGTH; i++) {
    out += ALPHABET[bytes[i]! % ALPHABET.length];
    if (i % 5 === 4 && i < LENGTH - 1) out += "-";
  }
  return out;
}

// Clients (and people) drop or add the dashes; compare on the bare secret.
export function normalizeAppPassword(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function hashAppPassword(password: string): Promise<string> {
  return hashPassword(normalizeAppPassword(password));
}

export interface AppPasswordLogin {
  // The app_password row that matched — callers that cache a verified login
  // re-check this id instead of paying for scrypt again.
  id: string;
  userId: string;
  mailboxId: string;
  address: string;
  perms: number;
}

// Which transport is logging in. Scrypt makes every attempt expensive, so each
// transport throttles under its own bucket: IMAP logs in once per session and
// wants a tight ceiling, while a stateless transport re-authenticates far more
// often and would trip IMAP's limit within a minute.
export interface LoginThrottle {
  scope: string;
  max: number;
  ipMax: number;
}

const IMAP_THROTTLE: LoginThrottle = { scope: "imap-login", max: 10, ipMax: 30 };
const THROTTLE_WINDOW_MS = 15 * 60 * 1000;

// IMAP login: `username` is the mailbox address (or the user's sign-in email),
// `password` an app password issued for that user+mailbox. Access and bans are
// re-checked on every login, so a revoked membership or a banned account stops
// working immediately. Throttled per client IP and per username from that IP —
// keying the username alone would let anyone lock its owner out with bogus
// attempts. Every attempt is counted up front (bounding scrypt work, even for
// parallel connections) and a successful login gives its hits back, so clients
// that reconnect often never trip the limit.
export async function loginWithAppPassword(
  db: DB,
  username: string,
  password: string,
  clientIp: string | null,
  throttle: LoginThrottle = IMAP_THROTTLE,
): Promise<AppPasswordLogin | null> {
  const name = username.trim().toLowerCase();
  const secret = normalizeAppPassword(password);
  if (!name || !secret) return null;
  const nameKey = clientIp ? `${name}|${clientIp}` : name;
  const ipScope = `${throttle.scope}-ip`;
  await enforceRateLimit(db, throttle.scope, nameKey, throttle.max, THROTTLE_WINDOW_MS);
  if (clientIp) {
    await enforceRateLimit(db, ipScope, clientIp, throttle.ipMax, THROTTLE_WINDOW_MS);
    // Spamhaus AuthBL: hosts seen brute-forcing mail credentials elsewhere. Our
    // own rate limit only reacts after 30 attempts from this IP; AuthBL turns
    // those away on the first one. Best-effort — an unset key or a failed lookup
    // simply doesn't block anyone.
    const dqs = await getDqsConfig(db);
    if (dqs && (await lookupAuthBl(dqs.key, clientIp))) {
      throw new AppError("forbidden", "This network is blocked for credential abuse.");
    }
  }

  const at = name.indexOf("@");
  const localPart = at === -1 ? name : name.slice(0, at);
  const domainName = at === -1 ? "" : name.slice(at + 1);

  const candidates = await db
    .select({
      id: appPassword.id,
      userId: appPassword.userId,
      mailboxId: appPassword.mailboxId,
      hash: appPassword.hash,
      localPart: mailbox.localPart,
      domainName: domain.name,
      banned: user.banned,
      banExpires: user.banExpires,
    })
    .from(appPassword)
    .innerJoin(mailbox, eq(mailbox.id, appPassword.mailboxId))
    .innerJoin(domain, eq(domain.id, mailbox.domainId))
    .innerJoin(user, eq(user.id, appPassword.userId))
    .where(
      or(and(eq(mailbox.localPart, localPart), eq(domain.name, domainName)), eq(user.email, name)),
    )
    .limit(20);

  for (const c of candidates) {
    if (!(await verifyPassword({ hash: c.hash, password: secret }))) continue;
    if (isBanActive(c)) throw new AppError("forbidden", "This account is suspended.");
    const access = await resolveAccess(db, c.userId, c.mailboxId);
    if (!access || !has(access.perms, Perm.READ)) {
      throw new AppError("forbidden", "Mailbox access has been revoked.");
    }
    await Promise.all([
      db.update(appPassword).set({ lastUsedAt: new Date() }).where(eq(appPassword.id, c.id)),
      refundRateLimit(db, throttle.scope, nameKey),
      clientIp ? refundRateLimit(db, ipScope, clientIp) : undefined,
    ]);
    return {
      id: c.id,
      userId: c.userId,
      mailboxId: c.mailboxId,
      address: `${c.localPart}@${c.domainName}`,
      perms: access.perms,
    };
  }
  return null;
}
