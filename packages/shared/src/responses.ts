// Single source of truth for API *response* shapes. Input schemas live in
// `schemas.ts`; these describe what handlers return so the worker and the web
// app never redefine the same model twice.
//
// Raw-row responses derive straight from the Drizzle table types via type-only
// imports (erased from the browser bundle). The one twist: `c.json()` serializes
// `Date` columns to ISO strings over the wire, so `Serialized<T>` maps every
// `Date` field to `string`. The worker's serializers (api/serialize.ts) are
// typed to return these, so a schema change that breaks the shape is a compile
// error on both sides.

import type {
  ContactKeySource,
  MailboxType,
  MessageDirection,
  PgpMode,
  SpamFilterLevel,
  UserRole,
} from "@cfmail/db/enums";
import type {
  draft,
  folder,
  label,
  message,
  RuleAction,
  RuleCondition,
  reminder,
  rule,
  thread,
} from "@cfmail/db/schema";
import type { MAIL_VIEWS } from "./schemas.ts";

// Re-exported so the web app gets the rule JSON shapes without importing @cfmail/db.
export type { RuleAction, RuleCondition };

/** Map Drizzle `Date` columns to the `string` form `c.json()` actually sends. */
export type Serialized<T> = {
  [K in keyof T]: T[K] extends Date ? string : [T[K]] extends [Date | null] ? string | null : T[K];
};

// ─── Raw-row DTOs ───────────────────────────────────────────────────────────

/**
 * `bimiSenders`: lowercased From addresses of the thread whose every inbound
 * message passed DMARC. A list row shows a brand logo for a participant only
 * when its lowercased address is in here.
 */
export type ThreadDto = Serialized<typeof thread.$inferSelect> & {
  bimiSenders: string[];
};
// The stored correspondent key matching a message's sender, attached by the
// thread-detail route so the reader can show which key verified a signature and
// whether the owner has confirmed it out-of-band.
export interface MessagePgpKeyDto {
  fingerprint: string;
  source: ContactKeySource;
  verified: boolean;
}
/** `dmarcPass`: the stored DMARC result is "pass", the only case a brand logo is shown. */
export type MessageDto = Serialized<typeof message.$inferSelect> & {
  pgpKey?: MessagePgpKeyDto | null;
  dmarcPass: boolean;
};
// The resolved outbound payload + attempt counter stay server-side — drafts only
// expose `scheduledFor` (pending) and `scheduledError` (terminal failure) so the
// UI can show/cancel/flag a scheduled send.
export type DraftDto = Omit<
  Serialized<typeof draft.$inferSelect>,
  "scheduledPayload" | "scheduledAttempts"
>;
export type LabelDto = typeof label.$inferSelect; // no date columns

export type ReminderDto = Serialized<typeof reminder.$inferSelect>;

/** An inbound rule; `conditions`/`actions` keep their typed JSON shape. */
export type RuleDto = Serialized<typeof rule.$inferSelect>;

/** A custom folder plus its live thread counts (total + unread). */
export type FolderDto = Serialized<typeof folder.$inferSelect> & {
  total: number;
  unread: number;
};

// ─── Computed / mapped DTOs ─────────────────────────────────────────────────

export interface MailboxSummaryDto {
  id: string;
  address: string;
  displayName: string | null;
  type: MailboxType;
  expiresAt: string | null;
  role: "owner" | "member";
  perms: number;
  unread: number;
  pgpMode: PgpMode;
  /** Whether reader AI features (summaries, smart reply, thread summary) are on. */
  aiFeatures: boolean;
  /** Opted out of the combined All Mail view (list, counts and sidebar badge). */
  excludeFromAll: boolean;
}

export interface SearchResultDto {
  messageId: string;
  threadId: string;
  mailboxId: string;
  mailboxAddress: string;
  subject: string;
  snippet: string;
  fromName: string | null;
  fromAddr: string;
  toAddrs: (typeof message.$inferSelect)["toAddrs"];
  direction: MessageDirection;
  flags: number;
  hasAttachments: boolean;
  receivedAt: string | null;
  sentAt: string | null;
  /** The thread's state (`flags` only carries a per-message TRASH). */
  trashed: boolean;
  spam: boolean;
  /** The message's DMARC result is "pass"; a brand logo is shown only then. */
  dmarcPass: boolean;
}

