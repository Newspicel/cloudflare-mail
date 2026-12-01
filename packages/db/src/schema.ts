import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import {
  AI_CATEGORIES,
  AI_PRIORITIES,
  BLOCK_ENTRY_TYPES,
  BLOCK_REQUEST_STATUS,
  CONTACT_KEY_SOURCES,
  EDITOR_FORMATS,
  IMAP_FOLDER_KINDS,
  MAILBOX_TYPES,
  MESSAGE_DIRECTIONS,
  NOTIFY_LEVELS,
  PGP_KEY_EVENTS,
  PGP_MODES,
  PGP_VERIFY,
  PUSH_ENVIRONMENTS,
  QUOTE_KINDS,
  REMINDER_KINDS,
  REMINDER_STATUSES,
  RULE_CONDITION_MODES,
  type RuleField,
  type RuleOp,
  SERVICE_MODES,
  SPAM_FILTER_LEVELS,
  SPAM_VERDICTS,
  USER_ROLES,
} from "./enums.ts";

// JSON shapes stored on the `rule` table. A condition matches one message field
// with one operator; an action is a discriminated union keyed by `type` (only
// applyLabel/moveFolder carry a target id).
export type RuleCondition = { field: RuleField; op: RuleOp; value: string };
export type RuleAction =
  | { type: "applyLabel"; labelId: string }
  | { type: "moveFolder"; folderId: string }
  | { type: "markRead" }
  | { type: "markSpam" }
  | { type: "forward"; to: string }
  | { type: "autoReply"; subject?: string; body: string }
  | { type: "hardBlock" }
  | { type: "stopProcessing" };

const now = sql`(unixepoch())`;

// Timestamp column helpers. Drizzle column builders are stateful, so these are
// factory functions (fresh builder per call) rather than shared instances —
// the createdAt/updatedAt pattern repeats across nearly every table.
const createdAt = () => integer("created_at", { mode: "timestamp" }).notNull().default(now);
const updatedAt = () => integer("updated_at", { mode: "timestamp" }).notNull().default(now);
/** createdAt + updatedAt as a spreadable pair: `{ ...timestamps() }`. */
const timestamps = () => ({ createdAt: createdAt(), updatedAt: updatedAt() });

// ─── System config (lazy-init: auth secret, from-address, etc.) ─────────────

export const systemConfig = sqliteTable("system_config", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: updatedAt(),
});

// ─── Better Auth (with admin + twoFactor plugin fields) ─────────────────────

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  // admin plugin
  role: text("role").notNull().default("user"),
  banned: integer("banned", { mode: "boolean" }).notNull().default(false),
  banReason: text("ban_reason"),
  banExpires: integer("ban_expires", { mode: "timestamp" }),
  // twoFactor plugin
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" }).notNull().default(false),
  // App-level user preferences (JSON string, see UserPrefs in @cfmail/shared).
  // Persisted via Better Auth additionalFields so it round-trips through the session.
  preferences: text("preferences"),
  ...timestamps(),
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    // admin plugin (impersonation)
    impersonatedBy: text("impersonated_by"),
    ...timestamps(),
  },
  (t) => [index("session_user_idx").on(t.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp" }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps(),
  },
  (t) => [index("account_user_idx").on(t.userId)],
);

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  ...timestamps(),
});

export const twoFactor = sqliteTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    verified: integer("verified", { mode: "boolean" }).default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: integer("locked_until", { mode: "timestamp" }),
  },
  (t) => [index("two_factor_user_idx").on(t.userId)],
);

// passkey plugin (WebAuthn). Keys are the Better Auth field names; column names
// stay snake_case via the casing config. credentialID is the authenticator's
// credential id; aaguid identifies the authenticator model (see settings UI).
export const passkey = sqliteTable(
  "passkey",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull().default(0),
    deviceType: text("device_type").notNull(),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull().default(false),
    transports: text("transports"),
    aaguid: text("aaguid"),
    createdAt: createdAt(),
  },
  (t) => [index("passkey_user_idx").on(t.userId)],
);

// ─── OAuth provider for MCP (jwt + @better-auth/mcp + @better-auth/cimd) ─────
//
// MCP clients sign in as the *user* through OAuth (authorization code + PKCE)
// and get a JWT audience-bound to /api/mcp. Clients register by Client ID
// Metadata Document, so `oauth_client` rows are created on first authorize and
// refreshed from the client's own URL. Array/JSON fields are JSON strings — the
// Drizzle adapter serializes them on SQLite.

// Signing keys for the access-token JWTs. The private key is encrypted with the
// auth secret by Better Auth before it is stored.
export const jwks = sqliteTable("jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  alg: text("alg"),
  crv: text("crv"),
  createdAt: createdAt(),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
});

export const oauthClient = sqliteTable(
  "oauth_client",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: integer("disabled", { mode: "boolean" }).default(false),
    skipConsent: integer("skip_consent", { mode: "boolean" }),
    enableEndSession: integer("enable_end_session", { mode: "boolean" }),
    subjectType: text("subject_type"),
    scopes: text("scopes"),
    clientCredentialsScopes: text("client_credentials_scopes"),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts"),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris"),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: integer("backchannel_logout_session_required", {
      mode: "boolean",
    }),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types"),
    responseTypes: text("response_types"),
    requirePKCE: integer("require_pkce", { mode: "boolean" }),
    dpopBoundAccessTokens: integer("dpop_bound_access_tokens", { mode: "boolean" }).default(false),
    referenceId: text("reference_id"),
    metadata: text("metadata"),
    createdAt: integer("created_at", { mode: "timestamp" }),
    updatedAt: integer("updated_at", { mode: "timestamp" }),
  },
  (t) => [index("oauth_client_user_idx").on(t.userId)],
);

