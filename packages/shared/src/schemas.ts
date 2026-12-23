import "./zod-jitless.ts";
import {
  BLOCK_ENTRY_TYPES,
  EDITOR_FORMATS,
  MAILBOX_TYPES,
  MESSAGE_DIRECTIONS,
  PGP_MODES,
  PUSH_ENVIRONMENTS,
  QUOTE_KINDS,
  RULE_CONDITION_MODES,
  RULE_FIELDS,
  RULE_OPS,
  SERVICE_MODES,
  SPAM_FILTER_LEVELS,
  USER_ROLES,
} from "@cfmail/db/enums";
import { z } from "zod";
import { ATTACHMENT_LIMITS } from "./limits.ts";
import { isTimeZone } from "./tz.ts";

// Enum validators derive from the shared tuples in @cfmail/db/enums, so the
// Zod input contracts can never drift from the DB columns.
export const MailboxType = z.enum(MAILBOX_TYPES);
export type MailboxType = z.infer<typeof MailboxType>;

export const MessageDirection = z.enum(MESSAGE_DIRECTIONS);
export type MessageDirection = z.infer<typeof MessageDirection>;

// No "+" — it is reserved for plus/sub-addressing, which routes to the base
// mailbox (see mail/receive.ts). Allowing it in a real local part would shadow
// every "<base>+anything@" alias of an existing mailbox.
const localPart = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i, "invalid local part");

const domainName = z
  .string()
  .min(3)
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i, "invalid domain");

// RFC 5322 dot-atom local part (ASCII) at a DNS domain. Wider than z.email()
// (atext specials, `xn--` TLDs) but still free of whitespace, quotes, angle
// brackets, commas and semicolons, so a valid value can't inject header syntax.
// A Unicode domain is converted to its punycode form first.
const EMAIL_RE =
  /^[\w!#$%&'*+/=?^`{|}~-]+(?:\.[\w!#$%&'*+/=?^`{|}~-]+)*@(?:[a-z0-9][a-z0-9-]*\.)+[a-z0-9-]{2,63}$/i;

// WHATWG URL exists in every runtime this package runs in (browsers, Workers);
// the ES-only lib here just doesn't type it.
declare const URL: new (url: string) => { hostname: string };

const isAscii = (c: string) => c.charCodeAt(0) < 0x80;

function asciiDomain(addr: string): string {
  const at = addr.lastIndexOf("@");
  const domain = addr.slice(at + 1);
  // Only letters, digits, dots and hyphens besides the non-ASCII ones: URL
  // parsing must not be able to drop a path or port from the address.
  const chars = [...domain];
  if (at < 0 || chars.every(isAscii) || chars.some((c) => isAscii(c) && !/[a-z0-9.-]/i.test(c))) {
    return addr;
  }
  try {
    return `${addr.slice(0, at)}@${new URL(`http://${domain}`).hostname}`;
  } catch {
    return addr;
  }
}

export const emailAddress = z
  .string()
  .trim()
  .max(320)
  .transform(asciiDomain)
  .pipe(z.string().regex(EMAIL_RE, "invalid email address"));

export const addressObject = z.object({
  name: z.string().max(200).optional(),
  address: emailAddress,
});
export type AddressObject = z.infer<typeof addressObject>;

// RFC 5322 msg-id shape (<id-left@id-right>). The angle-bracket + no-whitespace
// form blocks CRLF/header injection: these flow verbatim into In-Reply-To /
// References on the real outbound (env.EMAIL.send) and into the archived .eml,
// where mimetext writes custom headers without sanitizing.
const messageId = z
  .string()
  .max(998)
  .regex(/^<[^\s<>]+@[^\s<>]+>$/, "invalid Message-ID");

// References / In-Reply-To are msg-id *lists*. RFC 5322 separates the ids with
// whitespace, but plenty of clients emit "<a>,<b>" and the obsolete syntax
// allows a leading phrase, so pull the bracketed ids out instead of splitting
// on a separator. Anything that isn't a well-formed msg-id is dropped: a chain
// is an advisory threading hint, and a peer's junk header must not fail a send.
export function splitMessageIds(header: string): string[] {
  return header.match(/<[^\s<>]+@[^\s<>]+>/g) ?? [];
}

// One stored/sent Message-ID from a raw header value: the first bracketed id,
// or a bare `id@host` wrapped in brackets. Null when neither is there. Stored
// rows predating ingest normalization still hold the raw value, so every
// consumer that reads `messageIdHdr` back runs it through this too.
export function normalizeMessageId(raw: string | null | undefined): string | null {
  const v = raw?.trim();
  if (!v || v.length > 998) return null;
  const [first] = splitMessageIds(v);
  if (first) return first;
  return /^[^\s<>]+@[^\s<>]+$/.test(v) ? `<${v}>` : null;
}

// A References chain is kept to its first id (the thread root) plus the most
// recent ones, the usual MUA trim (RFC 5537 §3.4.4), instead of failing a reply
// in a long thread.
export const MAX_REFERENCES = 100;
export function trimReferences<T>(ids: T[]): T[] {
  return ids.length > MAX_REFERENCES ? [...ids.slice(0, 1), ...ids.slice(1 - MAX_REFERENCES)] : ids;
}

// Clients build a reply's chain from the parent's stored `references`, which
// can still hold an unsplit header in one entry; flatten before validating.
const referencesList = z
  .preprocess(
    (v) =>
      Array.isArray(v)
        ? trimReferences(v.flatMap((e) => (typeof e === "string" ? splitMessageIds(e) : [e])))
        : v,
    z.array(messageId).max(MAX_REFERENCES),
  )
  .optional();

// In-Reply-To is echoed from a stored Message-ID, which can be malformed:
// normalize it, and drop it (no threading hint) rather than fail the send.
const inReplyTo = z
  .preprocess(
    (v) => (typeof v === "string" ? (normalizeMessageId(v) ?? undefined) : v),
    messageId.optional(),
  )
  .optional();

// Attachment filename: mimetext interpolates this unescaped into the quoted
// Content-Disposition fil="…", so reject control chars, quotes and backslash.
const attachmentFilename = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (s) => ![...s].some((c) => c.charCodeAt(0) < 0x20 || c === '"' || c === "\\"),
    "invalid filename",
  );

