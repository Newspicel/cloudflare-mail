import { applyD1Migrations, env } from "cloudflare:test";
import { makeDB } from "@cfmail/db";
import {
  domain,
  folder,
  label,
  mailbox,
  message,
  messageLabel,
  type RuleAction,
  type RuleCondition,
  reminder,
  rule,
  thread,
  threadFolder,
  user,
} from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import { handleInbound } from "../src/mail/receive.ts";
import { globMatch } from "../src/mail/rules.ts";
import { captureHub } from "./support/hub.ts";

const e = env as unknown as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };

let db: ReturnType<typeof makeDB>;

const OWNER_ID = "user-owner";
const DOMAIN_ID = "domain-1";
const MAILBOX_ID = "mailbox-1";
const ADDRESS = "me@example.com";
const LABEL_ID = "label-1";
const FOLDER_ID = "folder-1";
const SENDER = "stranger@elsewhere.com";

async function reset(): Promise<void> {
  await e.DB.batch([
    e.DB.prepare("DELETE FROM reminder"),
    e.DB.prepare("DELETE FROM rule_send_log"),
    e.DB.prepare("DELETE FROM thread_folder"),
    e.DB.prepare("DELETE FROM message_label"),
    e.DB.prepare("DELETE FROM message"),
    e.DB.prepare("DELETE FROM thread"),
    e.DB.prepare("DELETE FROM rule"),
    e.DB.prepare("DELETE FROM label"),
    e.DB.prepare("DELETE FROM folder"),
    e.DB.prepare("DELETE FROM mailbox"),
    e.DB.prepare("DELETE FROM domain"),
    e.DB.prepare("DELETE FROM user"),
  ]);
}

async function seed(): Promise<void> {
  await db.insert(user).values({ id: OWNER_ID, name: "Owner", email: "owner@example.com" });
  await db.insert(domain).values({ id: DOMAIN_ID, name: "example.com" });
  await db.insert(mailbox).values({
    id: MAILBOX_ID,
    domainId: DOMAIN_ID,
    localPart: "me",
    type: "personal",
    ownerUserId: OWNER_ID,
    // Isolate rule behaviour from the spam filter.
    spamFilter: "off",
  });
  await db.insert(label).values({ id: LABEL_ID, mailboxId: MAILBOX_ID, name: "Newsletters" });
  await db.insert(folder).values({ id: FOLDER_ID, userId: OWNER_ID, name: "Archive" });
}

async function addRule(opts: {
  name: string;
  conditions: RuleCondition[];
  actions: RuleAction[];
  conditionMode?: "all" | "any";
  priority?: number;
}): Promise<void> {
  await db.insert(rule).values({
    id: `rule-${opts.name}`,
    mailboxId: MAILBOX_ID,
    createdBy: OWNER_ID,
    name: opts.name,
    conditions: opts.conditions,
    conditionMode: opts.conditionMode ?? "all",
    actions: opts.actions,
    priority: opts.priority ?? 0,
  });
}

interface StubMessage extends ForwardableEmailMessage {
  rejected?: string;
}

function stubInbound(opts: {
  from: string;
  to: string;
  raw?: string;
  subject?: string;
}): StubMessage {
  const raw =
    opts.raw ??
    [
      `From: Stranger <${opts.from}>`,
      `To: Me <${opts.to}>`,
      `Subject: ${opts.subject ?? "Hello"}`,
      ``,
      `body`,
      ``,
    ].join("\r\n");
  const stream = new Response(raw).body;
  if (!stream) throw new Error("no stream");
  const stub = {
    from: opts.from,
    to: opts.to,
    headers: new Headers(),
    raw: stream,
    rawSize: raw.length,
    rejected: undefined as string | undefined,
    setReject(reason: string) {
      this.rejected = reason;
    },
    async forward() {},
    async reply() {},
  };
  return stub as unknown as StubMessage;
}

async function onlyMessage() {
  const rows = await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) });
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

beforeAll(async () => {
  await applyD1Migrations(e.DB, e.TEST_MIGRATIONS);
  db = makeDB(e.DB);
});

beforeEach(async () => {
  await reset();
  await seed();
});