export const oauthResource = sqliteTable("oauth_resource", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes"),
  customClaims: text("custom_claims"),
  dpopBoundAccessTokensRequired: integer("dpop_bound_access_tokens_required", {
    mode: "boolean",
  }).default(false),
  disabled: integer("disabled", { mode: "boolean" }).default(false),
  policyVersion: integer("policy_version").default(1),
  metadata: text("metadata"),
  createdAt: integer("created_at", { mode: "timestamp" }),
  updatedAt: integer("updated_at", { mode: "timestamp" }),
});

export const oauthClientResource = sqliteTable(
  "oauth_client_resource",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: "cascade" }),
    metadata: text("metadata"),
    createdAt: integer("created_at", { mode: "timestamp" }),
  },
  (t) => [
    index("oauth_client_resource_client_idx").on(t.clientId),
    index("oauth_client_resource_resource_idx").on(t.resourceId),
  ],
);

export const oauthRefreshToken = sqliteTable(
  "oauth_refresh_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => session.id, { onDelete: "set null" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    scopes: text("scopes").notNull(),
    authTime: integer("auth_time", { mode: "timestamp" }),
    confirmation: text("confirmation"),
    revoked: integer("revoked", { mode: "timestamp" }),
    rotatedAt: integer("rotated_at", { mode: "timestamp" }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: integer("rotation_replay_expires_at", { mode: "timestamp" }),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("oauth_refresh_token_client_idx").on(t.clientId),
    index("oauth_refresh_token_session_idx").on(t.sessionId),
    index("oauth_refresh_token_user_idx").on(t.userId),
    index("oauth_refresh_token_code_idx").on(t.authorizationCodeId),
  ],
);

export const oauthAccessToken = sqliteTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => session.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    refreshId: text("refresh_id").references(() => oauthRefreshToken.id, { onDelete: "cascade" }),
    scopes: text("scopes").notNull(),
    confirmation: text("confirmation"),
    revoked: integer("revoked", { mode: "timestamp" }),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("oauth_access_token_client_idx").on(t.clientId),
    index("oauth_access_token_session_idx").on(t.sessionId),
    index("oauth_access_token_user_idx").on(t.userId),
    index("oauth_access_token_code_idx").on(t.authorizationCodeId),
    index("oauth_access_token_refresh_idx").on(t.refreshId),
  ],
);

// A user's standing grant to one client. The MCP edge requires this row on
// every call, so deleting it (Settings → Connected apps) cuts the client off
// at once, whatever access token it still holds.
export const oauthConsent = sqliteTable(
  "oauth_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    scopes: text("scopes").notNull(),
    ...timestamps(),
  },
  (t) => [
    index("oauth_consent_client_idx").on(t.clientId),
    index("oauth_consent_user_idx").on(t.userId),
  ],
);

// Single-use ledger for client assertions (private_key_jwt); rows expire.
export const oauthClientAssertion = sqliteTable(
  "oauth_client_assertion",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("oauth_client_assertion_expires_idx").on(t.expiresAt)],
);

// Better Auth rate-limit storage (`rateLimit.storage: "database"` in the worker's
// auth.ts). Field names (key/count/lastRequest) are Better Auth's contract;
// `lastRequest` is a raw epoch-ms number, not a timestamp column.
export const rateLimit = sqliteTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: integer("last_request").notNull(),
});

// App-level fixed-window rate-limit counters (worker's rate-limit.ts). Separate
// from `rate_limit` because Better Auth prunes that table on its own (short)
// windows, which would reset longer app windows mid-flight. One row per key;
// `windowStart` is epoch ms. Stale rows are pruned by the cron.
export const rateLimitCounter = sqliteTable("rate_limit_counter", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  windowStart: integer("window_start").notNull(),
});

// ─── App-level user invites (admin-controlled signup) ───────────────────────

export const userInvite = sqliteTable(
  "user_invite",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    role: text("role", { enum: USER_ROLES }).notNull().default("user"),
    token: text("token").notNull().unique(),
    invitedByUserId: text("invited_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("user_invite_email_uq").on(t.email),
    index("user_invite_expires_idx").on(t.expiresAt),
  ],
);

// ─── Domains & mailboxes ────────────────────────────────────────────────────

export const domain = sqliteTable("domain", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  // Bitfield of MailboxKind (PERSONAL|GROUP|SERVICE|TEMP) — which mailbox
  // types may be hosted on this domain. 0 means none allowed.
  allowedKinds: integer("allowed_kinds").notNull().default(0),
  spfOk: integer("spf_ok", { mode: "boolean" }).notNull().default(false),
  dkimOk: integer("dkim_ok", { mode: "boolean" }).notNull().default(false),
  dmarcOk: integer("dmarc_ok", { mode: "boolean" }).notNull().default(false),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }),
  createdAt: createdAt(),
});

// Per-user permission to create mailboxes of given kinds on a given domain.
// Admins bypass this check entirely.
export const domainGrant = sqliteTable(
  "domain_grant",
  {
    domainId: text("domain_id")
      .notNull()
      .references(() => domain.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    allowedKinds: integer("allowed_kinds").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.domainId, t.userId] }),
    index("domain_grant_user_idx").on(t.userId),
  ],
);