export interface ContactDto {
  address: string;
  name?: string;
}

export interface MeUserDto {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  role: UserRole;
  twoFactorEnabled?: boolean;
  /** Raw JSON string of UserPrefs (see parseUserPrefs). */
  preferences?: string | null;
}

/**
 * App-level, per-user preferences. Stored as a JSON object string on the user
 * row and written back whole, so every client must round-trip keys it doesn't
 * know: overlay only the keys it changed onto the object it read.
 */
export interface UserPrefs {
  // reading & display
  density?: "comfortable" | "compact";
  defaultView?: MailView;
  autoMarkRead?: boolean;
  // compose
  composeInNewWindow?: boolean;
  composeDefaultMode?: "text" | "markdown" | "html";
  sendShortcut?: boolean;
  replyAllDefault?: boolean;
  // date & time
  dateFormat?: DateFormat;
  timeFormat?: "12h" | "24h";
  // which maps service event/address links open in ("auto" picks by device)
  mapProvider?: "auto" | "google" | "apple";
  // show the AI summary line under each row in the list (default on when the
  // mailbox has AI features enabled). Purely a display toggle — no spend impact.
  aiSummaries?: boolean;
  // reusable compose snippets, insertable at the caret from the composer
  templates?: EmailTemplate[];
}

/** A saved compose snippet. `body` may contain {{placeholder}} tokens. */
export interface EmailTemplate {
  id: string;
  name: string;
  // Optional subject — fills the compose subject only when it's still empty.
  subject?: string;
  body: string;
}

/**
 * Explicit date layouts (order + separator + numeric/named month + year width),
 * not country presets. Rendered by lib/time.ts. Examples assume 2026-06-24:
 *   dmy-dot   24.06.2026   dmy-dot-2   24.06.26
 *   dmy-slash 24/06/2026   dmy-slash-2 24/06/26
 *   mdy-slash 06/24/2026   mdy-slash-2 06/24/26
 *   iso       2026-06-24
 *   d-mon-y   24 Jun 2026  d-month-y   24 June 2026
 *   mon-d-y   Jun 24, 2026 month-d-y   June 24, 2026
 */
export type DateFormat =
  | "dmy-dot"
  | "dmy-dot-2"
  | "dmy-slash"
  | "dmy-slash-2"
  | "mdy-slash"
  | "mdy-slash-2"
  | "iso"
  | "d-mon-y"
  | "d-month-y"
  | "mon-d-y"
  | "month-d-y";

/** Parse the raw `preferences` JSON string into a typed object; never throws. */
export function parseUserPrefs(raw: string | null | undefined): UserPrefs {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as UserPrefs) : {};
  } catch {
    return {};
  }
}

export interface MessageLabelDto {
  id: string;
  name: string;
  color: string;
}

/** A stored attachment's metadata (bytes are fetched from the `/raw` route). */
export interface AttachmentDto {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  /** Inline (cid) part embedded in the HTML body rather than a real attachment. */
  inline: boolean;
  contentId: string | null;
}

/** One participant of a calendar invite (organizer or attendee). */
export interface CalendarPersonDto {
  name: string | null;
  email: string | null;
  /** RFC 5545 PARTSTAT (NEEDS-ACTION/ACCEPTED/DECLINED/…); attendees only. */
  status: string | null;
}

/**
 * A calendar invite (RFC 5545 VEVENT) carried by a message, surfaced for the
 * event banner. Display-only — we don't manage calendars.
 *
 * `start`/`end` are UTC instants (ISO 8601 ending in `Z`). A zoned time is
 * converted (TZID via the invite's VTIMEZONE or the IANA database). Two kinds
 * carry no instant and are sent as if they were UTC, to be formatted in UTC:
 * `allDay` (a date: midnight UTC of that day, `end` exclusive) and
 * `floating` (a wall-clock time with no resolvable zone). Bodies cached before
 * this contract still hold `YYYY-MM-DD` and zoneless `YYYY-MM-DDTHH:MM:SS`;
 * clients accept those too, as all-day and floating respectively.
 */
