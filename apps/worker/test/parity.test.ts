// The same action through HTTP, MCP and IMAP. Every transport ends in
// thread-ops, so each must leave the same rows behind and tell every member of
// the mailbox the same thing.
/* eslint-disable no-await-in-loop -- transports run one after another against one database */
import { folder, label, message, messageLabel, thread, threadFolder } from "@cfmail/db/schema";
import type { HubEvent } from "@cfmail/shared/events";
import { Flag } from "@cfmail/shared/flags";
import { Perm } from "@cfmail/shared/permissions";
import { asc } from "drizzle-orm";
import type { Hono } from "hono";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { foldersRoutes } from "../src/api/folders.ts";
import { labelsRoutes } from "../src/api/labels.ts";
import { messagesRoutes } from "../src/api/messages.ts";
import { threadsRoutes } from "../src/api/threads.ts";
import type { AppBindings } from "../src/env.ts";
import { applyMigrationsOnce, db, mountApp, request, resetDb } from "./support/app.ts";
import { captureHub } from "./support/hub.ts";
import { ImapClient, issueAppPassword } from "./support/imap.ts";
import { callTool, grantMcpConsent, mintMcpToken, seedMcpClient } from "./support/mcp.ts";
import { grantMember, MAILBOX_ID, MEMBER_ID, OWNER_ID, owner, seedBase } from "./support/seed.ts";

const THREAD = "thread-p";
const MSG = "msg-p";
const LABEL = "label-work";
const FOLDER = "folder-keep";

beforeAll(applyMigrationsOnce);

let imap: ImapClient | null = null;
afterEach(async () => {
  await imap?.close();
  imap = null;
});

async function seed(trashed: boolean, flags: number): Promise<void> {
  await resetDb();
  const d = db();
  await seedBase(d);
  await grantMember(d, Perm.READ, MAILBOX_ID, MEMBER_ID);
  await seedMcpClient();
  await grantMcpConsent(OWNER_ID);
  await issueAppPassword(OWNER_ID);
  const at = new Date("2025-05-01T09:00:00Z");
  await d.insert(thread).values({
    id: THREAD,
    mailboxId: MAILBOX_ID,
    subject: "Parity",
    subjectNorm: "parity",
    msgCount: 1,
    unreadCount: trashed ? 0 : 1,
    lastMsgAt: at,
    trashed,
    trashedAt: trashed ? at : null,
  });
  await d.insert(message).values({
    id: MSG,
    mailboxId: MAILBOX_ID,
    threadId: THREAD,
    direction: "in",
    fromAddr: "sender@elsewhere.test",
    subject: "Parity",
    receivedAt: at,
    flags,
  });
  await d.insert(label).values({ id: LABEL, mailboxId: MAILBOX_ID, name: "Work" });
  await d.insert(folder).values({ id: FOLDER, userId: OWNER_ID, name: "Keep" });
}

// What an action leaves behind; when trashedAt was stamped is not compared, only whether.
async function rows() {
  const d = db();
  const [threads, messages, labels, filed] = await Promise.all([
    d.select().from(thread).orderBy(asc(thread.id)),
    d.select().from(message).orderBy(asc(message.id)),
    d.select().from(messageLabel),
    d.select().from(threadFolder),
  ]);
  return {
    threads: threads.map((t) => ({
      id: t.id,
      trashed: t.trashed,
      trashedAt: t.trashedAt !== null,
      spam: t.spam,
      unreadCount: t.unreadCount,
      msgCount: t.msgCount,
    })),
    messages: messages.map((m) => ({ id: m.id, flags: m.flags, trashedAt: m.trashedAt !== null })),
    labels: labels.map((l) => [l.messageId, l.labelId]),
    filed: filed.map((f) => [f.threadId, f.folderId, f.userId]),
  };
}

async function http(
  routes: () => Hono<AppBindings>,
  method: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const res = await request(mountApp(routes, owner), method, path, body);
  expect(res.status, await res.clone().text()).toBeLessThan(300);
}