export const mailbox = sqliteTable(
  "mailbox",
  {
    id: text("id").primaryKey(),
    domainId: text("domain_id")
      .notNull()
      .references(() => domain.id, { onDelete: "cascade" }),
    localPart: text("local_part").notNull(),
    displayName: text("display_name"),
    type: text("type", { enum: MAILBOX_TYPES }).notNull(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    signature: text("signature"),
    replyTo: text("reply_to"),
    // Spam filtering level: off | auth (SPF/DKIM/DMARC only) | standard (auth +
    // heuristics + DNSBL) | ai (standard + Workers AI on the gray zone).
    spamFilter: text("spam_filter", { enum: SPAM_FILTER_LEVELS }).notNull().default("standard"),
    // Monthly Workers AI token budget for spam classification; null = unlimited.
    // When exceeded, the ai level silently falls back to standard.
    spamAiTokenCap: integer("spam_ai_token_cap"),
    // Reader AI features (summary + category on inbound, smart reply, thread
    // summarize). Off by default; gated separately from spam so spend is opt-in.
    aiFeatures: integer("ai_features", { mode: "boolean" }).notNull().default(false),
    // Monthly Workers AI token budget for the reader features; null = unlimited.
    // When exceeded the features silently no-op (mail still delivers, ivt 8).
    aiTokenCap: integer("ai_token_cap"),
    // service mailboxes only — SHA-256 (hex) of the bearer API key. Null until a
    // key is issued; rotating replaces it (single key, instant cutover).
    serviceKeyHash: text("service_key_hash"),
    // service mailboxes only — "duplex" accepts inbound (poll via API);
    // "send" rejects inbound with a hard bounce. Ignored for other types.
    serviceMode: text("service_mode", { enum: SERVICE_MODES }).notNull().default("duplex"),
    // Gateway PGP policy (invariant 17): off | sign outbound | sign + encrypt.
    // The keypair below is held server-side; private key + passphrase are wrapped
    // at rest with the pgp_master_key (config.ts) and never returned via the API.
    pgpMode: text("pgp_mode", { enum: PGP_MODES }).notNull().default("off"),
    pgpPublicKey: text("pgp_public_key"),
    pgpPrivateKeyWrapped: text("pgp_private_key_wrapped"),
    pgpPassphraseWrapped: text("pgp_passphrase_wrapped"),
    pgpFingerprint: text("pgp_fingerprint"),
    // Auto-discover correspondent keys via Web Key Directory (outbound: before
    // encrypting to a recipient with no key; inbound: to verify a signed sender we
    // don't have). Outbound lookups reveal who you email to their provider, so
    // this is a toggle (default on).
    pgpAutoFetch: integer("pgp_auto_fetch", { mode: "boolean" }).notNull().default(true),
    // Keep this mailbox out of the combined "All Mail" view (list, folder counts
    // and the sidebar badge). The mailbox itself is untouched — open it directly
    // and everything is still there. Mailbox-level, so it applies to every user
    // the mailbox is shared with.
    excludeFromAll: integer("exclude_from_all", { mode: "boolean" }).notNull().default(false),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    // Background purge marker (admin empty/delete). "empty" drains the mailbox's
    // threads then clears; "delete" drains then drops the mailbox row. The cron
    // does the draining in bounded batches — a synchronous cascade-delete of a
    // large mailbox exceeds D1's per-statement limits. A delete-pending mailbox
    // is hidden from listings + receive routing and left out of the address
    // index, so its address frees at once and can be re-created while it drains.
    pendingPurge: text("pending_purge", { enum: ["empty", "delete"] }),
    // When pendingPurge was set: the drain's cutoff. Mail that arrives after it
    // belongs to the emptied mailbox's new life and is kept. Null iff
    // pendingPurge is null.
    pendingPurgeAt: integer("pending_purge_at", { mode: "timestamp" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("mailbox_domain_local_uq")
      .on(t.domainId, t.localPart)
      .where(sql`${t.pendingPurge} IS NOT 'delete'`),
    index("mailbox_owner_idx").on(t.ownerUserId),
    index("mailbox_expires_idx").on(t.expiresAt),
    index("mailbox_type_idx").on(t.type),
    uniqueIndex("mailbox_service_key_idx").on(t.serviceKeyHash),
    index("mailbox_pending_purge_idx").on(t.pendingPurge),
  ],
);

// Inbound-only aliases. Mail addressed to (domainId, localPart) is delivered
// into `targetMailboxId`. There is no mailbox row for the alias address, so it
// cannot send. Created e.g. when an admin deletes a mailbox but wants to keep
// receiving mail sent to its old address.
export const redirect = sqliteTable(
  "redirect",
  {
    id: text("id").primaryKey(),
    domainId: text("domain_id")
      .notNull()
      .references(() => domain.id, { onDelete: "cascade" }),
    localPart: text("local_part").notNull(),
    targetMailboxId: text("target_mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("redirect_domain_local_uq").on(t.domainId, t.localPart),
    index("redirect_target_idx").on(t.targetMailboxId),
  ],
);

export const mailboxMember = sqliteTable(
  "mailbox_member",
  {
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    perms: integer("perms").notNull().default(0),
    addedAt: integer("added_at", { mode: "timestamp" }).notNull().default(now),
  },
  (t) => [
    primaryKey({ columns: [t.mailboxId, t.userId] }),
    index("mailbox_member_user_idx").on(t.userId),
  ],
);

// Per-mailbox correspondent public keys. Used to encrypt outbound mail to a
// recipient and to verify inbound signatures. `source` records whether a key
// was imported by the owner or captured opportunistically (TOFU) from inbound
// signed/attached keys.
export const contactKey = sqliteTable(
  "contact_key",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    publicKey: text("public_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    source: text("source", { enum: CONTACT_KEY_SOURCES }).notNull().default("import"),
    // Whether the owner has confirmed this fingerprint out-of-band. Auto-captured
    // (tofu/wkd) keys start unverified; the badge reflects trust, not mere presence.
    verified: integer("verified", { mode: "boolean" }).notNull().default(false),
    // Key expiry parsed from the public key (null = no expiry). Used to warn before
    // encrypting to a dead key and to flag expired contacts in settings.
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("contact_key_mailbox_email_uq").on(t.mailboxId, t.email)],
);

// ─── Threads, messages, attachments ─────────────────────────────────────────

export const thread = sqliteTable(
  "thread",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    // The conversation's subject as people wrote it: the first non-automatic
    // message that had one. `subjectNorm` is its matching key.
    subject: text("subject").notNull().default(""),
    subjectNorm: text("subject_norm").notNull().default(""),
    lastMsgAt: integer("last_msg_at", { mode: "timestamp" }).notNull().default(now),
    msgCount: integer("msg_count").notNull().default(0),
    participants: text("participants", { mode: "json" })
      .$type<{ name?: string; address: string }[]>()
      .notNull()
      .default(sql`'[]'`),
    unreadCount: integer("unread_count").notNull().default(0),
    // AI summary/category of the latest inbound message, denormalized here so the
    // list query needs no join. Null until the best-effort AI job fills them in.
    aiSummary: text("ai_summary"),
    aiCategory: text("ai_category", { enum: AI_CATEGORIES }),
    aiPriority: text("ai_priority", { enum: AI_PRIORITIES }),
    trashed: integer("trashed", { mode: "boolean" }).notNull().default(false),
    // When the thread entered the trash; null unless trashed. The cron purges
    // threads trashed longer than the retention window.
    trashedAt: integer("trashed_at", { mode: "timestamp" }),
    spam: integer("spam", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("thread_mailbox_last_idx").on(t.mailboxId, t.lastMsgAt),
    index("thread_mailbox_subject_idx").on(t.mailboxId, t.subjectNorm, t.lastMsgAt),
    index("thread_mailbox_state_idx").on(t.mailboxId, t.trashed, t.spam),
    index("thread_trashed_at_idx").on(t.trashed, t.trashedAt),
  ],
);

export const message = sqliteTable(
  "message",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => thread.id, { onDelete: "cascade" }),
    direction: text("direction", { enum: MESSAGE_DIRECTIONS }).notNull(),
    messageIdHdr: text("message_id_hdr"),
    inReplyTo: text("in_reply_to"),
    references: text("references", { mode: "json" }).$type<string[]>(),
    fromName: text("from_name"),
    fromAddr: text("from_addr").notNull(),
    // Envelope recipient the message actually arrived at — differs from the
    // mailbox address when delivered via a redirect/alias. Null for outbound.
    deliveredTo: text("delivered_to"),
    toAddrs: text("to_addrs", { mode: "json" })
      .$type<{ name?: string; address: string }[]>()
      .notNull()
      .default(sql`'[]'`),
    ccAddrs: text("cc_addrs", { mode: "json" }).$type<{ name?: string; address: string }[]>(),
    bccAddrs: text("bcc_addrs", { mode: "json" }).$type<{ name?: string; address: string }[]>(),
    // Reply-To header of inbound mail, where a reply goes instead of From.
    // Null when absent and on rows stored before it was captured.
    replyToAddrs: text("reply_to_addrs", { mode: "json" }).$type<
      { name?: string; address: string }[]
    >(),
    subject: text("subject").notNull().default(""),
    // A vacation/out-of-office responder wrote it, not a person. Such replies
    // never stand in for a conversation (where it opens, its subject).
    autoReply: integer("auto_reply", { mode: "boolean" }).notNull().default(false),
    snippet: text("snippet").notNull().default(""),
    // Full plaintext body (HTML normalized to text), capped, for FTS body search.
    // Null on pre-migration rows; the raw message always lives in R2.
    bodyText: text("body_text"),
    // Best-effort Workers AI insights (inbound only; null until the job runs or
    // when AI features are off). `aiSummary` is a one-line gist for the list;
    // `aiCategory` is the auto-category chip.
    aiSummary: text("ai_summary"),
    aiCategory: text("ai_category", { enum: AI_CATEGORIES }),
    aiPriority: text("ai_priority", { enum: AI_PRIORITIES }),
    // Recipient names+addresses concatenated, so search matches To/Cc too.
    toText: text("to_text"),
    flags: integer("flags").notNull().default(0),
    // When Flag.TRASH was set; null while the flag is clear. Drives the trash
    // retention purge for messages trashed on their own.
    trashedAt: integer("trashed_at", { mode: "timestamp" }),
    receivedAt: integer("received_at", { mode: "timestamp" }),
    sentAt: integer("sent_at", { mode: "timestamp" }),
    rawR2Key: text("raw_r2_key"),
    sizeBytes: integer("size_bytes").notNull().default(0),
    // Exact byte length of the RFC 822 message IMAP serves (plaintext for
    // gateway-PGP mail, CRLF-normalized): RFC822.SIZE and SEARCH LARGER/SMALLER.
    // Null on rows stored before it was recorded.
    rfc822Size: integer("rfc822_size"),
    // Spam evaluation result (inbound only; null when filtering is off).
    spamVerdict: text("spam_verdict", { enum: SPAM_VERDICTS }),
    spamScore: integer("spam_score"),
    // Human-readable reasons that drive the warning banner.
    spamReasons: text("spam_reasons", { mode: "json" }).$type<string[]>(),
    // Summary of the parsed Authentication-Results header.
    spamAuth: text("spam_auth", { mode: "json" }).$type<{
      spf?: string;
      dkim?: string;
      dmarc?: string;
    }>(),
    // RFC 2369/8058 unsubscribe headers, captured at receive time. Their presence
    // is what flags a message as a newsletter in the UI. `listUnsubscribe` is the
    // raw List-Unsubscribe header (mailto:/https: targets); `listUnsubscribePost`
    // is the List-Unsubscribe-Post value ("List-Unsubscribe=One-Click") that marks
    // the sender as supporting one-click POST unsubscribe.
    listUnsubscribe: text("list_unsubscribe"),
    listUnsubscribePost: text("list_unsubscribe_post"),
    // One-time code found at delivery (mail/otp.ts), inbound only. `otpDomain`
    // is the site it's for; `otpOrigin` is set only when an authenticated
    // `OTP-Token` header (draft-goto-otp-token) bound it, not a body guess.
    otpCode: text("otp_code"),
    otpDomain: text("otp_domain"),
    otpOrigin: text("otp_origin"),
    // Gateway PGP (invariant 17). Inbound: whether the message arrived encrypted/
    // signed and the signature outcome (verify/signedBy). Outbound: whether we
    // signed/encrypted it. `plainR2Key` points at the decrypted .eml for inbound
    // encrypted mail — the body endpoint reads it so the reader shows plaintext
    // while the original ciphertext stays at rawR2Key.
    pgpEncrypted: integer("pgp_encrypted", { mode: "boolean" }).notNull().default(false),
    pgpSigned: integer("pgp_signed", { mode: "boolean" }).notNull().default(false),
    pgpVerify: text("pgp_verify", { enum: PGP_VERIFY }),
    pgpSignedBy: text("pgp_signed_by"),
    // Set when delivery auto-captured the sender's key (TOFU/WKD) for the first
    // time, or detected they signed with a different key than the one on file. The
    // reader shows a one-time banner; null once acknowledged isn't tracked (the
    // banner keys off the contact-key state, see message-view).
    pgpKeyEvent: text("pgp_key_event", { enum: PGP_KEY_EVENTS }),
    plainR2Key: text("plain_r2_key"),
    createdAt: createdAt(),
  },
  (t) => [
    index("message_mailbox_created_idx").on(t.mailboxId, t.createdAt),
    index("message_thread_idx").on(t.threadId),
    index("message_msgid_idx").on(t.messageIdHdr),
    index("message_trashed_at_idx").on(t.trashedAt).where(sql`${t.trashedAt} IS NOT NULL`),
  ],
);

export const attachment = sqliteTable(
  "attachment",
  {
    id: text("id").primaryKey(),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    r2Key: text("r2_key").notNull(),
    inline: integer("inline", { mode: "boolean" }).notNull().default(false),
    contentId: text("content_id"),
  },
  (t) => [index("attachment_message_idx").on(t.messageId)],
);

// Cached AI catch-up summary for a thread (on-demand). Kept in its own table so
// the bullets don't bloat every thread-list row. `msgCount` is the thread's
// message count when generated; the endpoint regenerates when it no longer
// matches (i.e. a message was added or removed), so an unchanged thread reuses
// the cached bullets instead of paying for the model again.
export const threadSummary = sqliteTable("thread_summary", {
  threadId: text("thread_id")
    .primaryKey()
    .references(() => thread.id, { onDelete: "cascade" }),
  bullets: text("bullets", { mode: "json" }).$type<string[]>().notNull(),
  msgCount: integer("msg_count").notNull(),
  updatedAt: updatedAt(),
});

// Cumulative Workers AI spam-classification usage per mailbox. `period`
// (YYYY-MM) lets the monthly cap reset without deleting rows.
export const mailboxSpamUsage = sqliteTable("mailbox_spam_usage", {
  mailboxId: text("mailbox_id")
    .primaryKey()
    .references(() => mailbox.id, { onDelete: "cascade" }),
  period: text("period").notNull().default(""),
  calls: integer("calls").notNull().default(0),
  tokensIn: integer("tokens_in").notNull().default(0),
  tokensOut: integer("tokens_out").notNull().default(0),
  updatedAt: updatedAt(),
});

// Cumulative Workers AI usage for the reader features (summary/category, smart
// reply, thread summarize) per mailbox. Mirrors `mailboxSpamUsage`; tracked
// separately so the reader cap and the spam cap don't share a budget.
export const mailboxAiUsage = sqliteTable("mailbox_ai_usage", {
  mailboxId: text("mailbox_id")
    .primaryKey()
    .references(() => mailbox.id, { onDelete: "cascade" }),
  period: text("period").notNull().default(""),
  calls: integer("calls").notNull().default(0),
  tokensIn: integer("tokens_in").notNull().default(0),
  tokensOut: integer("tokens_out").notNull().default(0),
  updatedAt: updatedAt(),
});

export const label = sqliteTable(
  "label",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color").notNull().default("#64748b"),
  },
  (t) => [uniqueIndex("label_mailbox_name_uq").on(t.mailboxId, t.name)],
);

export const messageLabel = sqliteTable(
  "message_label",
  {
    messageId: text("message_id")
      .notNull()
      .references(() => message.id, { onDelete: "cascade" }),
    labelId: text("label_id")
      .notNull()
      .references(() => label.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.labelId] }),
    index("message_label_label_idx").on(t.labelId),
  ],
);

