// The client contract: one real response per endpoint the iOS app decodes,
// captured from the composed app over seeded data and committed as JSON under
// apps/ios/CFMailTests/Fixtures, where the Swift tests decode them. A normal run
// fails on any drift from the committed file; \`pnpm fixtures\` rewrites them.
import { env } from "cloudflare:test";
import {
  contactKey,
  domain,
  mailbox,
  mailboxMember,
  message,
  thread,
  user,
} from "@cfmail/db/schema";
import { hubEvent } from "@cfmail/shared/events";
import { Perm } from "@cfmail/shared/permissions";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApi } from "../src/api/index.ts";
import { APNS_CONFIG_KEY, IMAP_HOST_KEY, IMAP_PORT_KEY, setConfig } from "../src/config.ts";
import type { Env } from "../src/env.ts";
import { ingestRaw } from "../src/mail/ingest.ts";
import { applyMigrationsOnce, db, e, resetDb } from "./support/app.ts";

const fixtures = env as unknown as { FIXTURES: Fetcher; UPDATE_FIXTURES: boolean };

const DAY = 86_400_000;
const FIXED_NOW = Date.UTC(2026, 0, 1);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

// Ids minted during seeding, named so the fixtures read as what they are.
const aliases = new Map<string, string>();

// A time within two months of the real clock was minted by this run; it is
// pinned to FIXED_NOW plus its whole-day offset. Seeded times are older and kept.
function pinTime(ms: number): number | null {
  const offset = ms - Date.now();
  return Math.abs(offset) > 60 * DAY ? null : FIXED_NOW + Math.round(offset / DAY) * DAY;
}

// Fixed clock, fixed ids, sorted keys: the same response always writes the same file.
function normalize(value: unknown): unknown {
  const uuids = new Map<string, string>();
  const uuid = (u: string) => {
    let id = uuids.get(u);
    if (!id) {
      id = `00000000-0000-4000-8000-${String(uuids.size + 1).padStart(12, "0")}`;
      uuids.set(u, id);
    }
    return id;
  };
  const ids = (s: string) => {
    let out = s;
    for (const [from, to] of aliases) out = out.replaceAll(from, to);
    return out.replace(UUID, uuid);
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const t = ISO.test(v) ? pinTime(Date.parse(v)) : null;
      return t === null ? ids(v) : new Date(t).toISOString();
    }
    if (typeof v === "number" && v > 1e12) return pinTime(v) ?? v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(o)
          .toSorted()
          .map((k) => [ids(k), walk(o[k])]),
      );
    }
    return v;
  };
  return walk(value);
}

async function matchFixture(name: string, value: unknown): Promise<void> {
  const live = `${JSON.stringify(normalize(value), null, 2)}\n`;
  const url = `http://fixtures/${name}.json`;
  const res = await fixtures.FIXTURES.fetch(url);
  const committed = res.status === 200 ? await res.text() : null;
  if (fixtures.UPDATE_FIXTURES) {
    if (committed !== live) await fixtures.FIXTURES.fetch(url, { method: "PUT", body: live });
    return;
  }
  expect(committed, `${name}.json is missing: run pnpm fixtures`).not.toBeNull();
  expect(
    JSON.parse(live),
    `the live response drifted from ${name}.json: update the iOS model, then run pnpm fixtures`,
  ).toEqual(JSON.parse(committed!));
}

const OWNER_EMAIL = "owner@example.com";
const PASSWORD = "longenough123";
const MAILBOX_ID = "mailbox-team";
const PERSONAL_ID = "mailbox-personal";
const PLAIN_THREAD = "thread-plain";
const PLAIN_MESSAGE = "msg-plain";
const DEVICE_TOKEN = "ab".repeat(32);
const BUNDLE_ID = "dev.example.cfmail";

const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};

