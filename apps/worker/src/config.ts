import type { DB } from "@cfmail/db";
import { systemConfig } from "@cfmail/db/schema";
import { eq } from "drizzle-orm";
import { randomBase64 } from "./lib/encoding.ts";
import { importMasterKey } from "./mail/pgp.ts";

const SECRET_KEY = "auth_secret";
const PGP_MASTER_KEY = "pgp_master_key";
export const IMAP_HOST_KEY = "imap_host";
export const IMAP_PORT_KEY = "imap_port";
export const APNS_CONFIG_KEY = "apns_config";

export interface ApnsConfig {
  keyP8: string;
  keyId: string;
  teamId: string;
  bundleId: string;
}

export async function getConfig(db: DB, key: string): Promise<string | null> {
  const row = await db.query.systemConfig.findFirst({
    where: eq(systemConfig.key, key),
    columns: { value: true },
  });
  return row?.value ?? null;
}

export async function setConfig(db: DB, key: string, value: string): Promise<void> {
  await db
    .insert(systemConfig)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: systemConfig.key, set: { value, updatedAt: new Date() } });
}

// Returns the auth secret, generating + persisting one on first call.
// The INSERT-then-SELECT pattern handles concurrent isolates racing to
// initialise — only the first writer's value wins, others read it back.
export async function getOrCreateAuthSecret(db: DB): Promise<string> {
  const existing = await getConfig(db, SECRET_KEY);
  if (existing) return existing;
  const generated = randomBase64(32);
  await db
    .insert(systemConfig)
    .values({ key: SECRET_KEY, value: generated, updatedAt: new Date() })
    .onConflictDoNothing();
  const final = await getConfig(db, SECRET_KEY);
  if (!final) throw new Error("failed to persist auth secret");
  return final;
}

// Returns the gateway-PGP master key (CryptoKey) used to wrap mailbox private
// keys at rest, generating + persisting a 32-byte secret on first call. Same
// lazy-init/race pattern as the auth secret (invariant 7).
export async function getOrCreatePgpMasterKey(db: DB): Promise<CryptoKey> {
  let secret = await getConfig(db, PGP_MASTER_KEY);
  if (!secret) {
    await db
      .insert(systemConfig)
      .values({ key: PGP_MASTER_KEY, value: randomBase64(32), updatedAt: new Date() })
      .onConflictDoNothing();
    secret = await getConfig(db, PGP_MASTER_KEY);
    if (!secret) throw new Error("failed to persist pgp master key");
  }
  return importMasterKey(secret);
}

// The APNs token-signing key and ids an admin stored, or null while unset.
export async function getApnsConfig(db: DB): Promise<ApnsConfig | null> {
  const raw = await getConfig(db, APNS_CONFIG_KEY);
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<ApnsConfig>;
    if (!c.keyP8 || !c.keyId || !c.teamId || !c.bundleId) return null;
    return { keyP8: c.keyP8, keyId: c.keyId, teamId: c.teamId, bundleId: c.bundleId };
  } catch {
    return null;
  }
}

// The IMAP endpoint an admin configured (the Spectrum app's hostname), or null
// while unset — the settings UI then shows app passwords without a host.
export async function getImapConnection(db: DB): Promise<{ host: string; port: number } | null> {
  const host = await getConfig(db, IMAP_HOST_KEY);
  if (!host) return null;
  const port = Number(await getConfig(db, IMAP_PORT_KEY));
  return { host, port: Number.isInteger(port) && port > 0 ? port : 993 };
}