const allowedKinds = z.number().int().min(0).max(15); // 4 bits

export const createDomain = z.object({
  name: domainName,
  allowedKinds: allowedKinds.default(0),
});

export const updateDomain = z.object({
  allowedKinds: allowedKinds.optional(),
});

export const upsertDomainGrant = z.object({
  userId: z.string().min(1),
  allowedKinds,
});

export const createUserInvite = z.object({
  email: emailAddress,
  role: z.enum(USER_ROLES).default("user"),
});

export const adminCreateUser = z.object({
  email: emailAddress,
  name: z.string().min(1).max(200),
  password: z.string().min(8).max(200),
  role: z.enum(USER_ROLES).default("user"),
});

export const adminUpdateUser = z.object({
  role: z.enum(USER_ROLES).optional(),
  banned: z.boolean().optional(),
});

export const acceptInvite = z.object({
  token: z.string().min(8),
  name: z.string().min(1).max(200),
  password: z.string().min(8).max(200),
});

export const bootstrapAdmin = z.object({
  email: emailAddress,
  name: z.string().min(1).max(200),
  password: z.string().min(8).max(200),
});

export const setAuthFromAddress = z.object({
  address: emailAddress,
});

// IMAP endpoint shown to users next to their app passwords. The host is the
// Spectrum application's hostname; empty clears it.
export const setImapSettings = z.object({
  host: z.union([z.literal(""), domainName]),
  port: z.number().int().min(1).max(65535).default(993),
});

export const createAppPassword = z.object({
  mailboxId: z.string().min(1),
  name: z.string().trim().min(1).max(64),
});

export const updateThread = z.object({
  trashed: z.boolean().optional(),
  spam: z.boolean().optional(),
  read: z.boolean().optional(),
});

export const MAIL_VIEWS = ["inbox", "drafts", "sent", "marked", "spam", "trash", "all"] as const;

// Bulk "mark all as read" over one list view of a mailbox (or the combined
// "all" mailbox). Scoped like the thread list so only what the user is looking
// at flips — spam stays unread when the inbox is cleared.
export const markAllRead = z.object({
  mailboxId: z.string().min(1),
  view: z.enum(MAIL_VIEWS).default("inbox"),
});

// ─── Reminders ──────────────────────────────────────────────────────────────

