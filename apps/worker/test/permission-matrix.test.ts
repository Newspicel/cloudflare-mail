// Who may change what, route by route and tool by tool. Each case names the
// permission bits it needs; the mailbox owner always may, a member may when
// their perms hold every bit, and a refused call answers 403/404 and leaves
// every row as it was. A READ member looks and changes nothing shared; a
// WRITE-only member sends and drafts but changes no thread or message state.
import {
  contactKey,
  folder,
  label,
  mailboxInvite,
  message,
  messageLabel,
  rule,
  thread,
} from "@cfmail/db/schema";
import { has, Perm, type PermBit } from "@cfmail/shared/permissions";
import { Hono } from "hono";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { appPasswordsRoutes } from "../src/api/app-passwords.ts";
import { draftsRoutes } from "../src/api/drafts.ts";
import { foldersRoutes } from "../src/api/folders.ts";
import { labelsRoutes } from "../src/api/labels.ts";
import { mailboxesRoutes } from "../src/api/mailboxes.ts";
import { messagesRoutes } from "../src/api/messages.ts";
import { pushRoutes } from "../src/api/push.ts";
import { remindersRoutes } from "../src/api/reminders.ts";
import { rulesRoutes } from "../src/api/rules.ts";
import { threadsRoutes } from "../src/api/threads.ts";
import type { AppBindings, Env } from "../src/env.ts";
import { applyMigrationsOnce, db, e, mountApp, resetDb, type TestUser } from "./support/app.ts";
import { callTool, grantMcpConsent, mintMcpToken, seedMcpClient } from "./support/mcp.ts";
import {
  ADMIN_ID,
  grantMember,
  MAILBOX_ID,
  MEMBER_ID,
  member,
  OWNER_ID,
  outsider,
  owner,
  seedBase,
} from "./support/seed.ts";

const T = "thread-m";
const M = "msg-m";
const LABEL = "label-m";
const ATTACHED = "label-attached";
const FOLDER = "folder-m";
const RULE = "rule-m";
const CONTACT = "contact-m";
const INVITE = "invite-m";
const DAY = 86_400_000;

interface Role {
  name: string;
  user: TestUser;
  perms: number | null;
}
const ROLES: Role[] = [
  { name: "owner", user: owner, perms: null },
  { name: "MANAGE", user: member, perms: Perm.MANAGE },
  { name: "WRITE-only", user: member, perms: Perm.WRITE },
  { name: "READ-only", user: member, perms: Perm.READ },
  { name: "non-member", user: outsider, perms: 0 },
];

const mayAct = (role: Role, need: PermBit[]) =>
  role.name === "owner" || need.every((bit) => has(role.perms ?? 0, bit));

const env = {
  ...e,
  EMAIL: { send: vi.fn(async () => ({ messageId: "platform-mid" })) },
} as unknown as Env;

beforeAll(applyMigrationsOnce);

async function seed(role: Role): Promise<void> {
  await resetDb();
  const d = db();
  await seedBase(d);
  if (role.perms) await grantMember(d, role.perms, MAILBOX_ID, MEMBER_ID);
  await grantMember(d, Perm.READ, MAILBOX_ID, ADMIN_ID);
  await seedMcpClient();
  await grantMcpConsent(role.user.id);
  await d.insert(thread).values({
    id: T,
    mailboxId: MAILBOX_ID,
    subject: "Matrix",
    subjectNorm: "matrix",
    msgCount: 1,
    unreadCount: 1,
  });
  await d.insert(message).values({
    id: M,
    mailboxId: MAILBOX_ID,
    threadId: T,
    direction: "in",
    fromAddr: "sender@elsewhere.test",
    subject: "Matrix",
    messageIdHdr: "<matrix@elsewhere.test>",
  });
  await d.insert(label).values([
    { id: LABEL, mailboxId: MAILBOX_ID, name: "Work" },
    { id: ATTACHED, mailboxId: MAILBOX_ID, name: "Done" },
  ]);
  await d.insert(messageLabel).values({ messageId: M, labelId: ATTACHED });
  await d.insert(folder).values({ id: FOLDER, userId: role.user.id, name: "Keep" });
  await d.insert(rule).values({
    id: RULE,
    mailboxId: MAILBOX_ID,
    name: "Rule",
    conditions: [{ field: "from", op: "contains", value: "sender@" }],
    actions: [{ type: "markRead" }],
    createdBy: OWNER_ID,
  });
  await d.insert(contactKey).values({
    id: CONTACT,
    mailboxId: MAILBOX_ID,
    email: "sender@elsewhere.test",
    publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\nx\n-----END PGP PUBLIC KEY BLOCK-----",
    fingerprint: "FPR",
  });
  await d.insert(mailboxInvite).values({
    id: INVITE,
    mailboxId: MAILBOX_ID,
    email: "pending@example.com",
    perms: Perm.READ,
    invitedByUserId: OWNER_ID,
  });
}