// ─── Custom folders ─────────────────────────────────────────────────────────

// User-level folders, not tied to any mailbox. A thread can be filed into one
// from any mailbox the user can read; the assignment lives in `thread_folder`.
export const folder = sqliteTable(
  "folder",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color").notNull().default("#64748b"),
    // Manual sidebar ordering; ties broken by createdAt.
    position: integer("position").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("folder_user_name_uq").on(t.userId, t.name),
    index("folder_user_idx").on(t.userId),
  ],
);

// Per-user filing of a thread into a custom folder. Folders are user-scoped but
// threads live in (possibly shared) mailboxes, so the assignment is keyed by
// user: one person's filing never affects another's views. A thread sits in at
// most one folder per user (true "move", single location) — hence the
// (userId, threadId) primary key. Filed threads are hidden from that user's
// active mailbox views (inbox/sent/marked).
export const threadFolder = sqliteTable(
  "thread_folder",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => thread.id, { onDelete: "cascade" }),
    folderId: text("folder_id")
      .notNull()
      .references(() => folder.id, { onDelete: "cascade" }),
    filedAt: integer("filed_at", { mode: "timestamp" }).notNull().default(now),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.threadId] }),
    index("thread_folder_folder_idx").on(t.folderId),
    index("thread_folder_thread_idx").on(t.threadId),
  ],
);