export interface CalendarEventDto {
  /** Calendar METHOD: REQUEST (invite), REPLY, CANCEL, PUBLISH, … */
  method: string | null;
  summary: string | null;
  description: string | null;
  location: string | null;
  start: string | null;
  end: string | null;
  allDay: boolean;
  floating?: boolean;
  organizer: CalendarPersonDto | null;
  attendees: CalendarPersonDto[];
  /** Raw RRULE when the event recurs (presence ⇒ "Repeats"). */
  rrule: string | null;
  /** Video-conference join URL (Zoom/Meet/Teams/Jitsi/…) when one is found. */
  meetingUrl: string | null;
}

/** Full message body, parsed on demand from the raw `.eml` in R2. */
export interface MessageBodyDto {
  html: string | null;
  text: string | null;
  attachments: AttachmentDto[];
  /** Present when the message carries an iCalendar invite. */
  calendar?: CalendarEventDto | null;
  /** Tracking beacons stripped from `html` before it was served. */
  trackersBlocked: number;
}

/**
 * Outcome of a List-Unsubscribe action. `unsubscribed` = handled server-side (an
 * RFC 8058 one-click POST or a mailto request was sent). `open` = the only target
 * is an https page the client must open in a new tab (carries `url`).
 */
export interface UnsubscribeResultDto {
  status: "unsubscribed" | "open";
  method: "one-click" | "email" | "link";
  url?: string;
}

/** AI-drafted reply options for a message (may be empty if AI is unavailable). */
export interface SmartReplyDto {
  suggestions: string[];
}

/** AI catch-up summary of a thread as short bullets (empty if unavailable). */
export interface ThreadSummaryDto {
  bullets: string[];
}

export type MailView = (typeof MAIL_VIEWS)[number];
export type FolderCountsDto = Record<MailView, { total: number; unread: number }>;

// ─── Response envelopes (used by handlers via `satisfies`) ──────────────────

export interface ThreadListDto {
  threads: ThreadDto[];
  /** Keyset cursor for the next (older) page, or null when the list is exhausted. */
  nextCursor?: string | null;
}
export interface ThreadDetailDto {
  thread: ThreadDto;
  messages: MessageDto[];
}
export interface FolderCountsResponseDto {
  counts: FolderCountsDto;
}
export interface MailboxListDto {
  mailboxes: MailboxSummaryDto[];
}
export interface MailboxSettingsDto {
  id: string;
  type: MailboxType;
  displayName: string | null;
  signature: string | null;
  replyTo: string | null;
  spamFilter: SpamFilterLevel;
  spamAiTokenCap: number | null;
  spamUsage: { period: string; calls: number; tokens: number } | null;
  // Reader AI features (summary/category, smart reply, thread summarize).
  aiFeatures: boolean;
  aiTokenCap: number | null;
  aiUsage: { period: string; calls: number; tokens: number } | null;
  // Gateway PGP. The private key/passphrase are never sent; `pgpConfigured` says
  // whether a keypair exists, and the armored public key is shareable.
  pgpMode: PgpMode;
  pgpFingerprint: string | null;
  pgpPublicKey: string | null;
  pgpConfigured: boolean;
  // Auto-discover correspondent keys via WKD (see schema). Toggle in settings.
  pgpAutoFetch: boolean;
  // Keep the mailbox out of the combined All Mail view (see schema).
  excludeFromAll: boolean;
}