// `remindAt` is epoch ms, bounded to the future and within a year so a typo
// can't park a reminder indefinitely (mirrors scheduleDraft's bounds).
const MAX_REMIND_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
const remindAt = z
  .number()
  .int()
  .refine((ms) => ms > Date.now(), "must be in the future")
  .refine((ms) => ms < Date.now() + MAX_REMIND_AHEAD_MS, "too far in the future");

export const createReminder = z.object({
  mailboxId: z.string().min(1),
  threadId: z.string().min(1),
  messageId: z.string().min(1).optional(),
  remindAt,
  note: z.string().max(500).optional(),
});
export type CreateReminderInput = z.infer<typeof createReminder>;

export const updateReminder = z.object({
  remindAt: remindAt.optional(),
  note: z.string().max(500).nullish(),
  // The bell dismisses a fired reminder by setting it done.
  status: z.enum(["done"]).optional(),
});
export type UpdateReminderInput = z.infer<typeof updateReminder>;

// Bare Content-ID token (no angle brackets) for an inline image referenced from
// the HTML body as `cid:<token>`. The server wraps it in <…> for the MIME
// header; the charset is restricted so it can't inject header syntax.
const contentId = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9._@+-]+$/, "invalid content id");

const draftAttachment = z.object({
  r2Key: z.string().min(1),
  filename: attachmentFilename,
  contentType: z.string().min(1).max(127),
  sizeBytes: z.number().int().min(0),
  // Inline (embedded in the HTML body via cid:) vs a regular attachment.
  inline: z.boolean().optional(),
  contentId: contentId.optional(),
});

// Reference to an original message to quote in a reply/forward. The server
// resolves the quoted body from the raw `.eml` at send time (mail/quote.ts).
// `omitAttachmentIds` names attachments of the original (AttachmentDto.id) the
// user removed from a forward; the send leaves them out.
export const messageQuoteRef = z.object({
  messageId: z.string().min(1),
  kind: z.enum(QUOTE_KINDS),
  omitAttachmentIds: z.array(z.string().min(1).max(64)).max(100).optional(),
});

// A draft is work in progress: keep whatever the user typed, a half-finished
// or mistyped address included, and leave strict validation to send/schedule.
const draftAddress = z.object({
  name: z.string().max(200).optional(),
  address: z
    .string()
    .trim()
    .max(320)
    .refine((s) => ![...s].some((c) => c.charCodeAt(0) < 0x20), "invalid address"),
});
const draftRecipients = z.array(draftAddress).max(100);

export const createDraft = z.object({
  mailboxId: z.string().min(1),
  fromAddress: emailAddress.optional(),
  to: draftRecipients.default([]),
  cc: draftRecipients.optional(),
  bcc: draftRecipients.optional(),
  subject: z.string().max(998).default(""),
  body: z.string().max(5_000_000).default(""),
  markdown: z.boolean().default(false),
  format: z.enum(EDITOR_FORMATS).default("text"),
  inReplyTo,
  references: referencesList,
  quote: messageQuoteRef.nullish(),
  attachments: z.array(draftAttachment).max(ATTACHMENT_LIMITS.maxCount).default([]),
});
export type CreateDraftInput = z.infer<typeof createDraft>;

export const updateDraft = z.object({
  // Moves the draft to another sending mailbox (needs WRITE there).
  mailboxId: z.string().min(1).optional(),
  fromAddress: emailAddress.nullish(),
  to: draftRecipients.optional(),
  cc: draftRecipients.optional(),
  bcc: draftRecipients.optional(),
  subject: z.string().max(998).optional(),
  body: z.string().max(5_000_000).optional(),
  markdown: z.boolean().optional(),
  format: z.enum(EDITOR_FORMATS).optional(),
  inReplyTo,
  references: referencesList,
  quote: messageQuoteRef.nullish(),
  attachments: z.array(draftAttachment).max(ATTACHMENT_LIMITS.maxCount).optional(),
});
export type UpdateDraftInput = z.infer<typeof updateDraft>;