function api(
  method: string,
  path: string,
  body?: unknown,
  opts: { as?: string; env?: Env; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { cookie: cookies[opts.as ?? "owner"] ?? "" };
  let payload: BodyInit | undefined;
  if (typeof body === "string") payload = body;
  else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  return Promise.resolve(
    buildApi().request(
      `http://localhost${path}`,
      { method, body: payload, headers: { ...headers, ...opts.headers } },
      opts.env ?? (e as unknown as Env),
    ),
  );
}

async function ok<T = Record<string, unknown>>(res: Promise<Response>): Promise<T> {
  const r = await res;
  const text = await r.text();
  expect(r.status, text).toBeLessThan(300);
  return JSON.parse(text) as T;
}

const sessionCookie = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .join("; ");

async function addUser(key: string, email: string, name: string): Promise<string> {
  await ok(api("POST", "/api/users", { email, name, password: PASSWORD }));
  const row = await db().query.user.findFirst({ where: eq(user.email, email) });
  aliases.set(row!.id, `user-${key}`);
  return row!.id;
}

const CRLF = "\r\n";
const ICS = [
  "BEGIN:VCALENDAR",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:planning-2025@elsewhere.test",
  "SUMMARY:Quarterly planning",
  "DTSTART:20250624T130000Z",
  "DTEND:20250624T140000Z",
  "LOCATION:Room 4",
  "ORGANIZER;CN=Alice Boss:mailto:alice@elsewhere.test",
  "ATTENDEE;CN=Team;PARTSTAT=NEEDS-ACTION:mailto:team@example.com",
  "END:VEVENT",
  "END:VCALENDAR",
].join(CRLF);

const INVITE_EML = [
  "From: Alice Boss <alice@elsewhere.test>",
  "To: Team <team@example.com>",
  "Subject: Quarterly planning",
  "Date: Thu, 01 May 2025 09:00:00 +0000",
  "Message-ID: <planning-2025@elsewhere.test>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="outer"',
  "",
  "--outer",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Agenda attached. See you there.",
  "--outer",
  "Content-Type: text/calendar; charset=utf-8; method=REQUEST",
  "",
  ICS,
  "--outer",
  'Content-Type: application/pdf; name="agenda.pdf"',
  'Content-Disposition: attachment; filename="agenda.pdf"',
  "Content-Transfer-Encoding: base64",
  "",
  btoa("%PDF-1.4 agenda"),
  "--outer--",
  "",
].join(CRLF);

beforeAll(async () => {
  await applyMigrationsOnce();
  await resetDb();
  aliases.clear();
  const boot = await api("POST", "/api/bootstrap", {
    email: OWNER_EMAIL,
    name: "Owner",
    password: PASSWORD,
  });
  expect(boot.status).toBe(200);
  cookies.owner = sessionCookie(boot);
  const owner = await db().query.user.findFirst({ where: eq(user.email, OWNER_EMAIL) });
  aliases.set(owner!.id, "user-owner");
  ids.member = await addUser("member", "member@example.com", "Member");
  ids.reader = await addUser("reader", "reader@example.com", "Reader");
  const signIn = await api(
    "POST",
    "/api/auth/sign-in/email",
    { email: "member@example.com", password: PASSWORD },
    { headers: { origin: "http://localhost" } },
  );
  expect(signIn.status).toBe(200);
  cookies.member = sessionCookie(signIn);

  const d = db();
  await d.insert(domain).values({ id: "domain-1", name: "example.com", allowedKinds: 15 });
  await d.insert(mailbox).values([
    {
      id: MAILBOX_ID,
      domainId: "domain-1",
      localPart: "team",
      displayName: "Team",
      type: "group",
      ownerUserId: owner!.id,
      createdAt: new Date("2025-01-02T00:00:00Z"),
    },
    {
      id: PERSONAL_ID,
      domainId: "domain-1",
      localPart: "owner",
      type: "personal",
      ownerUserId: owner!.id,
      createdAt: new Date("2025-01-01T00:00:00Z"),
    },
  ]);
  await d
    .insert(mailboxMember)
    .values({ mailboxId: MAILBOX_ID, userId: ids.member, perms: Perm.READ });
  await d.insert(contactKey).values({
    id: "contact-key-1",
    mailboxId: MAILBOX_ID,
    email: "alice@elsewhere.test",
    publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\nx\n-----END PGP PUBLIC KEY BLOCK-----",
    fingerprint: "0123456789ABCDEF0123456789ABCDEF01234567",
    createdAt: new Date("2025-01-03T00:00:00Z"),
  });
  await d.insert(thread).values({
    id: PLAIN_THREAD,
    mailboxId: MAILBOX_ID,
    subject: "Lunch on Friday?",
    subjectNorm: "lunch on friday?",
    participants: [{ address: "bob@elsewhere.test", name: "Bob" }],
    msgCount: 1,
    unreadCount: 1,
    lastMsgAt: new Date("2025-04-30T12:00:00Z"),
  });
  await d.insert(message).values({
    id: PLAIN_MESSAGE,
    mailboxId: MAILBOX_ID,
    threadId: PLAIN_THREAD,
    direction: "in",
    fromAddr: "bob@elsewhere.test",
    fromName: "Bob",
    subject: "Lunch on Friday?",
    snippet: "Are you free?",
    receivedAt: new Date("2025-04-30T12:00:00Z"),
    createdAt: new Date("2025-04-30T12:00:00Z"),
  });

  const invite = await ingestRaw(e as unknown as Env, d, {
    mailboxId: MAILBOX_ID,
    raw: new TextEncoder().encode(INVITE_EML).buffer as ArrayBuffer,
    direction: "in",
    deliveredTo: "team@example.com",
    flags: 0,
    receivedAt: new Date("2025-05-01T09:00:00Z"),
    sentAt: null,
    spam: null,
  });
  ids.inviteMessage = invite.messageId;
  ids.inviteThread = invite.threadId;
  aliases.set(invite.messageId, "msg-invite");
  aliases.set(invite.threadId, "thread-invite");
  await d
    .update(message)
    .set({
      spamAuth: { spf: "pass", dkim: "pass", dmarc: "pass" },
      createdAt: new Date("2025-05-01T09:00:00Z"),
    })
    .where(eq(message.id, invite.messageId));

  await setConfig(d, IMAP_HOST_KEY, "imap.example.com");
  await setConfig(d, IMAP_PORT_KEY, "993");
  await setConfig(
    d,
    APNS_CONFIG_KEY,
    JSON.stringify({
      keyP8: "unused",
      keyId: "ABCDEFGHIJ",
      teamId: "KLMNOPQRST",
      bundleId: BUNDLE_ID,
    }),
  );
});

afterAll(async () => {
  await e.DB.prepare("DELETE FROM system_config WHERE key IN (?1, ?2, ?3)")
    .bind(IMAP_HOST_KEY, IMAP_PORT_KEY, APNS_CONFIG_KEY)
    .run();
});

describe("client contract fixtures", () => {
  it("me", async () => {
    await matchFixture("me", await ok(api("GET", "/api/me")));
  });

  it("mailboxes", async () => {
    await matchFixture("mailboxes", await ok(api("GET", "/api/mailboxes")));
  });

  it("mailbox settings", async () => {
    await matchFixture(
      "mailbox-settings",
      await ok(api("GET", `/api/mailboxes/${MAILBOX_ID}/settings`)),
    );
  });

  it("mailbox contact keys", async () => {
    await matchFixture(
      "mailbox-contact-keys",
      await ok(api("GET", `/api/mailboxes/${MAILBOX_ID}/contacts`)),
    );
  });

  it("mailbox members", async () => {
    await matchFixture(
      "mailbox-members",
      await ok(api("GET", `/api/mailboxes/${MAILBOX_ID}/members`)),
    );
  });

  it("mailbox invites, created for an existing user and for a new address", async () => {
    const perms = { read: true, write: true, manage: false };
    await matchFixture(
      "mailbox-invite-created-member",
      await ok(
        api("POST", `/api/mailboxes/${MAILBOX_ID}/invites`, {
          email: "reader@example.com",
          ...perms,
        }),
      ),
    );
    await matchFixture(
      "mailbox-invite-created-invited",
      await ok(
        api("POST", `/api/mailboxes/${MAILBOX_ID}/invites`, {
          email: "newcomer@example.com",
          ...perms,
        }),
      ),
    );
    await matchFixture(
      "mailbox-invites",
      await ok(api("GET", `/api/mailboxes/${MAILBOX_ID}/invites`)),
    );
  });

  it("user directory", async () => {
    await matchFixture("users-directory", await ok(api("GET", "/api/users/directory")));
  });

  it("thread list", async () => {
    await matchFixture(
      "threads",
      await ok(api("GET", `/api/threads?mailboxId=${MAILBOX_ID}&view=inbox&limit=50`)),
    );
  });

  it("thread counts", async () => {
    await matchFixture(
      "thread-counts",
      await ok(api("GET", `/api/threads/counts?mailboxId=${MAILBOX_ID}`)),
    );
  });

  it("thread detail", async () => {
    await matchFixture("thread", await ok(api("GET", `/api/threads/${ids.inviteThread}`)));
  });

  it("message body with a calendar invite and an attachment", async () => {
    await matchFixture(
      "message-body",
      await ok(api("GET", `/api/messages/${ids.inviteMessage}/body`)),
    );
  });

  it("labels", async () => {
    const created = await ok<{ id: string }>(
      api("POST", "/api/labels", { mailboxId: MAILBOX_ID, name: "Work", color: "#3366ff" }),
    );
    await matchFixture("label-created", created);
    await ok(api("PUT", `/api/labels/${created.id}/threads/${ids.inviteThread}`));
    await matchFixture("labels", await ok(api("GET", `/api/labels?mailboxId=${MAILBOX_ID}`)));
    await matchFixture(
      "labels-by-threads",
      await ok(api("GET", `/api/labels/by-threads?id=${ids.inviteThread}&id=${PLAIN_THREAD}`)),
    );
  });

  it("folders", async () => {
    const created = await ok<{ id: string }>(
      api("POST", "/api/folders", { name: "Receipts", color: "#22aa55" }),
    );
    await matchFixture("folder-created", created);
    await api("POST", `/api/folders/${created.id}/threads`, { threadIds: [ids.inviteThread] });
    await matchFixture("folders", await ok(api("GET", "/api/folders")));
    await matchFixture(
      "folder-threads",
      await ok(api("GET", `/api/folders/${created.id}/threads?limit=50`)),
    );
  });

  it("rules", async () => {
    await matchFixture(
      "rule-created",
      await ok(
        api("POST", "/api/rules", {
          mailboxId: MAILBOX_ID,
          name: "Newsletters",
          conditions: [{ field: "from", op: "contains", value: "news@" }],
          conditionMode: "all",
          actions: [{ type: "markRead" }],
        }),
      ),
    );
    const list = await ok(api("GET", `/api/rules?mailboxId=${MAILBOX_ID}`));
    await matchFixture("rules", list);
    const { rules } = list as { rules: { id: string }[] };
    await matchFixture(
      "rule-run",
      await ok(api("POST", `/api/rules/${rules[0]!.id}/run`, { dryRun: true })),
    );
  });

  it("reminders", async () => {
    await matchFixture(
      "reminder-created",
      await ok(
        api("POST", "/api/reminders", {
          mailboxId: MAILBOX_ID,
          threadId: ids.inviteThread,
          remindAt: Date.now() + 2 * DAY,
          note: "Book the room",
        }),
      ),
    );
    await matchFixture("reminders", await ok(api("GET", "/api/reminders")));
  });

  it("drafts", async () => {
    const created = await ok<{ draft: { id: string } }>(
      api("POST", "/api/drafts", {
        mailboxId: MAILBOX_ID,
        to: [{ address: "alice@elsewhere.test", name: "Alice Boss" }],
        subject: "Re: Quarterly planning",
        body: "Count me in.",
      }),
    );
    await matchFixture("draft-created", created);
    await matchFixture(
      "drafts",
      await ok(api("GET", `/api/drafts?mailboxId=${MAILBOX_ID}&limit=50`)),
    );
    await matchFixture("draft", await ok(api("GET", `/api/drafts/${created.draft.id}`)));
  });

  it("search", async () => {
    await matchFixture(
      "search",
      await ok(api("GET", `/api/search?q=planning&mailboxId=${MAILBOX_ID}&limit=25&page=0`)),
    );
  });

  it("contacts and the blocklist check", async () => {
    await matchFixture("contacts", await ok(api("GET", "/api/contacts")));
    await matchFixture(
      "blocklist-check",
      await ok(api("POST", "/api/blocklist/check", { addresses: ["alice@elsewhere.test"] })),
    );
  });

  it("app passwords", async () => {
    const created = await ok<{ password: string }>(
      api("POST", "/api/app-passwords", { mailboxId: MAILBOX_ID, name: "iPhone" }),
    );
    expect(created.password).toMatch(/^[a-z0-9]{5}(-[a-z0-9]{5}){3}$/);
    await matchFixture("app-password-created", { ...created, password: "abcde-fghjk-mnpqr-stuvw" });
    await matchFixture("app-passwords", await ok(api("GET", "/api/app-passwords")));
  });

  it("push", async () => {
    await ok(
      api("PUT", `/api/push/mailboxes/${MAILBOX_ID}`, {
        high: "important",
        normal: "normal",
        low: "none",
      }),
    );
    await matchFixture("push-mailboxes", await ok(api("GET", "/api/push/mailboxes")));
    await matchFixture("push-config", await ok(api("GET", "/api/push/config")));
    await matchFixture(
      "push-device",
      await ok(
        api("PUT", "/api/push/devices", {
          token: DEVICE_TOKEN,
          environment: "production",
          bundleId: BUNDLE_ID,
        }),
      ),
    );
    await matchFixture(
      "push-preview",
      await ok(api("GET", `/api/push/preview/${ids.inviteMessage}`)),
    );
  });

  it("temp domains", async () => {
    await matchFixture("temp-domains", await ok(api("GET", "/api/temp/domains")));
  });

  it("attachment upload", async () => {
    await matchFixture(
      "attachment-upload",
      await ok(
        api("POST", "/api/attachments/upload", "hello bytes", {
          headers: { "content-type": "text/plain", "x-filename": "note.txt" },
        }),
      ),
    );
  });

  it("thread and message patches", async () => {
    await matchFixture(
      "message-patch",
      await ok(api("PATCH", `/api/messages/${PLAIN_MESSAGE}`, { starred: true })),
    );
    await matchFixture(
      "thread-patch",
      await ok(api("PATCH", `/api/threads/${PLAIN_THREAD}`, { trashed: true })),
    );
  });

  it("send", async () => {
    const send = vi.fn(async () => ({ messageId: "platform-mid" }));
    const sendEnv = { ...e, EMAIL: { send } } as unknown as Env;
    await matchFixture(
      "message-send",
      await ok(
        api(
          "POST",
          "/api/messages/send",
          {
            mailboxId: MAILBOX_ID,
            to: [{ address: "alice@elsewhere.test" }],
            subject: "Re: Quarterly planning",
            text: "Count me in.",
          },
          { env: sendEnv },
        ),
      ),
    );
  });

  it("the error envelope", async () => {
    const invalid = await api("POST", "/api/labels", { mailboxId: MAILBOX_ID, name: "" });
    expect(invalid.status).toBe(400);
    await matchFixture("error-validation", await invalid.json());
    const forbidden = await api(
      "PATCH",
      `/api/threads/${ids.inviteThread}`,
      { trashed: true },
      { as: "member" },
    );
    expect(forbidden.status).toBe(403);
    await matchFixture("error-forbidden", await forbidden.json());
  });

  it("one of every hub event", async () => {
    const samples = [
      {
        type: "new_message",
        mailboxId: MAILBOX_ID,
        messageId: "msg-invite",
        threadId: "thread-invite",
        notify: true,
      },
      {
        type: "message_sent",
        mailboxId: MAILBOX_ID,
        messageId: "msg-sent",
        threadId: "thread-invite",
      },
      { type: "thread_updated", mailboxId: MAILBOX_ID, threadId: "thread-invite" },
      { type: "thread_read", mailboxId: MAILBOX_ID, threadId: "thread-invite", read: true },
      { type: "mailbox_read", mailboxId: MAILBOX_ID },
      { type: "mailbox_expired", mailboxId: "mailbox-temp" },
      { type: "mailbox_changed", mailboxId: MAILBOX_ID },
      {
        type: "scheduled_send_failed",
        mailboxId: MAILBOX_ID,
        draftId: "draft-1",
        error: "The recipient's server refused the message.",
      },
      {
        type: "reminder_fired",
        reminderId: "reminder-1",
        mailboxId: MAILBOX_ID,
        threadId: "thread-invite",
        subject: "Quarterly planning",
        note: "Book the room",
      },
      { type: "ping", ts: FIXED_NOW },
    ];
    expect(samples.map((s) => s.type)).toEqual(hubEvent.options.map((o) => o.shape.type.value));
    for (const s of samples) expect(hubEvent.parse(s)).toEqual(s);
    await matchFixture("hub-events", samples);
  });
});