const TABLES = [
  "thread",
  "message",
  "message_label",
  "label",
  "folder",
  "thread_folder",
  "draft",
  "rule",
  "reminder",
  "mailbox",
  "mailbox_member",
  "mailbox_invite",
  "contact_key",
  "mailbox_notify",
  "app_password",
];

async function rows(): Promise<unknown[]> {
  const res = await e.DB.batch(
    TABLES.map((t) => e.DB.prepare(`SELECT * FROM ${t} ORDER BY rowid`)),
  );
  return res.map((r) => r.results);
}

const api = () =>
  new Hono<AppBindings>()
    .route("/api/threads", threadsRoutes())
    .route("/api/messages", messagesRoutes())
    .route("/api/labels", labelsRoutes())
    .route("/api/folders", foldersRoutes())
    .route("/api/drafts", draftsRoutes())
    .route("/api/rules", rulesRoutes())
    .route("/api/reminders", remindersRoutes())
    .route("/api/mailboxes", mailboxesRoutes())
    .route("/api/push", pushRoutes())
    .route("/api/app-passwords", appPasswordsRoutes());

interface Case {
  need: PermBit[];
  // Resolves whether the call went through.
  run: (role: Role) => Promise<boolean>;
}

function route(method: string, path: string, body?: unknown): Case["run"] {
  return async (role) => {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "content-type": "application/json" };
    }
    const res = await mountApp(api, role.user).request(path, init, env);
    if (res.status < 300) return true;
    expect([403, 404], await res.text()).toContain(res.status);
    return false;
  };
}

function tool(name: string, args: Record<string, unknown>): Case["run"] {
  return async (role) => {
    const reply = await callTool(await mintMcpToken(role.user.id), name, args, env);
    expect(reply.status).toBe(200);
    if (!reply.result?.isError) return true;
    expect(reply.result.content[0]?.text).toMatch(/forbidden|not_found/);
    return false;
  };
}

const R = Perm.READ;
const W = Perm.WRITE;
const MG = Perm.MANAGE;
const SEND = { to: [{ address: "x@elsewhere.test" }], subject: "Hi", text: "Hello" };