const labelColor = z.string().regex(/^#[0-9a-f]{6}$/i, "expected hex color (#rrggbb)");

export const createLabel = z.object({
  mailboxId: z.string().min(1),
  name: z.string().min(1).max(64),
  color: labelColor.optional(),
});

export const updateLabel = z.object({
  name: z.string().min(1).max(64).optional(),
  color: labelColor.optional(),
});

// ─── Custom folders ─────────────────────────────────────────────────────────

export const createFolder = z.object({
  name: z.string().min(1).max(64),
  color: labelColor.optional(),
});

export const updateFolder = z.object({
  name: z.string().min(1).max(64).optional(),
  color: labelColor.optional(),
  position: z.number().int().min(0).max(100_000).optional(),
});

export const fileThreads = z.object({
  threadIds: z.array(z.string().min(1)).min(1).max(200),
});

// ─── Inbound rules / filters ────────────────────────────────────────────────

export type {
  RuleActionType,
  RuleConditionMode,
  RuleField,
  RuleOp,
} from "@cfmail/db/enums";
// Re-export the rule enum tuples + types so the web UI can build pickers without
// importing @cfmail/db directly.
export {
  RULE_ACTION_TYPES,
  RULE_CONDITION_MODES,
  RULE_FIELDS,
  RULE_OPS,
} from "@cfmail/db/enums";

/** Compiles the way rule evaluation does (`mail/rules.ts` safeRegex), which matches nothing on a throw. */
export function isValidRegex(pattern: string): boolean {
  try {
    return Boolean(new RegExp(pattern, "i"));
  } catch {
    return false;
  }
}

const ruleCondition = z
  .object({
    field: z.enum(RULE_FIELDS),
    op: z.enum(RULE_OPS),
    // Capped to keep regex/wildcard compilation on the inbound hot path bounded.
    value: z.string().min(1).max(512),
  })
  .refine((c) => c.op !== "regex" || isValidRegex(c.value), {
    message: "invalid regular expression",
    path: ["value"],
  });

// Actions are a discriminated union on `type`. applyLabel/moveFolder carry a
// target id; forward carries an external address; autoReply carries the canned
// body (+ optional subject). Order is preserved (hardBlock/stopProcessing
// short-circuit eval).
const ruleAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("applyLabel"), labelId: z.string().min(1) }),
  z.object({ type: z.literal("moveFolder"), folderId: z.string().min(1) }),
  z.object({ type: z.literal("markRead") }),
  z.object({ type: z.literal("markSpam") }),
  z.object({ type: z.literal("forward"), to: emailAddress }),
  z.object({
    type: z.literal("autoReply"),
    subject: z.string().max(255).optional(),
    body: z.string().min(1).max(5000),
  }),
  z.object({ type: z.literal("hardBlock") }),
  z.object({ type: z.literal("stopProcessing") }),
]);

export const createRule = z.object({
  mailboxId: z.string().min(1),
  name: z.string().min(1).max(100),
  conditions: z.array(ruleCondition).min(1).max(20),
  conditionMode: z.enum(RULE_CONDITION_MODES).default("all"),
  actions: z.array(ruleAction).min(1).max(10),
  priority: z.number().int().min(0).max(100_000).optional(),
  enabled: z.boolean().optional(),
});

export const updateRule = z.object({
  name: z.string().min(1).max(100).optional(),
  conditions: z.array(ruleCondition).min(1).max(20).optional(),
  conditionMode: z.enum(RULE_CONDITION_MODES).optional(),
  actions: z.array(ruleAction).min(1).max(10).optional(),
  priority: z.number().int().min(0).max(100_000).optional(),
  enabled: z.boolean().optional(),
});

// What a rule can still do to mail that already arrived. Forwarding, replying and
// rejecting only make sense at delivery. Mirrored by iOS (RuleAction.runsOnExistingMail).
const RETROACTIVE_RULE_ACTIONS = ["applyLabel", "moveFolder", "markRead", "markSpam"] as const;
export type RetroactiveRuleAction = Extract<
  z.infer<typeof ruleAction>,
  { type: (typeof RETROACTIVE_RULE_ACTIONS)[number] }
>;

export function runsOnExistingMail(
  action: z.infer<typeof ruleAction>,
): action is RetroactiveRuleAction {
  return (RETROACTIVE_RULE_ACTIONS as readonly string[]).includes(action.type);
}

// One batch of POST /api/rules/:id/run. `dryRun` only counts matches; `cursor` is
// the previous batch's, absent for the first.
export const runRule = z.object({
  dryRun: z.boolean(),
  cursor: z.string().min(1).max(200).optional(),
});