// ─── Inbound rules / filters ────────────────────────────────────────────────

// Per-mailbox automation: when an inbound message matches `conditions`, apply
// `actions` (label, file to folder, mark read/spam, hard-block). Belongs to
// exactly one mailbox; `createdBy` records the owner so the user-scoped
// moveFolder action knows whose `thread_folder` to write (invariant 17).
// Evaluated in mail/rules.ts, ordered by `priority` asc.
export const rule = sqliteTable(
  "rule",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    conditions: text("conditions", { mode: "json" })
      .$type<RuleCondition[]>()
      .notNull()
      .default(sql`'[]'`),
    conditionMode: text("condition_mode", { enum: RULE_CONDITION_MODES }).notNull().default("all"),
    actions: text("actions", { mode: "json" }).$type<RuleAction[]>().notNull().default(sql`'[]'`),
    // Evaluation order; lower runs first, ties broken by createdAt.
    priority: integer("priority").notNull().default(0),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("rule_mailbox_name_uq").on(t.mailboxId, t.name),
    index("rule_mailbox_priority_idx").on(t.mailboxId, t.enabled, t.priority, t.createdAt),
  ],
);

// Audit/throttle ledger for rule-driven outbound sends (forward + autoReply).
// Two reads off this: a per-(rule, recipient) lookup powers the vacation
// responder's "reply at most once per sender per window", and a per-mailbox
// count over a recent window caps the auto-send rate (anti-relay backstop).
// Rows are best-effort; a missing row just means we might send once more.
export const ruleSendLog = sqliteTable(
  "rule_send_log",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    ruleId: text("rule_id")
      .notNull()
      .references(() => rule.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["forward", "autoReply"] }).notNull(),
    recipient: text("recipient").notNull(),
    sentAt: createdAt(),
  },
  (t) => [
    index("rule_send_log_mailbox_sent_idx").on(t.mailboxId, t.sentAt),
    index("rule_send_log_rule_recipient_idx").on(t.ruleId, t.recipient, t.sentAt),
  ],
);