async function mcp(name: string, args: Record<string, unknown>): Promise<void> {
  const reply = await callTool(await mintMcpToken(OWNER_ID), name, args);
  expect(reply.status).toBe(200);
  expect(reply.result?.isError, reply.result?.content[0]?.text).toBeFalsy();
}

async function overImap(folderName: string, commands: string[]): Promise<void> {
  imap = new ImapClient();
  await imap.login();
  await imap.ok(`SELECT ${folderName}`);
  for (const cmd of commands) await imap.ok(cmd);
}

type Run = () => Promise<void>;
interface Action {
  trashed?: boolean;
  flags?: number;
  http: Run;
  mcp?: Run;
  imap?: Run;
}

const ACTIONS: Record<string, Action> = {
  "mark read": {
    http: () => http(threadsRoutes, "PATCH", `/${THREAD}`, { read: true }),
    mcp: () => mcp("update_thread", { threadId: THREAD, read: true }),
    imap: () => overImap("INBOX", ["STORE 1 +FLAGS (\\Seen)"]),
  },
  star: {
    http: () => http(messagesRoutes, "PATCH", `/${MSG}`, { starred: true }),
    mcp: () => mcp("star_message", { messageId: MSG, starred: true }),
    imap: () => overImap("INBOX", ["STORE 1 +FLAGS (\\Flagged)"]),
  },
  trash: {
    http: () => http(threadsRoutes, "PATCH", `/${THREAD}`, { trashed: true }),
    mcp: () => mcp("update_thread", { threadId: THREAD, trashed: true }),
    imap: () => overImap("INBOX", ["MOVE 1 Trash"]),
  },
  restore: {
    trashed: true,
    http: () => http(threadsRoutes, "PATCH", `/${THREAD}`, { trashed: false }),
    mcp: () => mcp("update_thread", { threadId: THREAD, trashed: false }),
    imap: () => overImap("Trash", ["MOVE 1 INBOX"]),
  },
  spam: {
    http: () => http(threadsRoutes, "PATCH", `/${THREAD}`, { spam: true }),
    mcp: () => mcp("update_thread", { threadId: THREAD, spam: true }),
    imap: () => overImap("INBOX", ["MOVE 1 Spam"]),
  },
  label: {
    http: () => http(labelsRoutes, "PUT", `/${LABEL}/threads/${THREAD}`),
    mcp: () => mcp("set_thread_label", { threadId: THREAD, labelName: "Work", attached: true }),
  },
  "move to folder": {
    http: () => http(foldersRoutes, "POST", `/${FOLDER}/threads`, { threadIds: [THREAD] }),
    imap: () => overImap("INBOX", ["MOVE 1 Keep"]),
  },
  // Marked \Deleted up front: on IMAP that is a STORE of its own, before the EXPUNGE.
  delete: {
    trashed: true,
    flags: Flag.DELETED,
    http: () => http(threadsRoutes, "DELETE", `/${THREAD}`),
    imap: () => overImap("Trash", ["EXPUNGE"]),
  },
};

describe.each(Object.entries(ACTIONS))("%s", (_name, action) => {
  it("leaves the same rows and the same hub events on every transport", async () => {
    const outcomes: Record<string, { rows: unknown; events: Record<string, HubEvent[]> }> = {};
    for (const transport of ["http", "mcp", "imap"] as const) {
      const run = action[transport];
      if (!run) continue;
      await seed(action.trashed ?? false, action.flags ?? 0);
      const before = await rows();
      const events = await captureHub([OWNER_ID, MEMBER_ID], run);
      const after = await rows();
      expect(after, `${transport} changed nothing`).not.toEqual(before);
      outcomes[transport] = { rows: after, events };
    }
    const [first, ...rest] = Object.entries(outcomes);
    for (const [transport, outcome] of rest) {
      expect(outcome, `${transport} differs from ${first![0]}`).toEqual(first![1]);
    }
  });
});
