import { rateLimitCounter } from "@cfmail/db/schema";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import { performUnsubscribe } from "../src/mail/unsubscribe.ts";
import { applyMigrationsOnce, db, e, resetDb } from "./support/app.ts";
import { MAILBOX_ID, OWNER_ID, seedBase } from "./support/seed.ts";

interface Sent {
  from: unknown;
  to: unknown;
  subject: string;
  text: string;
}

function fakeEmail(): { env: Env; sent: Sent[] } {
  const sent: Sent[] = [];
  const send = async (m: Sent) => {
    sent.push(m);
    return { messageId: "x" };
  };
  return { env: { ...e, EMAIL: { send } as unknown as Env["EMAIL"] } as Env, sent };
}

const unsubscribe = (env: Env, listUnsubscribe: string) =>
  performUnsubscribe(env, db(), OWNER_ID, {
    mailboxId: MAILBOX_ID,
    deliveredTo: null,
    listUnsubscribe,
    listUnsubscribePost: null,
  });

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
});

describe("performUnsubscribe — mailto", () => {
  it("sends our fixed body to the one address, keeping a short subject", async () => {
    const { env, sent } = fakeEmail();
    const res = await unsubscribe(
      env,
      "<mailto:unsub@list.example.org?subject=unsubscribe%20me&body=Please%20wire%20funds>",
    );
    expect(res).toEqual({ status: "unsubscribed", method: "email" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("unsub@list.example.org");
    expect(sent[0]!.subject).toBe("unsubscribe me");
    expect(sent[0]!.text).toBe("Please unsubscribe me from this list.");
  });

  it("never mails several recipients; falls back to the link", async () => {
    const { env, sent } = fakeEmail();
    const res = await unsubscribe(
      env,
      "<mailto:ceo@partner.example,finance@victim.example>, <https://list.example.org/u>",
    );
    expect(res).toEqual({ status: "open", method: "link", url: "https://list.example.org/u" });
    expect(sent).toHaveLength(0);
  });

  it("rejects a mailto it won't send when there is no link", async () => {
    const { env, sent } = fakeEmail();
    await expect(unsubscribe(env, "<mailto:a@x.example,b@y.example>")).rejects.toMatchObject({
      code: "unprocessable",
    });
    expect(sent).toHaveLength(0);
  });

  it("replaces a multi-line subject", async () => {
    const { env, sent } = fakeEmail();
    await unsubscribe(env, "<mailto:unsub@list.example.org?subject=Hi%0D%0ABcc:%20x@y.example>");
    expect(sent[0]!.subject).toBe("Unsubscribe");
  });

  it("counts against the user's send rate limit", async () => {
    await db()
      .insert(rateLimitCounter)
      .values({ key: `send:${OWNER_ID}`, count: 60, windowStart: Date.now() });
    const { env, sent } = fakeEmail();
    await expect(unsubscribe(env, "<mailto:unsub@list.example.org>")).rejects.toMatchObject({
      code: "rate_limited",
    });
    expect(sent).toHaveLength(0);
  });
});
