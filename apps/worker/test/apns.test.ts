import { mailboxNotify, pushDevice, systemConfig, user } from "@cfmail/db/schema";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pushRoutes } from "../src/api/push.ts";
import { threadsRoutes } from "../src/api/threads.ts";
import { APNS_CONFIG_KEY, setConfig } from "../src/config.ts";
import { broadcastToMailbox } from "../src/hub.ts";
import { APNS_TOKEN_KEY, sendApnsAlert, sendApnsRead } from "../src/mail/apns.ts";
import { type MailNotification, notifyMailbox } from "../src/mail/push.ts";
import { handleInbound } from "../src/mail/receive.ts";
import { updateThreads } from "../src/mail/thread-ops.ts";
import { b64urlToBytes } from "../src/mail/webpush.ts";
import { makeP8 } from "./support/apns.ts";
import { applyMigrationsOnce, db, e, mountApp, resetDb } from "./support/app.ts";
import { MAILBOX_ID, MEMBER_ID, OWNER_ID, owner, seedBase, seedThread } from "./support/seed.ts";

// Lets a test make spam evaluation fail, as a DNS or AI outage would.
const spamFails = vi.hoisted(() => ({ on: false }));
vi.mock("../src/mail/spam.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/mail/spam.ts")>();
  return {
    ...mod,
    evaluateSpam: (...args: Parameters<typeof mod.evaluateSpam>) =>
      spamFails.on ? Promise.reject(new Error("spam check down")) : mod.evaluateSpam(...args),
  };
});

const BUNDLE = "dev.newspicel.cfmail";
const KEY_ID = "ABC123DEFG";
const TEAM_ID = "TEAM123456";
const OWNER_TOKEN = "a".repeat(64);
const MEMBER_TOKEN = "b".repeat(64);
const OTHER_APP_TOKEN = "c".repeat(64);

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal: AbortSignal | null | undefined;
}

let key: { pem: string; pub: CryptoKey };
let sent: Sent[];
let respond: (url: string) => Response | Promise<Response>;

async function configure(pem = key.pem, keyId = KEY_ID): Promise<void> {
  await setConfig(
    db(),
    APNS_CONFIG_KEY,
    JSON.stringify({ keyP8: pem, keyId, teamId: TEAM_ID, bundleId: BUNDLE }),
  );
}

const devices = () => db().select().from(pushDevice);
const jwtOf = (s: Sent) => s.headers.authorization!.replace(/^bearer /, "");
const decode = (part: string) => JSON.parse(new TextDecoder().decode(b64urlToBytes(part)));

const alert = (over: Partial<MailNotification> = {}): MailNotification => ({
  mailboxId: MAILBOX_ID,
  mailboxAddress: "team@example.com",
  messageId: "msg-1",
  threadId: "thread-1",
  userIds: [OWNER_ID],
  title: "Secret Sender <s@x.test>",
  body: "Secret subject",
  url: "/app/m/x/t/y",
  priority: "normal",
  ...over,
});

beforeAll(async () => {
  await applyMigrationsOnce();
  key = await makeP8();
});

beforeEach(async () => {
  await resetDb();
  await seedBase(db());
  await configure();
  await db()
    .insert(pushDevice)
    .values([
      {
        id: "dev-owner",
        userId: OWNER_ID,
        token: OWNER_TOKEN,
        environment: "production",
        bundleId: BUNDLE,
      },
      {
        id: "dev-member",
        userId: MEMBER_ID,
        token: MEMBER_TOKEN,
        environment: "development",
        bundleId: BUNDLE,
      },
      {
        id: "dev-other",
        userId: OWNER_ID,
        token: OTHER_APP_TOKEN,
        environment: "production",
        bundleId: "com.other.app",
      },
    ]);
  sent = [];
  respond = () => new Response(null, { status: 200 });
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes(".push.apple.com/")) return new Response(null, { status: 404 });
    sent.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: JSON.parse(String(init?.body)),
      signal: init?.signal,
    });
    return respond(url);
  });
});