export const cloneRule = z.object({
  // Target mailbox for the copy; defaults to the source mailbox when omitted.
  mailboxId: z.string().min(1).optional(),
  name: z.string().min(1).max(100).optional(),
});

// Invite someone to a group mailbox by email (POST /api/mailboxes/:id/invites).
// Same permission shape as grantMember; an existing account is granted at once.
export const createMailboxInvite = z.object({
  email: emailAddress.transform((s) => s.toLowerCase()),
  read: z.boolean().default(false),
  write: z.boolean().default(false),
  manage: z.boolean().default(false),
});

export const createMailbox = z.object({
  domainId: z.string().min(1),
  localPart,
  displayName: z.string().max(200).optional(),
  type: MailboxType,
  signature: z.string().max(5000).optional(),
  replyTo: emailAddress.optional(),
});

export const ServiceMode = z.enum(SERVICE_MODES);
export type ServiceMode = z.infer<typeof ServiceMode>;

// Admin: create a key-driven service mailbox. No owner/members — access is the
// API key alone. `duplex` accepts inbound (poll via API); `send` is send-only.
export const createServiceMailbox = z.object({
  domainId: z.string().min(1),
  localPart,
  displayName: z.string().max(200).optional(),
  mode: ServiceMode.default("duplex"),
});

// Admin: edit a service mailbox's identity / direction.
export const updateServiceMailbox = z.object({
  displayName: z.string().max(200).nullable().optional(),
  mode: ServiceMode.optional(),
});

// Admin: create a mailbox owned by an arbitrary user.
export const adminCreateMailbox = z.object({
  domainId: z.string().min(1),
  localPart,
  ownerUserId: z.string().min(1),
  type: MailboxType,
  displayName: z.string().max(200).optional(),
});

// Admin: hand a mailbox to a different owner and/or switch it between the
// personal and group types. At least one change must be supplied.
export const migrateMailbox = z
  .object({
    ownerUserId: z.string().min(1).optional(),
    type: z.enum(["personal", "group"]).optional(),
  })
  .refine((v) => v.ownerUserId !== undefined || v.type !== undefined, {
    message: "nothing to change",
  });

// Admin: delete a mailbox, optionally leaving a redirect at its old address.
export const adminDeleteMailbox = z.object({
  redirectToMailboxId: z.string().min(1).optional(),
});

// Admin: standalone redirect creation. "*" is the domain catch-all, which
// receives any address with no matching mailbox or specific redirect.
const redirectLocalPart = z.union([localPart, z.literal("*")]);

export const createRedirect = z.object({
  domainId: z.string().min(1),
  localPart: redirectLocalPart,
  targetMailboxId: z.string().min(1),
});

// Admin: re-point an existing redirect at a different target mailbox.
export const updateRedirect = z.object({
  targetMailboxId: z.string().min(1),
});

// ─── Manual blocklist ───────────────────────────────────────────────────────

export const BlockEntryType = z.enum(BLOCK_ENTRY_TYPES);
export type BlockEntryType = z.infer<typeof BlockEntryType>;

// Admin: add a blocklist entry. The value must parse as an email (type=email)
// or a bare domain (type=domain); the server additionally refuses domain entries
// for protected providers (gmail, outlook, …).
export const createBlockEntry = z
  .object({
    type: BlockEntryType,
    value: z.string().trim().min(1).max(320),
    reason: z.string().max(500).optional(),
  })
  .refine(
    (v) =>
      v.type === "email"
        ? emailAddress.safeParse(v.value).success
        : domainName.safeParse(v.value).success,
    { message: "value must be a valid email or domain", path: ["value"] },
  );
export type CreateBlockEntryInput = z.infer<typeof createBlockEntry>;

// A reader requesting a sender be blocked. The sender identity comes from the
// message (server-side); only an optional note is supplied.
export const createBlockRequest = z.object({
  note: z.string().max(500).optional(),
});

// Admin: replace the protected-domains whitelist.
export const setProtectedDomains = z.object({
  domains: z.array(domainName).max(500),
});

// Admin: the Spamhaus DQS query key used for IP and domain reputation lookups.
// Empty clears it, which turns every lookup off.
export const setDqsKey = z.object({
  key: z.union([
    z.literal(""),
    z
      .string()
      .trim()
      .regex(/^[a-z0-9]{8,64}$/i),
  ]),
});