export const mailboxInvite = sqliteTable(
  "mailbox_invite",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    perms: integer("perms").notNull().default(0),
    invitedByUserId: text("invited_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("mailbox_invite_mailbox_email_uq").on(t.mailboxId, t.email),
    index("mailbox_invite_email_idx").on(t.email),
  ],
);

// Server-persisted compose drafts. A draft is not a message until sent; on
// send it flows through the normal outbound path and the draft row is deleted.
export const draft = sqliteTable(
  "draft",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Reply/forward threading context (the thread id is resolved at send time).
    inReplyTo: text("in_reply_to"),
    references: text("references", { mode: "json" }).$type<string[]>(),
    // Sender override — a plus-alias of the mailbox (e.g. "hi+tag@") chosen when
    // replying to mail delivered to that sub-address. Null = the mailbox's own
    // address. Validated against the mailbox at send time (mail/send.ts).
    fromAddress: text("from_address"),
    // Reply/forward quote source. The original message is re-quoted from its raw
    // `.eml` at send time (mail/quote.ts); persisting the ref lets a reopened
    // draft restore the quote it would otherwise lose.
    quoteMessageId: text("quote_message_id"),
    quoteKind: text("quote_kind", { enum: QUOTE_KINDS }),
    // Attachment ids of the quoted original the user removed from a forward;
    // the send leaves them out. Null = carry every one.
    quoteOmitAttachmentIds: text("quote_omit_attachment_ids", { mode: "json" }).$type<string[]>(),
    toAddrs: text("to_addrs", { mode: "json" })
      .$type<{ name?: string; address: string }[]>()
      .notNull()
      .default(sql`'[]'`),
    ccAddrs: text("cc_addrs", { mode: "json" }).$type<{ name?: string; address: string }[]>(),
    bccAddrs: text("bcc_addrs", { mode: "json" }).$type<{ name?: string; address: string }[]>(),
    subject: text("subject").notNull().default(""),
    body: text("body").notNull().default(""),
    markdown: integer("markdown", { mode: "boolean" }).notNull().default(false),
    // Body editor format. `markdown` is kept in sync (= format === "markdown")
    // for back-compat; new code reads `format`.
    format: text("format", { enum: EDITOR_FORMATS }).notNull().default("text"),
    attachments: text("attachments", { mode: "json" })
      .$type<
        {
          r2Key: string;
          filename: string;
          contentType: string;
          sizeBytes: number;
          inline?: boolean;
          contentId?: string;
        }[]
      >()
      .notNull()
      .default(sql`'[]'`),
    // Scheduled send: when set, the cron dispatches `scheduledPayload` at this
    // time and deletes the draft. Clearing `scheduledFor` reverts it to a normal
    // editable draft (how "cancel" works). The payload is the fully-resolved
    // outbound body (text/html already rendered + sanitized client-side), so the
    // deferred send is byte-identical to an immediate one.
    scheduledFor: integer("scheduled_for", { mode: "timestamp" }),
    scheduledPayload: text("scheduled_payload", { mode: "json" }).$type<ScheduledSendPayload>(),
    // Dispatch attempts so far; the cron retries a failing send a few times
    // before giving up. `scheduledError` is set only on terminal failure (the
    // row is reverted to an editable draft) so the UI can flag it.
    scheduledAttempts: integer("scheduled_attempts").notNull().default(0),
    scheduledError: text("scheduled_error"),
    ...timestamps(),
  },
  (t) => [
    index("draft_mailbox_idx").on(t.mailboxId, t.updatedAt),
    index("draft_user_idx").on(t.userId),
    index("draft_scheduled_idx").on(t.scheduledFor),
  ],
);