describe("handleInbound — rules engine", () => {
  it("applies a label when a from-condition matches", async () => {
    await addRule({
      name: "label-news",
      conditions: [{ field: "from", op: "contains", value: "stranger@" }],
      actions: [{ type: "applyLabel", labelId: LABEL_ID }],
    });

    const msg = stubInbound({ from: SENDER, to: ADDRESS });
    await handleInbound(msg, e);
    expect(msg.rejected).toBeUndefined();

    const row = await onlyMessage();
    const links = await db.query.messageLabel.findMany({
      where: eq(messageLabel.messageId, row.id),
    });
    expect(links.map((l) => l.labelId)).toEqual([LABEL_ID]);
  });

  it("labels a redelivered alias copy by its own envelope recipient", async () => {
    await addRule({
      name: "label-alias",
      conditions: [{ field: "deliveredTo", op: "equals", value: "me+sales@example.com" }],
      actions: [{ type: "applyLabel", labelId: LABEL_ID }],
    });
    const raw = [
      `From: Stranger <${SENDER}>`,
      `To: Me <${ADDRESS}>`,
      "Subject: Twice",
      "Message-ID: <alias-1@elsewhere.com>",
      "",
      "body",
      "",
    ].join("\r\n");
    await handleInbound(stubInbound({ from: SENDER, to: ADDRESS, raw }), e);
    await handleInbound(stubInbound({ from: SENDER, to: "me+sales@example.com", raw }), e);

    const row = await onlyMessage();
    const links = await db.query.messageLabel.findMany({
      where: eq(messageLabel.messageId, row.id),
    });
    expect(links.map((l) => l.labelId)).toEqual([LABEL_ID]);
  });

  it("files the thread into the creator's folder on moveFolder", async () => {
    await addRule({
      name: "file-archive",
      conditions: [{ field: "subject", op: "contains", value: "hello" }],
      actions: [{ type: "moveFolder", folderId: FOLDER_ID }],
    });

    const msg = stubInbound({ from: SENDER, to: ADDRESS });
    await handleInbound(msg, e);

    const row = await onlyMessage();
    const filed = await db.query.threadFolder.findMany({
      where: eq(threadFolder.threadId, row.threadId),
    });
    expect(filed).toHaveLength(1);
    expect(filed[0]!.userId).toBe(OWNER_ID);
    expect(filed[0]!.folderId).toBe(FOLDER_ID);
  });

  it("marks the message read and keeps the thread unread count at zero", async () => {
    await addRule({
      name: "auto-read",
      conditions: [{ field: "from", op: "endsWith", value: "@elsewhere.com" }],
      actions: [{ type: "markRead" }],
    });

    const msg = stubInbound({ from: SENDER, to: ADDRESS });
    await handleInbound(msg, e);

    const row = await onlyMessage();
    expect(row.flags & Flag.SEEN).toBe(Flag.SEEN);
    const th = (await db.query.thread.findMany({ where: eq(thread.id, row.threadId) }))[0]!;
    expect(th.unreadCount).toBe(0);
  });

  it("announces rule-auto-read mail quietly, other mail with notify", async () => {
    await addRule({
      name: "auto-read",
      conditions: [{ field: "subject", op: "contains", value: "quiet" }],
      actions: [{ type: "markRead" }],
    });
    const got = await captureHub([OWNER_ID], async () => {
      await handleInbound(stubInbound({ from: SENDER, to: ADDRESS, subject: "quiet one" }), e);
      await handleInbound(stubInbound({ from: SENDER, to: ADDRESS, subject: "loud one" }), e);
    });
    const announced = got[OWNER_ID]!.flatMap((evt) =>
      evt.type === "new_message" ? [evt.notify] : [],
    );
    expect(announced).toEqual([false, true]);
  });

  it("files to spam on markSpam even for an authenticated new thread", async () => {
    await addRule({
      name: "spam-it",
      conditions: [{ field: "subject", op: "equals", value: "hello" }],
      actions: [{ type: "markSpam" }],
    });

    const msg = stubInbound({ from: SENDER, to: ADDRESS });
    await handleInbound(msg, e);

    const row = await onlyMessage();
    const th = (await db.query.thread.findMany({ where: eq(thread.id, row.threadId) }))[0]!;
    expect(th.spam).toBe(true);
  });

  it("hard-blocks (SMTP reject) and stores nothing", async () => {
    await addRule({
      name: "block",
      conditions: [{ field: "from", op: "contains", value: "stranger" }],
      actions: [{ type: "hardBlock" }],
    });

    const msg = stubInbound({ from: SENDER, to: ADDRESS });
    await handleInbound(msg, e);
    expect(msg.rejected).toBe("Address not found");

    const rows = await db.query.message.findMany({ where: eq(message.mailboxId, MAILBOX_ID) });
    expect(rows).toHaveLength(0);
  });

  it("does not act when conditions don't match", async () => {
    await addRule({
      name: "no-match",
      conditions: [{ field: "from", op: "contains", value: "nope@nowhere" }],
      actions: [{ type: "applyLabel", labelId: LABEL_ID }],
    });

    const msg = stubInbound({ from: SENDER, to: ADDRESS });
    await handleInbound(msg, e);

    const row = await onlyMessage();
    const links = await db.query.messageLabel.findMany({
      where: eq(messageLabel.messageId, row.id),
    });
    expect(links).toHaveLength(0);
  });

  it("requires all conditions in 'all' mode", async () => {
    await addRule({
      name: "all-mode",
      conditionMode: "all",
      conditions: [
        { field: "from", op: "contains", value: "stranger" },
        { field: "subject", op: "contains", value: "invoice" },
      ],
      actions: [{ type: "applyLabel", labelId: LABEL_ID }],
    });

    const msg = stubInbound({ from: SENDER, to: ADDRESS }); // subject "Hello", no "invoice"
    await handleInbound(msg, e);

    const row = await onlyMessage();
    const links = await db.query.messageLabel.findMany({
      where: eq(messageLabel.messageId, row.id),
    });
    expect(links).toHaveLength(0);
  });

  it("stops at a stopProcessing rule before lower-priority rules run", async () => {
    await addRule({
      name: "first-stop",
      priority: 0,
      conditions: [{ field: "from", op: "contains", value: "stranger" }],
      actions: [{ type: "markRead" }, { type: "stopProcessing" }],
    });
    await addRule({
      name: "second-label",
      priority: 1,
      conditions: [{ field: "from", op: "contains", value: "stranger" }],
      actions: [{ type: "applyLabel", labelId: LABEL_ID }],
    });

    const msg = stubInbound({ from: SENDER, to: ADDRESS });
    await handleInbound(msg, e);

    const row = await onlyMessage();
    expect(row.flags & Flag.SEEN).toBe(Flag.SEEN);
    const links = await db.query.messageLabel.findMany({
      where: eq(messageLabel.messageId, row.id),
    });
    expect(links).toHaveLength(0);
  });
});