const bundleId = z
  .string()
  .trim()
  .max(155)
  .regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/, "invalid bundle id");

// Admin: the APNs token-signing key (.p8 PEM), its Key ID, the Team ID and the
// app's bundle id (the apns-topic). The key is write-only.
export const setApnsConfig = z.object({
  keyP8: z
    .string()
    .trim()
    .max(4096)
    .regex(/^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----$/, "expected a .p8 key"),
  keyId: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{10}$/i)
    .transform((s) => s.toUpperCase()),
  teamId: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{10}$/i)
    .transform((s) => s.toUpperCase()),
  bundleId,
});

// Any reader: check which of a set of recipient addresses are blocked, to warn
// before composing/sending. Loose strings so partial/odd input never 400s.
export const checkBlockRecipients = z.object({
  addresses: z.array(z.string().max(320)).max(200),
});

export const spamFilterLevel = z.enum(SPAM_FILTER_LEVELS);
export type SpamFilterLevel = z.infer<typeof spamFilterLevel>;

export const pgpMode = z.enum(PGP_MODES);
export type PgpMode = z.infer<typeof pgpMode>;

export const updateMailboxSettings = z.object({
  displayName: z.string().max(200).nullable().optional(),
  signature: z.string().max(5000).nullable().optional(),
  replyTo: z
    .union([emailAddress, z.literal("")])
    .nullable()
    .optional(),
  spamFilter: spamFilterLevel.optional(),
  spamAiTokenCap: z.number().int().positive().max(100_000_000).nullable().optional(),
  aiFeatures: z.boolean().optional(),
  aiTokenCap: z.number().int().positive().max(100_000_000).nullable().optional(),
  pgpMode: pgpMode.optional(),
  pgpAutoFetch: z.boolean().optional(),
  excludeFromAll: z.boolean().optional(),
});

// Import an existing armored PGP private key for a mailbox. Bounded so a giant
// blob can't bloat a request.
export const importPgpKey = z.object({
  privateKey: z.string().min(1).max(200_000),
  passphrase: z.string().max(1000).optional(),
});
export type ImportPgpKeyInput = z.infer<typeof importPgpKey>;

// Add a correspondent public key. `email` is optional — if omitted the first
// address in the key's user IDs is used.
export const addContactKey = z.object({
  publicKey: z.string().min(1).max(200_000),
  email: emailAddress.optional(),
});
export type AddContactKeyInput = z.infer<typeof addContactKey>;

// Toggle a stored contact key's verified flag (owner confirmed the fingerprint).
export const verifyContactKey = z.object({ verified: z.boolean() });
export type VerifyContactKeyInput = z.infer<typeof verifyContactKey>;
export type UpdateMailboxSettingsInput = z.infer<typeof updateMailboxSettings>;

export const grantMember = z.object({
  mailboxId: z.string().min(1),
  userId: z.string().min(1),
  read: z.boolean().default(false),
  write: z.boolean().default(false),
  manage: z.boolean().default(false),
});

// An iOS install's APNs device token (hex, as the app gets it from
// didRegisterForRemoteNotificationsWithDeviceToken), the APNs environment its
// signing gives it, and its bundle id.
export const registerPushDevice = z.object({
  token: z
    .string()
    .regex(/^[0-9a-f]{64,200}$/i, "invalid device token")
    .transform((s) => s.toLowerCase()),
  environment: z.enum(PUSH_ENVIRONMENTS),
  bundleId,
});

export const sendMessage = z.object({
  mailboxId: z.string().min(1),
  // Optional sender override. Must be the mailbox's own address or a plus-alias
  // of it (same base local part + domain); enforced server-side in mail/send.ts.
  fromAddress: emailAddress.optional(),
  to: z.array(addressObject).min(1).max(100),
  cc: z.array(addressObject).max(100).optional(),
  bcc: z.array(addressObject).max(100).optional(),
  subject: z.string().max(998).default(""),
  text: z.string().max(1_000_000).optional(),
  html: z.string().max(5_000_000).optional(),
  inReplyTo,
  references: referencesList,
  // Reply/forward: the original message to quote below the composed body. The
  // server fetches its raw `.eml` and appends a formatted quote at send time.
  quote: messageQuoteRef.optional(),
  attachments: z
    .array(
      z.object({
        r2Key: z.string().min(1),
        filename: attachmentFilename,
        contentType: z.string().min(1).max(127),
        // Inline image embedded in the HTML body via `cid:<contentId>`.
        inline: z.boolean().optional(),
        contentId: contentId.optional(),
      }),
    )
    .max(ATTACHMENT_LIMITS.maxCount)
    .optional(),
  // Follow-up reminder: when set, a "remind me if no reply" reminder is created
  // for the sender, due `followUpDays` from now, auto-cancelled if a reply lands.
  followUpDays: z.number().int().min(1).max(30).optional(),
});
export type SendMessageInput = z.infer<typeof sendMessage>;