// The resolved outbound payload stored on a scheduled draft. Mirrors the
// `sendMessage` input shape (shared/schemas.ts) without coupling the db package
// to the shared zod schemas; the cron feeds it straight into sendFromMailbox.
export type ScheduledSendPayload = {
  mailboxId: string;
  fromAddress?: string;
  to: { name?: string; address: string }[];
  cc?: { name?: string; address: string }[];
  bcc?: { name?: string; address: string }[];
  subject: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  quote?: {
    messageId: string;
    kind: (typeof QUOTE_KINDS)[number];
    omitAttachmentIds?: string[];
  };
  attachments?: {
    r2Key: string;
    filename: string;
    contentType: string;
    inline?: boolean;
    contentId?: string;
  }[];
};

// ─── Web Push notifications ─────────────────────────────────────────────────

// One row per browser/device that has granted notification permission and
// subscribed. Endpoint is the push service URL; p256dh/auth are the client
// keys used to encrypt the payload (RFC 8291).
export const pushSubscription = sqliteTable(
  "push_subscription",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
  },
  (t) => [index("push_subscription_user_idx").on(t.userId)],
);

// One row per iOS install that registered for remote notifications (APNs).
// A token belongs to one app install, so it is unique; registering it again
// re-binds it to whoever is signed in now. `environment` picks the APNs host,
// `bundleId` must equal the configured topic for a push to be sent.
export const pushDevice = sqliteTable(
  "push_device",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull(),
    environment: text("environment", { enum: PUSH_ENVIRONMENTS }).notNull(),
    bundleId: text("bundle_id").notNull(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("push_device_token_uq").on(t.token),
    index("push_device_user_idx").on(t.userId),
  ],
);

// Per-user notification config for a mailbox. Presence of a row means
// "configured"; absence means off (the default). Each AI priority tier maps to
// a notification style: none (silent), normal, or important (attention-grabbing).
export const mailboxNotify = sqliteTable(
  "mailbox_notify",
  {
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    high: text("high", { enum: NOTIFY_LEVELS }).notNull().default("important"),
    normal: text("normal", { enum: NOTIFY_LEVELS }).notNull().default("normal"),
    low: text("low", { enum: NOTIFY_LEVELS }).notNull().default("normal"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.mailboxId, t.userId] }),
    index("mailbox_notify_user_idx").on(t.userId),
  ],
);

// ─── Manual blocklist ───────────────────────────────────────────────────────

// Deployment-wide hard blocklist. A match (exact address, or the sender domain /
// any of its parents) makes inbound mail rejected at intake in receive.ts —
// never parsed, stored or delivered. Admin-managed; `createdByUserId` is kept
// for audit but nulled if the admin is removed so the block survives.
export const blocklist = sqliteTable(
  "blocklist",
  {
    id: text("id").primaryKey(),
    type: text("type", { enum: BLOCK_ENTRY_TYPES }).notNull(),
    // Lowercased email address (type=email) or domain (type=domain).
    value: text("value").notNull(),
    reason: text("reason"),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("blocklist_type_value_uq").on(t.type, t.value)],
);