afterEach(async () => {
  spamFails.on = false;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await db()
    .delete(systemConfig)
    .where(inArray(systemConfig.key, [APNS_CONFIG_KEY, APNS_TOKEN_KEY]));
});

const send = () => sendApnsAlert(db(), new Map([[OWNER_ID, "normal"]]), alert());

describe("sendApnsAlert", () => {
  it("posts an ids-only alert to the device's APNs host with the alert headers", async () => {
    const before = Math.floor(Date.now() / 1000);
    await notifyMailbox(db(), alert());
    expect(sent).toHaveLength(1);
    const [s] = sent;
    expect(s!.url).toBe(`https://api.push.apple.com/3/device/${OWNER_TOKEN}`);
    expect(s!.headers).toEqual({
      authorization: expect.stringMatching(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/),
      "apns-topic": BUNDLE,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": expect.any(String),
      "apns-collapse-id": "thread-1",
      "content-type": "application/json",
    });
    expect(Number(s!.headers["apns-expiration"]) - before).toBeGreaterThanOrEqual(43200);
    expect(Number(s!.headers["apns-expiration"]) - before).toBeLessThan(43200 + 5);
    expect(s!.body).toEqual({
      aps: {
        alert: { title: "New mail", body: "team@example.com" },
        sound: "default",
        "mutable-content": 1,
        "thread-id": MAILBOX_ID,
        "interruption-level": "active",
      },
      kind: "mail",
      mailboxId: MAILBOX_ID,
      threadId: "thread-1",
      messageId: "msg-1",
    });
    expect(JSON.stringify(s!.body)).not.toMatch(/Secret/);
  });

  it("uses the sandbox host for a development device", async () => {
    await notifyMailbox(db(), alert({ userIds: [MEMBER_ID] }));
    expect(sent.map((s) => s.url)).toEqual([
      `https://api.sandbox.push.apple.com/3/device/${MEMBER_TOKEN}`,
    ]);
  });

  it("signs an ES256 provider token that verifies with the key's public half", async () => {
    await sendApnsAlert(db(), new Map([[OWNER_ID, "normal"]]), alert());
    const [h, c, sig] = jwtOf(sent[0]!).split(".") as [string, string, string];
    expect(decode(h)).toEqual({ alg: "ES256", kid: KEY_ID });
    const claims = decode(c);
    expect(claims).toEqual({ iss: TEAM_ID, iat: expect.any(Number) });
    expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(3600);
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key.pub,
      b64urlToBytes(sig),
      new TextEncoder().encode(`${h}.${c}`),
    );
    expect(ok).toBe(true);
  });

  it("reuses the provider token under 45 minutes and mints a new one after", async () => {
    await send();
    await send();
    expect(jwtOf(sent[1]!)).toBe(jwtOf(sent[0]!));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 46 * 60 * 1000);
    await send();
    expect(jwtOf(sent[2]!)).not.toBe(jwtOf(sent[0]!));
    expect(decode(jwtOf(sent[2]!).split(".")[1]!).iat).toBe(
      Math.floor((now + 46 * 60 * 1000) / 1000),
    );
  });

  it("mints a new token for a new key", async () => {
    await send();
    await configure((await makeP8()).pem, "NEWKEY1234");
    await send();
    expect(jwtOf(sent[1]!)).not.toBe(jwtOf(sent[0]!));
    expect(decode(jwtOf(sent[1]!).split(".")[0]!).kid).toBe("NEWKEY1234");
  });

  it("puts a timeout on every request to Apple", async () => {
    await send();
    expect(sent[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("mints once for concurrent callers on a cold isolate, and isolates share the token", async () => {
    vi.resetModules();
    const cold = await import("../src/mail/apns.ts");
    expect(cold.sendApnsAlert).not.toBe(sendApnsAlert);
    await Promise.all(
      [1, 2, 3].map(() => cold.sendApnsAlert(db(), new Map([[OWNER_ID, "normal"]]), alert())),
    );
    vi.resetModules();
    const other = await import("../src/mail/apns.ts");
    await other.sendApnsAlert(db(), new Map([[OWNER_ID, "normal"]]), alert());
    expect(new Set(sent.map(jwtOf)).size).toBe(1);
    expect(sent).toHaveLength(4);
  });

  it("settles racing cold isolates on whichever stored token won", async () => {
    vi.resetModules();
    const a = await import("../src/mail/apns.ts");
    vi.resetModules();
    const b = await import("../src/mail/apns.ts");
    await Promise.all(
      [a, b].map((m) => m.sendApnsAlert(db(), new Map([[OWNER_ID, "normal"]]), alert())),
    );
    expect(new Set(sent.map(jwtOf)).size).toBe(1);
  });

  it("replaces the token on 403 ExpiredProviderToken and keeps the device", async () => {
    respond = () => Response.json({ reason: "ExpiredProviderToken" }, { status: 403 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await send();
    respond = () => new Response(null, { status: 200 });
    await send();
    expect(jwtOf(sent[1]!)).not.toBe(jwtOf(sent[0]!));
    expect((await devices()).map((d) => d.id)).toContain("dev-owner");
  });

  it.each([
    ["403 InvalidProviderToken", 403, "InvalidProviderToken"],
    ["429 TooManyProviderTokenUpdates", 429, "TooManyProviderTokenUpdates"],
  ])("keeps the token on %s and logs it once", async (_, status, reason) => {
    await db()
      .insert(pushDevice)
      .values({
        id: "dev-owner-2",
        userId: OWNER_ID,
        token: "d".repeat(64),
        environment: "production",
        bundleId: BUNDLE,
      });
    respond = () => Response.json({ reason }, { status });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await send();
    expect(sent).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
    respond = () => new Response(null, { status: 200 });
    await send();
    expect(jwtOf(sent[2]!)).toBe(jwtOf(sent[0]!));
  });

  it("sends nothing to a banned user's devices, until the ban lapses", async () => {
    await db().update(user).set({ banned: true }).where(eq(user.id, OWNER_ID));
    await send();
    expect(sent).toEqual([]);
    await db()
      .update(user)
      .set({ banExpires: new Date(Date.now() - 1000) })
      .where(eq(user.id, OWNER_ID));
    await send();
    expect(sent).toHaveLength(1);
  });

  it.each([
    ["410 Unregistered", 410, "Unregistered"],
    ["400 BadDeviceToken", 400, "BadDeviceToken"],
    ["400 DeviceTokenNotForTopic", 400, "DeviceTokenNotForTopic"],
  ])("deletes the device on %s", async (_, status, reason) => {
    respond = () => Response.json({ reason }, { status });
    await sendApnsAlert(db(), new Map([[OWNER_ID, "normal"]]), alert());
    expect((await devices()).map((d) => d.id).toSorted()).toEqual(["dev-member", "dev-other"]);
  });

  it.each([
    ["400 BadTopic", () => Response.json({ reason: "BadTopic" }, { status: 400 })],
    ["429", () => Response.json({ reason: "TooManyRequests" }, { status: 429 })],
    ["503", () => new Response("down", { status: 503 })],
    [
      "a thrown fetch",
      () => {
        throw new Error("Network connection lost");
      },
    ],
  ])("keeps the device on %s and never throws", async (_, r) => {
    respond = r;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      sendApnsAlert(db(), new Map([[OWNER_ID, "normal"]]), alert()),
    ).resolves.toBeUndefined();
    expect(await devices()).toHaveLength(3);
  });

  it("sends nothing while APNs isn't configured", async () => {
    await db().delete(systemConfig).where(eq(systemConfig.key, APNS_CONFIG_KEY));
    await notifyMailbox(db(), alert({ priority: "high" }));
    expect(sent).toEqual([]);
  });
});

describe("handleInbound", () => {
  it("alerts with the mailbox address and the stored message id", async () => {
    const raw =
      "From: Secret Sender <s@elsewhere.test>\r\nTo: <team@example.com>\r\nSubject: Secret subject\r\n\r\nbody\r\n";
    const stream = new Response(raw).body!;
    await handleInbound(
      {
        from: "s@elsewhere.test",
        to: "team+tag@example.com",
        headers: new Headers(),
        raw: stream,
        rawSize: raw.length,
        setReject() {},
        async forward() {},
        async reply() {},
      } as unknown as ForwardableEmailMessage,
      e,
    );
    const stored = await db().query.message.findFirst({ columns: { id: true, threadId: true } });
    expect(sent.map((s) => s.body)).toEqual([
      expect.objectContaining({
        aps: expect.objectContaining({ alert: { title: "New mail", body: "team@example.com" } }),
        messageId: stored!.id,
        threadId: stored!.threadId,
      }),
    ]);
    expect(JSON.stringify(sent[0]!.body)).not.toMatch(/Secret/);
  });

  it("stores the header's auth results when spam evaluation fails, so the preview still warns", async () => {
    spamFails.on = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const raw =
      "Authentication-Results: mx.cloudflare.net; spf=none; dkim=none; dmarc=fail\r\nFrom: Bank <ceo@bank.test>\r\nTo: <team@example.com>\r\nSubject: Pay now\r\n\r\nbody\r\n";
    await handleInbound(
      {
        from: "ceo@bank.test",
        to: "team@example.com",
        headers: new Headers(),
        raw: new Response(raw).body!,
        rawSize: raw.length,
        setReject() {},
        async forward() {},
        async reply() {},
      } as unknown as ForwardableEmailMessage,
      e,
    );
    const stored = await db().query.message.findFirst({
      columns: { id: true, spamAuth: true, spamVerdict: true },
    });
    expect(stored).toMatchObject({ spamVerdict: null, spamAuth: { dmarc: "fail" } });
    const preview = await mountApp(pushRoutes, owner).request(`/preview/${stored!.id}`, {}, e);
    expect(((await preview.json()) as { title: string }).title).toMatch(/^⚠ Unverified sender: /);
  });
});

describe("notifyMailbox tiers for APNs", () => {
  it("uses the default tiers without a saved row: high is time-sensitive", async () => {
    await notifyMailbox(db(), alert({ priority: "high" }));
    expect(sent).toHaveLength(1);
    expect((sent[0]!.body.aps as Record<string, unknown>)["interruption-level"]).toBe(
      "time-sensitive",
    );
  });

  it("uses the default tiers without a saved row: low sends nothing", async () => {
    await notifyMailbox(db(), alert({ priority: "low" }));
    expect(sent).toEqual([]);
  });

  it("honours a saved row exactly", async () => {
    await db().insert(mailboxNotify).values({
      mailboxId: MAILBOX_ID,
      userId: OWNER_ID,
      high: "none",
      normal: "none",
      low: "important",
    });
    await notifyMailbox(db(), alert({ priority: "low" }));
    expect((sent[0]!.body.aps as Record<string, unknown>)["interruption-level"]).toBe(
      "time-sensitive",
    );
  });

  it("an all-none row silences every tier", async () => {
    await db().insert(mailboxNotify).values({
      mailboxId: MAILBOX_ID,
      userId: OWNER_ID,
      high: "none",
      normal: "none",
      low: "none",
    });
    for (const priority of ["high", "normal", "low"] as const) {
      // eslint-disable-next-line no-await-in-loop -- one tier at a time
      await notifyMailbox(db(), alert({ priority }));
    }
    expect(sent).toEqual([]);
  });
});

describe("background read push", () => {
  it("sends a content-available push with the threadIds when a thread is read", async () => {
    await broadcastToMailbox(e, db(), MAILBOX_ID, {
      type: "thread_read",
      mailboxId: MAILBOX_ID,
      threadId: "thread-9",
      read: true,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`https://api.push.apple.com/3/device/${OWNER_TOKEN}`);
    expect(sent[0]!.headers).toEqual({
      authorization: expect.stringMatching(/^bearer /),
      "apns-topic": BUNDLE,
      "apns-push-type": "background",
      "apns-priority": "5",
      "apns-expiration": expect.any(String),
      "content-type": "application/json",
    });
    expect(sent[0]!.body).toEqual({
      aps: { "content-available": 1 },
      kind: "read",
      mailboxId: MAILBOX_ID,
      threadIds: ["thread-9"],
    });
  });

  it("sends one push per device for many threads read at once, past the hub's collapse", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      // eslint-disable-next-line no-await-in-loop -- seq ids must be assigned in order
      ids.push((await seedThread(db(), MAILBOX_ID, { unreadCount: 1 })).threadId);
    }
    await updateThreads(
      { env: e, db: db() },
      { userId: OWNER_ID, mailboxId: MAILBOX_ID, perms: 7 },
      ids,
      { read: true },
    );
    expect(sent).toHaveLength(1);
    expect((sent[0]!.body.threadIds as string[]).toSorted()).toEqual(ids.toSorted());
  });

  it("splits the thread ids so every payload stays within 4 KB", async () => {
    const ids = Array.from({ length: 300 }, () => crypto.randomUUID());
    await sendApnsRead(db(), [OWNER_ID], { mailboxId: MAILBOX_ID, threadIds: ids });
    expect(sent.length).toBeGreaterThan(1);
    for (const s of sent) {
      expect(new TextEncoder().encode(JSON.stringify(s.body)).length).toBeLessThanOrEqual(4096);
    }
    expect(sent.flatMap((s) => s.body.threadIds as string[])).toEqual(ids);
  });

  it("hands the push to waitUntil instead of holding up the caller", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    respond = async () => {
      await held;
      return new Response(null, { status: 200 });
    };
    const deferred: Promise<unknown>[] = [];
    await broadcastToMailbox(
      e,
      db(),
      MAILBOX_ID,
      { type: "thread_read", mailboxId: MAILBOX_ID, threadId: "thread-9", read: true },
      (work) => deferred.push(work),
    );
    expect(deferred).toHaveLength(1);
    release();
    await Promise.all(deferred);
    expect(sent).toHaveLength(1);
  });

  it("answers a PATCH that marks a thread read without waiting for Apple", async () => {
    const { threadId } = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    respond = async () => {
      await held;
      return new Response(null, { status: 200 });
    };
    const deferred: Promise<unknown>[] = [];
    const exec = {
      waitUntil: (p: Promise<unknown>) => deferred.push(p),
      passThroughOnException: () => {},
      props: {},
    };
    const res = await mountApp(threadsRoutes, owner).request(
      `/${threadId}`,
      {
        method: "PATCH",
        body: JSON.stringify({ read: true }),
        headers: { "content-type": "application/json" },
      },
      e,
      exec,
    );
    expect(res.status).toBe(200);
    expect(deferred).toHaveLength(1);
    release();
    await Promise.all(deferred);
    expect(sent.map((s) => s.body.threadIds)).toEqual([[threadId]]);
  });

  it("leaves threadId out for a mailbox-wide read", async () => {
    await broadcastToMailbox(e, db(), MAILBOX_ID, { type: "mailbox_read", mailboxId: MAILBOX_ID });
    expect(sent.map((s) => s.body)).toEqual([
      { aps: { "content-available": 1 }, kind: "read", mailboxId: MAILBOX_ID },
    ]);
  });

  it("sends nothing for a thread marked unread or other events", async () => {
    await broadcastToMailbox(e, db(), MAILBOX_ID, [
      { type: "thread_read", mailboxId: MAILBOX_ID, threadId: "thread-9", read: false },
      { type: "mailbox_changed", mailboxId: MAILBOX_ID },
    ]);
    expect(sent).toEqual([]);
  });

  it("reaches each audience member's devices", async () => {
    await sendApnsRead(db(), [OWNER_ID, MEMBER_ID], { mailboxId: MAILBOX_ID });
    expect(sent.map((s) => s.url).toSorted()).toEqual([
      `https://api.push.apple.com/3/device/${OWNER_TOKEN}`,
      `https://api.sandbox.push.apple.com/3/device/${MEMBER_TOKEN}`,
    ]);
  });
});