// Defer a draft's send. `sendAt` is epoch ms; bounded to the future and within a
// year so a typo can't park mail indefinitely. `payload` is the same resolved
// body a normal send posts — the cron replays it verbatim at the chosen time.
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
export const scheduleDraft = z.object({
  sendAt: z
    .number()
    .int()
    .refine((ms) => ms > Date.now() + 30_000, "must be at least 30 seconds in the future")
    .refine((ms) => ms < Date.now() + MAX_SCHEDULE_AHEAD_MS, "too far in the future"),
  payload: sendMessage,
});
export type ScheduleDraftInput = z.infer<typeof scheduleDraft>;

// Key-authed send from a service mailbox — the mailbox is resolved from the
// bearer key; attachments (pre-uploaded R2 keys) and reply/forward quoting
// (resolved from a stored message the key holder can't reference) are omitted.
export const serviceSend = sendMessage.omit({
  mailboxId: true,
  attachments: true,
  quote: true,
});
export type ServiceSendInput = z.infer<typeof serviceSend>;

export const createTempMailbox = z.object({
  domainId: z.string().min(1),
  displayName: z.string().max(200).optional(),
  ttlSeconds: z
    .number()
    .int()
    .min(60)
    .max(60 * 60 * 24 * 7)
    .default(3600),
});

// ─── Advanced search ────────────────────────────────────────────────────────

export const SearchIn = z.enum(["all", "subject", "from", "body"]);
export type SearchIn = z.infer<typeof SearchIn>;

// "any" excludes Trash + Spam (Gmail-like); the rest map to folder state.
export const SearchFolder = z.enum(["any", "inbox", "sent", "marked", "spam", "trash"]);
export type SearchFolder = z.infer<typeof SearchFolder>;

// "relevance" (bm25) only applies to text searches; metadata-only queries fall
// back to newest.
export const SearchSort = z.enum(["newest", "oldest", "relevance"]);
export type SearchSort = z.infer<typeof SearchSort>;

// Query params arrive as strings; coerce/normalize them here so the worker and
// the web client agree on the exact filter contract.
const boolParam = z.preprocess(
  (v) => (v === undefined || v === "" ? undefined : v === "true" || v === "1"),
  z.boolean().optional(),
);
const dateParam = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .refine((s) => {
    const [y = 0, m = 0, d = 0] = s.split("-").map(Number);
    const at = new Date(Date.UTC(y, m - 1, d));
    return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d;
  }, "not a real date")
  .optional();
const textParam = z.string().trim().max(200).optional();

export const searchFilters = z.object({
  q: z.string().trim().max(500).optional().default(""),
  searchIn: SearchIn.optional().default("all"),
  from: textParam,
  to: textParam,
  subject: textParam,
  exclude: textParam,
  after: dateParam,
  before: dateParam,
  // IANA zone the after/before days are read in (the searcher's own); UTC when
  // absent or unknown to the server. Not part of a shareable search URL.
  tz: z
    .preprocess(
      (v) => (typeof v === "string" && isTimeZone(v) ? v : undefined),
      z.string().optional(),
    )
    .optional(),
  direction: MessageDirection.optional(),
  hasAttachment: boolParam,
  folder: SearchFolder.optional().default("any"),
  sort: SearchSort.optional().default("newest"),
  // Blank / "all" → every readable mailbox; a comma-separated list of ids → just those.
  mailboxId: z.string().trim().max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(25),
  page: z.coerce.number().int().min(0).max(1000).optional().default(0),
});
export type SearchFilters = z.infer<typeof searchFilters>;