export interface ContactKeyDto {
  id: string;
  email: string;
  fingerprint: string;
  source: ContactKeySource;
  verified: boolean;
  expiresAt: string | null;
  createdAt: string;
}
export interface ContactKeysDto {
  keys: ContactKeyDto[];
}
/** Returned once when a mailbox keypair is generated or imported. */
export interface PgpKeyResultDto {
  fingerprint: string;
  publicKey: string;
}
/** Result of trusting an inbound sender's key (from the message or via WKD). */
export interface TrustSenderDto {
  fingerprint: string;
  source: ContactKeySource;
  verify: "good" | "bad" | "unknown" | null;
}
export interface MailboxMemberDto {
  userId: string;
  perms: number;
  email: string;
  name: string;
}
export interface MailboxMembersDto {
  /** Never a member: the add-member list leaves them out. */
  ownerUserId: string | null;
  members: MailboxMemberDto[];
}
export interface MailboxInviteDto {
  id: string;
  email: string;
  perms: number;
  createdAt: string;
}
export interface MailboxInvitesDto {
  invites: MailboxInviteDto[];
}
/** POST /api/mailboxes/:id/invites: an existing account became a member at once, or an invite is pending. */
export type MailboxInviteCreatedDto =
  { status: "member"; member: MailboxMemberDto } | { status: "invited"; invite: MailboxInviteDto };
export interface DraftListDto {
  drafts: DraftDto[];
  /** Keyset cursor for the next (older) page, or null when the list is exhausted. */
  nextCursor?: string | null;
}
export interface DraftDetailDto {
  draft: DraftDto;
}
export interface LabelListDto {
  labels: LabelDto[];
}
export interface FolderListDto {
  folders: FolderDto[];
}
export interface RuleListDto {
  rules: RuleDto[];
}
export interface ReminderListDto {
  reminders: ReminderDto[];
}
/** One batch of running a rule over stored mail: how many messages it looked at
 * and matched, and where the next batch starts (null when there is none). */
export interface RuleRunDto {
  scanned: number;
  matched: number;
  cursor: string | null;
}
/** Result of cloning a rule; `strippedLabels` names applyLabel targets that had
 * no counterpart in the destination mailbox and were dropped (cross-mailbox).
 * `strippedFolder`: a moveFolder action was dropped because the folder isn't
 * the cloner's (folders are per user, and a rule files as its creator). */
export interface RuleCloneResultDto {
  id: string;
  strippedLabels: string[];
  strippedFolder?: boolean;
}
export interface MessageLabelsDto {
  labels: Record<string, MessageLabelDto[]>;
}
/** Distinct labels per thread id (aggregated across the thread's messages). */
export interface ThreadLabelsDto {
  labels: Record<string, MessageLabelDto[]>;
}
export interface SearchResultsDto {
  results: SearchResultDto[];
  hasMore: boolean;
}
export interface ContactsDto {
  contacts: ContactDto[];
}
export interface MeDto {
  user: MeUserDto | null;
}

// ─── Push (APNs) ────────────────────────────────────────────────────────────

/** GET /api/push/config. `apnsTopic` is the bundle id APNs pushes go to, null while unconfigured. */
export interface PushConfigDto {
  apnsTopic: string | null;
}

/** PUT /api/push/devices. `active`: the server will deliver APNs alerts to this device. */
export interface PushDeviceDto {
  active: boolean;
}

/** GET /api/push/preview/:messageId, what the Notification Service Extension shows. */
export interface PushPreviewDto {
  title: string;
  subtitle: string;
  body: string;
  /** The app badge: unread across the user's mailboxes that count toward All Mail. */
  unreadTotal: number;
}

/** GET/PUT /api/admin/apns. The signing key itself is never returned. */
export interface ApnsConfigDto {
  configured: boolean;
  keyId: string | null;
  teamId: string | null;
  bundleId: string | null;
}

// ─── IMAP / app passwords ───────────────────────────────────────────────────

export interface ImapConnectionDto {
  host: string;
  port: number;
}

export interface AppPasswordDto {
  id: string;
  name: string;
  mailboxId: string;
  mailboxAddress: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface AppPasswordListDto {
  passwords: AppPasswordDto[];
  /** Null until an admin sets the IMAP hostname. */
  imap: ImapConnectionDto | null;
}

/** An MCP client the user has granted access to their mail over OAuth. */
export interface ConnectedAppDto {
  clientId: string;
  name: string;
  uri: string | null;
  icon: string | null;
  grantedAt: string;
}

export interface ConnectedAppListDto {
  apps: ConnectedAppDto[];
  /** The MCP endpoint to give a client. */
  mcpUrl: string;
}

/** The plaintext is returned exactly once, at creation. */
export interface AppPasswordCreatedDto {
  id: string;
  password: string;
  username: string;
}