// A user-submitted request to block a sender, awaiting admin review. The sender
// identity is snapshotted at request time so it survives the source message
// being deleted. On approval an admin promotes it into a `blocklist` row.
export const blockRequest = sqliteTable(
  "block_request",
  {
    id: text("id").primaryKey(),
    type: text("type", { enum: BLOCK_ENTRY_TYPES }).notNull().default("email"),
    value: text("value").notNull(),
    fromName: text("from_name"),
    subject: text("subject"),
    note: text("note"),
    // Context, all best-effort — nulled rather than cascaded so a request stays
    // reviewable after its message/mailbox is gone.
    messageId: text("message_id").references(() => message.id, { onDelete: "set null" }),
    mailboxId: text("mailbox_id").references(() => mailbox.id, { onDelete: "set null" }),
    requestedByUserId: text("requested_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: text("status", { enum: BLOCK_REQUEST_STATUS }).notNull().default("pending"),
    reviewedByUserId: text("reviewed_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("block_request_status_idx").on(t.status),
    index("block_request_user_idx").on(t.requestedByUserId),
    index("block_request_message_idx").on(t.messageId),
  ],
);

// ─── Reminders ──────────────────────────────────────────────────────────────

// A personal reminder about a thread. Two kinds (see REMINDER_KINDS): a manual
// "remind me about this" set from a thread, or a follow-up "remind me if no
// reply" created at send time and auto-cancelled when a reply arrives. The cron
// scans pending rows whose `remindAt` has passed and fires them (SSE + push).
// `subject` is snapshotted so the bell list and push body need no join.
// Scoped by `userId` (reminders are personal); `mailboxId` is kept for the
// nav link + push context only.
export const reminder = sqliteTable(
  "reminder",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => thread.id, { onDelete: "cascade" }),
    // Anchor message: the sent message for follow-ups, the acted-on message for
    // manual reminders (optional).
    messageId: text("message_id").references(() => message.id, { onDelete: "set null" }),
    kind: text("kind", { enum: REMINDER_KINDS }).notNull(),
    remindAt: integer("remind_at", { mode: "timestamp" }).notNull(),
    subject: text("subject").notNull().default(""),
    note: text("note"),
    status: text("status", { enum: REMINDER_STATUSES }).notNull().default("pending"),
    firedAt: integer("fired_at", { mode: "timestamp" }),
    ...timestamps(),
  },
  (t) => [
    index("reminder_status_remind_at_idx").on(t.status, t.remindAt),
    index("reminder_user_status_idx").on(t.userId, t.status),
    index("reminder_thread_kind_status_idx").on(t.threadId, t.kind, t.status),
    index("reminder_message_idx").on(t.messageId),
  ],
);

export const shareToken = sqliteTable(
  "share_token",
  {
    id: text("id").primaryKey(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    perms: integer("perms").notNull().default(1),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    createdAt: createdAt(),
  },
  (t) => [index("share_token_mailbox_idx").on(t.mailboxId)],
);

// ─── IMAP ───────────────────────────────────────────────────────────────────

// Per-mailbox credentials for IMAP clients. Web sign-in (passkeys, 2FA) can't
// be typed into a mail client, so each client gets its own random secret bound
// to one user and one mailbox. Only the scrypt hash is stored; the plaintext is
// shown once at creation. Login still runs permissions.ts — losing mailbox
// access silently revokes every password for it.
export const appPassword = sqliteTable(
  "app_password",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    hash: text("hash").notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("app_password_user_idx").on(t.userId),
    index("app_password_mailbox_idx").on(t.mailboxId),
  ],
);

// One IMAP folder as one user sees it: INBOX/Sent/Spam/Trash of a mailbox, or a
// custom folder. Folder *contents* are derived from thread/message state in
// imap/store.ts on every SELECT/NOOP; this row only owns the UID space —
// UIDVALIDITY plus the next UID to hand out. Per user because custom-folder
// filing is per user, so two members of a group mailbox see different INBOXes.
// `key` is "inbox" | "sent" | "spam" | "trash" | "folder:<folderId>" — the
// unique handle (a nullable folder_id can't take part in a UNIQUE index).
export const imapFolder = sqliteTable(
  "imap_folder",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: IMAP_FOLDER_KINDS }).notNull(),
    folderId: text("folder_id").references(() => folder.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    uidValidity: integer("uid_validity").notNull(),
    uidNext: integer("uid_next").notNull().default(1),
  },
  (t) => [
    uniqueIndex("imap_folder_key_uq").on(t.userId, t.mailboxId, t.key),
    index("imap_folder_folder_idx").on(t.folderId),
    index("imap_folder_mailbox_idx").on(t.mailboxId),
  ],
);

// Message ↔ UID assignment inside an imap_folder. A row exists only while the
// message is in that folder from that user's point of view; a message that
// leaves and later returns gets a fresh, higher UID (RFC 3501 never reuses one).
export const imapUid = sqliteTable(
  "imap_uid",
  {
    imapFolderId: text("imap_folder_id")
      .notNull()
      .references(() => imapFolder.id, { onDelete: "cascade" }),
    uid: integer("uid").notNull(),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.imapFolderId, t.uid] }),
    uniqueIndex("imap_uid_message_uq").on(t.imapFolderId, t.messageId),
    index("imap_uid_message_idx").on(t.messageId),
  ],
);

// ─── BIMI ───────────────────────────────────────────────────────────────────

// Cached Brand Indicators for Message Identification (RFC 9162-adjacent; the
// BIMI draft) logos, keyed by the sender's organizational domain. A lookup is a
// DNS TXT query plus an HTTPS fetch of an SVG, so it is cached rather than done
// per message — including negative results, which are the common case.
//
// `svg` holds the sanitized document inline: BIMI caps a logo at 32 KB, which
// is well inside a D1 row, and keeping it here means no second store to keep in
// step with the TTL. Null `svg` with status "none" is a remembered miss.
export const bimiLogo = sqliteTable(
  "bimi_logo",
  {
    // Organizational domain the record was found on ("github.com").
    domain: text("domain").primaryKey(),
    // "ok" when a logo was fetched, "none" when the domain publishes none (or
    // published something unusable).
    status: text("status", { enum: ["ok", "none"] }).notNull(),
    svg: text("svg"),
    // The `l=` URL the logo came from, kept for debugging a wrong logo.
    source: text("source"),
    // Whether the record carried an `a=` VMC. Not verified — surfacing that a
    // mark is merely *asserted* is honest; claiming it is verified would not be.
    hasAuthority: integer("has_authority", { mode: "boolean" }).notNull().default(false),
    fetchedAt: integer("fetched_at", { mode: "timestamp" }).notNull().default(now),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("bimi_logo_expires_idx").on(t.expiresAt)],
);