const CASES: Record<string, Case> = {
  "PATCH thread read": { need: [R, W], run: route("PATCH", `/api/threads/${T}`, { read: true }) },
  "PATCH thread trashed": {
    need: [R, W],
    run: route("PATCH", `/api/threads/${T}`, { trashed: true }),
  },
  "PATCH thread spam": { need: [R, W], run: route("PATCH", `/api/threads/${T}`, { spam: true }) },
  "DELETE thread": { need: [R, W], run: route("DELETE", `/api/threads/${T}`) },
  "POST read-all": {
    need: [R, W],
    run: route("POST", "/api/threads/read-all", { mailboxId: MAILBOX_ID, view: "inbox" }),
  },
  "PATCH message seen": { need: [R, W], run: route("PATCH", `/api/messages/${M}`, { seen: true }) },
  "PATCH message starred": {
    need: [R, W],
    run: route("PATCH", `/api/messages/${M}`, { starred: true }),
  },
  "PATCH message trash": {
    need: [R, W],
    run: route("PATCH", `/api/messages/${M}`, { trash: true }),
  },
  "DELETE message": { need: [R, W], run: route("DELETE", `/api/messages/${M}`) },
  "POST send": {
    need: [W],
    run: route("POST", "/api/messages/send", { mailboxId: MAILBOX_ID, ...SEND }),
  },
  "POST label": {
    need: [W],
    run: route("POST", "/api/labels", { mailboxId: MAILBOX_ID, name: "New" }),
  },
  "PATCH label": { need: [W], run: route("PATCH", `/api/labels/${LABEL}`, { name: "Renamed" }) },
  "DELETE label": { need: [W], run: route("DELETE", `/api/labels/${LABEL}`) },
  "PUT label on thread": { need: [R, W], run: route("PUT", `/api/labels/${LABEL}/threads/${T}`) },
  "PUT label on message": { need: [R, W], run: route("PUT", `/api/labels/${LABEL}/messages/${M}`) },
  "DELETE label from thread": {
    need: [R, W],
    run: route("DELETE", `/api/labels/${ATTACHED}/threads/${T}`),
  },
  "POST draft": { need: [W], run: route("POST", "/api/drafts", { mailboxId: MAILBOX_ID }) },
  "POST rule": {
    need: [MG],
    run: route("POST", "/api/rules", {
      mailboxId: MAILBOX_ID,
      name: "New rule",
      conditions: [{ field: "from", op: "contains", value: "y" }],
      actions: [{ type: "markRead" }],
    }),
  },
  "PATCH rule": { need: [MG], run: route("PATCH", `/api/rules/${RULE}`, { enabled: false }) },
  "DELETE rule": { need: [MG], run: route("DELETE", `/api/rules/${RULE}`) },
  "POST rule run": {
    need: [R, W, MG],
    run: route("POST", `/api/rules/${RULE}/run`, { dryRun: false }),
  },
  "PATCH mailbox settings": {
    need: [MG],
    run: route("PATCH", `/api/mailboxes/${MAILBOX_ID}/settings`, { signature: "Cheers" }),
  },
  "PATCH contact key": {
    need: [MG],
    run: route("PATCH", `/api/mailboxes/${MAILBOX_ID}/contacts/${CONTACT}`, { verified: true }),
  },
  "DELETE contact key": {
    need: [MG],
    run: route("DELETE", `/api/mailboxes/${MAILBOX_ID}/contacts/${CONTACT}`),
  },
  "POST member": {
    need: [MG],
    run: route("POST", `/api/mailboxes/${MAILBOX_ID}/members`, {
      mailboxId: MAILBOX_ID,
      userId: ADMIN_ID,
      read: true,
      write: true,
    }),
  },
  "DELETE member": {
    need: [MG],
    run: route("DELETE", `/api/mailboxes/${MAILBOX_ID}/members/${ADMIN_ID}`),
  },
  "POST invite": {
    need: [MG],
    run: route("POST", `/api/mailboxes/${MAILBOX_ID}/invites`, {
      email: "new@example.com",
      read: true,
    }),
  },
  "DELETE invite": {
    need: [MG],
    run: route("DELETE", `/api/mailboxes/${MAILBOX_ID}/invites/${INVITE}`),
  },
  "POST file into own folder": {
    need: [R],
    run: route("POST", `/api/folders/${FOLDER}/threads`, { threadIds: [T] }),
  },
  "POST reminder": {
    need: [R],
    run: route("POST", "/api/reminders", {
      mailboxId: MAILBOX_ID,
      threadId: T,
      remindAt: Date.now() + DAY,
    }),
  },
  "PUT notify tiers": {
    need: [R],
    run: route("PUT", `/api/push/mailboxes/${MAILBOX_ID}`, {
      high: "important",
      normal: "normal",
      low: "none",
    }),
  },
  "POST app password": {
    need: [R],
    run: route("POST", "/api/app-passwords", { mailboxId: MAILBOX_ID, name: "Phone" }),
  },
  "MCP update_thread read": {
    need: [R, W],
    run: tool("update_thread", { threadId: T, read: true }),
  },
  "MCP update_thread trashed": {
    need: [R, W],
    run: tool("update_thread", { threadId: T, trashed: true }),
  },
  "MCP update_thread spam": {
    need: [R, W],
    run: tool("update_thread", { threadId: T, spam: true }),
  },
  "MCP star_message": { need: [R, W], run: tool("star_message", { messageId: M, starred: true }) },
  "MCP set_thread_label": {
    need: [R, W],
    run: tool("set_thread_label", { threadId: T, labelName: "Work", attached: true }),
  },
  "MCP send_mail": { need: [W], run: tool("send_mail", { mailbox: "team@example.com", ...SEND }) },
  // Quoting the original (the default) reads it.
  "MCP reply_to_thread": {
    need: [R, W],
    run: tool("reply_to_thread", { threadId: T, text: "Thanks" }),
  },
};

describe.each(Object.entries(CASES))("%s", (_name, c) => {
  it.each(ROLES)("as $name", async (role) => {
    await seed(role);
    const before = await rows();
    const went = await c.run(role);
    const after = await rows();
    if (mayAct(role, c.need)) {
      expect(went).toBe(true);
      expect(after).not.toEqual(before);
    } else {
      expect(went).toBe(false);
      expect(after).toEqual(before);
    }
  });
});