describe("globMatch", () => {
  it.each([
    ["line one\nline two\nclick to unsubscribe here", "*unsubscribe*", true],
    ["invoice paid", "invoice*paid", true],
    ["invoice paid", "invoice?paid", true],
    ["invoice  paid", "invoice?paid", false],
    ["abc", "a*b*c", true],
    ["abc", "ab*bc", false],
    ["abc", "abc", true],
    ["abcd", "abc", false],
    ["", "*", true],
    ["axbxc", "*x?x*", true],
  ])("%j ~ %j is %s", (text, glob, want) => {
    expect(globMatch(text, glob)).toBe(want);
  });

  it("stays fast on a sender-controlled body with many partial matches", () => {
    const body = "invoice paid ".repeat(1300);
    const started = Date.now();
    expect(globMatch(body, "*invoice*paid*due*")).toBe(false);
    expect(Date.now() - started).toBeLessThan(100);
  });
});

function withEmail(): { mailEnv: Env; sent: string[] } {
  const sent: string[] = [];
  const send = async (m: { to: string }) => {
    sent.push(m.to);
  };
  return { mailEnv: { ...e, EMAIL: { send } as unknown as Env["EMAIL"] } as Env, sent };
}

describe("handleInbound — rule wildcards, sends and follow-ups", () => {
  const sends: RuleAction[] = [
    { type: "forward", to: "me@personal.example" },
    { type: "autoReply", body: "Away" },
  ];

  it("matches a body wildcard across lines", async () => {
    await addRule({
      name: "news",
      conditions: [{ field: "body", op: "wildcard", value: "*unsubscribe*" }],
      actions: [{ type: "applyLabel", labelId: LABEL_ID }],
    });
    const raw = [
      `From: ${SENDER}`,
      `To: ${ADDRESS}`,
      "Subject: Weekly",
      "",
      "Line one",
      "Line two",
      "Click to unsubscribe.",
      "",
    ].join("\r\n");
    await handleInbound(stubInbound({ from: SENDER, to: ADDRESS, raw }), e);
    const row = await onlyMessage();
    const links = await db.query.messageLabel.findMany({
      where: eq(messageLabel.messageId, row.id),
    });
    expect(links.map((l) => l.labelId)).toEqual([LABEL_ID]);
  });

  it("forwards and auto-replies to ordinary mail", async () => {
    await addRule({
      name: "away",
      conditions: [{ field: "from", op: "contains", value: "@" }],
      actions: sends,
    });
    const { mailEnv, sent } = withEmail();
    await handleInbound(stubInbound({ from: SENDER, to: ADDRESS }), mailEnv);
    expect(sent.toSorted()).toEqual(["me@personal.example", SENDER]);
  });

  it("neither forwards nor answers mail a rule files as spam", async () => {
    await addRule({
      name: "away",
      conditions: [{ field: "from", op: "contains", value: "@" }],
      actions: [{ type: "markSpam" }, ...sends],
    });
    const { mailEnv, sent } = withEmail();
    await handleInbound(stubInbound({ from: SENDER, to: ADDRESS }), mailEnv);
    expect(sent).toEqual([]);
  });

  it("does not auto-reply to a From that failed DMARC", async () => {
    await addRule({
      name: "away",
      conditions: [{ field: "from", op: "contains", value: "@" }],
      actions: sends,
    });
    const raw = [
      "Authentication-Results: mx.example.com; dmarc=fail header.from=elsewhere.com",
      `From: ${SENDER}`,
      `To: ${ADDRESS}`,
      "Subject: Hello",
      "",
      "body",
      "",
    ].join("\r\n");
    const { mailEnv, sent } = withEmail();
    await handleInbound(stubInbound({ from: SENDER, to: ADDRESS, raw }), mailEnv);
    expect(sent).toEqual(["me@personal.example"]);
  });

  it("an out-of-office reply leaves a follow-up pending; a real reply cancels it", async () => {
    const threadId = crypto.randomUUID();
    await db.insert(thread).values({
      id: threadId,
      mailboxId: MAILBOX_ID,
      subject: "Proposal",
      subjectNorm: "proposal",
      lastMsgAt: new Date(),
      msgCount: 1,
      participants: [{ address: ADDRESS }, { address: SENDER }],
    });
    await db.insert(message).values({
      id: crypto.randomUUID(),
      mailboxId: MAILBOX_ID,
      threadId,
      direction: "out",
      messageIdHdr: "<sent-1@example.com>",
      fromAddr: ADDRESS,
      subject: "Proposal",
    });
    await db.insert(reminder).values({
      id: "rem-1",
      userId: OWNER_ID,
      mailboxId: MAILBOX_ID,
      threadId,
      kind: "follow_up",
      remindAt: new Date(Date.now() + 86_400_000),
    });
    const reply = (subject: string, extra: string[]) =>
      [
        `From: ${SENDER}`,
        `To: ${ADDRESS}`,
        `Subject: ${subject}`,
        "In-Reply-To: <sent-1@example.com>",
        ...extra,
        "",
        "body",
        "",
      ].join("\r\n");
    const status = async () =>
      (await db.query.reminder.findFirst({ where: eq(reminder.id, "rem-1") }))?.status;

    await handleInbound(
      stubInbound({
        from: SENDER,
        to: ADDRESS,
        raw: reply("Automatic reply: Proposal", ["Auto-Submitted: auto-replied"]),
      }),
      e,
    );
    expect(await status()).toBe("pending");

    await handleInbound(
      stubInbound({ from: SENDER, to: ADDRESS, raw: reply("Re: Proposal", []) }),
      e,
    );
    expect(await status()).toBe("cancelled");
    const rows = await db.query.message.findMany({ where: eq(message.threadId, threadId) });
    expect(rows).toHaveLength(3);
  });
});
