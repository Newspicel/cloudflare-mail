import { message } from "@cfmail/db/schema";
import { Perm } from "@cfmail/shared/permissions";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { labelsRoutes } from "../../src/api/labels.ts";
import { applyMigrationsOnce, db, mountApp, request, resetDb } from "../support/app.ts";
import {
  grantMember,
  MAILBOX_ID,
  member,
  OTHER_MAILBOX_ID,
  outsider,
  owner,
  seedBase,
  seedThread,
} from "../support/seed.ts";

const asOwner = () => mountApp(labelsRoutes, owner);
const asMember = () => mountApp(labelsRoutes, member);
const asOutsider = () => mountApp(labelsRoutes, outsider);

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
});

describe("labels", () => {
  it("rejects anonymous callers with 401", async () => {
    const res = await request(mountApp(labelsRoutes, null), "GET", `/?mailboxId=${MAILBOX_ID}`);
    expect(res.status).toBe(401);
  });

  it("requires mailboxId on list", async () => {
    const res = await request(asOwner(), "GET", "/");
    expect(res.status).toBe(400);
  });

  it("creates, lists, and orders labels by name", async () => {
    const app = asOwner();
    const a = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Zeta" });
    const b = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Alpha" });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    const res = await request(app, "GET", `/?mailboxId=${MAILBOX_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { labels: { name: string; color: string }[] };
    expect(body.labels.map((l) => l.name)).toEqual(["Alpha", "Zeta"]);
    expect(body.labels[0]?.color).toBe("#64748b");
  });

  it("rejects a duplicate name with 409", async () => {
    const app = asOwner();
    await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Dup" });
    const res = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Dup" });
    expect(res.status).toBe(409);
  });

  it("rejects invalid bodies via the validator", async () => {
    const res = await request(asOwner(), "POST", "/", { mailboxId: MAILBOX_ID });
    expect(res.status).toBe(400);
  });

  it("forbids a member without WRITE from creating", async () => {
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "POST", "/", { mailboxId: MAILBOX_ID, name: "x" });
    expect(res.status).toBe(403);
  });

  it("lets a member with WRITE create", async () => {
    await grantMember(db(), Perm.READ | Perm.WRITE);
    const res = await request(asMember(), "POST", "/", { mailboxId: MAILBOX_ID, name: "ok" });
    expect(res.status).toBe(201);
  });

  it("hides labels from an outsider on list (403)", async () => {
    const res = await request(asOutsider(), "GET", `/?mailboxId=${MAILBOX_ID}`);
    expect(res.status).toBe(403);
  });

  it("patches a label name and color", async () => {
    const app = asOwner();
    const created = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Old" });
    const { id } = (await created.json()) as { id: string };
    const res = await request(app, "PATCH", `/${id}`, { name: " New ", color: "#ff0000" });
    expect(res.status).toBe(200);

    const list = await request(app, "GET", `/?mailboxId=${MAILBOX_ID}`);
    const body = (await list.json()) as { labels: { name: string; color: string }[] };
    expect(body.labels[0]).toMatchObject({ name: "New", color: "#ff0000" });
  });

  it("409s renaming a label onto an existing name", async () => {
    const app = asOwner();
    await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Clients" });
    const created = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Work" });
    const { id } = (await created.json()) as { id: string };
    const res = await request(app, "PATCH", `/${id}`, { name: "Clients" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "conflict" });
  });

  it("404s patching a missing label", async () => {
    const res = await request(asOwner(), "PATCH", "/nope", { name: "x" });
    expect(res.status).toBe(404);
  });

  it("deletes a label", async () => {
    const app = asOwner();
    const created = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Bye" });
    const { id } = (await created.json()) as { id: string };
    const res = await request(app, "DELETE", `/${id}`);
    expect(res.status).toBe(204);

    const list = await request(app, "GET", `/?mailboxId=${MAILBOX_ID}`);
    const body = (await list.json()) as { labels: unknown[] };
    expect(body.labels).toHaveLength(0);
  });

  it("applies and removes a label on a message", async () => {
    const app = asOwner();
    const { messageId } = await seedThread(db());
    const created = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Tag" });
    const { id } = (await created.json()) as { id: string };

    const put = await request(app, "PUT", `/${id}/messages/${messageId}`);
    expect(put.status).toBe(200);

    const byMsg = await request(app, "GET", `/by-messages?id=${messageId}`);
    const body = (await byMsg.json()) as { labels: Record<string, { id: string }[]> };
    expect(body.labels[messageId]?.[0]?.id).toBe(id);

    const del = await request(app, "DELETE", `/${id}/messages/${messageId}`);
    expect(del.status).toBe(204);
    const after = await request(app, "GET", `/by-messages?id=${messageId}`);
    const afterBody = (await after.json()) as { labels: Record<string, unknown> };
    expect(afterBody.labels[messageId]).toBeUndefined();
  });

  it("400s applying a label whose mailbox differs from the message", async () => {
    const app = asOwner();
    const { messageId } = await seedThread(db(), OTHER_MAILBOX_ID);
    const created = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "X" });
    const { id } = (await created.json()) as { id: string };
    const res = await request(app, "PUT", `/${id}/messages/${messageId}`);
    expect(res.status).toBe(400);
  });

  it("by-messages filters out mailboxes the caller can't read", async () => {
    const app = asMember();
    await grantMember(db(), Perm.READ);
    const { messageId, threadId } = await seedThread(db());
    // Label + assignment created by owner so it exists in DB.
    const ownerApp = asOwner();
    const created = await request(ownerApp, "POST", "/", { mailboxId: MAILBOX_ID, name: "Seen" });
    const { id } = (await created.json()) as { id: string };
    await request(ownerApp, "PUT", `/${id}/threads/${threadId}`);

    // Member with READ sees it.
    const ok = await request(app, "GET", `/by-messages?id=${messageId}`);
    const okBody = (await ok.json()) as { labels: Record<string, unknown[]> };
    expect(okBody.labels[messageId]).toHaveLength(1);

    // Outsider gets an empty map (access filtered, not 403 — it's a bulk lookup).
    const blocked = await request(asOutsider(), "GET", `/by-messages?id=${messageId}`);
    const blockedBody = (await blocked.json()) as { labels: Record<string, unknown> };
    expect(blockedBody.labels[messageId]).toBeUndefined();
  });

  it("by-threads dedupes a label riding multiple messages", async () => {
    const app = asOwner();
    const { threadId } = await seedThread(db());
    const created = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Multi" });
    const { id } = (await created.json()) as { id: string };
    await request(app, "PUT", `/${id}/threads/${threadId}`);

    const res = await request(app, "GET", `/by-threads?id=${threadId}`);
    const body = (await res.json()) as { labels: Record<string, unknown[]> };
    expect(body.labels[threadId]).toHaveLength(1);
  });

  it("returns empty maps for the bulk endpoints with no ids", async () => {
    const app = asOwner();
    const m = await request(app, "GET", "/by-messages");
    const t = await request(app, "GET", "/by-threads");
    expect(await m.json()).toEqual({ labels: {} });
    expect(await t.json()).toEqual({ labels: {} });
  });

  it("labels a thread past D1's bind limit and reads it back in bulk", async () => {
    const app = asOwner();
    const { threadId } = await seedThread(db());
    // One row per statement: a multi-row seed would itself pass D1's bind cap.
    for (let i = 0; i < 59; i++) {
      // eslint-disable-next-line no-await-in-loop -- see above
      await db()
        .insert(message)
        .values({
          id: `bulk-${i}`,
          mailboxId: MAILBOX_ID,
          threadId,
          direction: "in",
          fromAddr: "a@b.test",
        });
    }
    const created = await request(app, "POST", "/", { mailboxId: MAILBOX_ID, name: "Big" });
    const { id } = (await created.json()) as { id: string };
    expect((await request(app, "PUT", `/${id}/threads/${threadId}`)).status).toBe(200);

    const ids = Array.from({ length: 59 }, (_, i) => `id=bulk-${i}`).join("&");
    const fake = Array.from({ length: 120 }, (_, i) => `id=none-${i}`).join("&");
    const byMsg = await request(app, "GET", `/by-messages?${ids}&${fake}`);
    const body = (await byMsg.json()) as { labels: Record<string, unknown[]> };
    expect(Object.keys(body.labels)).toHaveLength(59);

    const byThread = await request(app, "GET", `/by-threads?id=${threadId}&${fake}`);
    const tBody = (await byThread.json()) as { labels: Record<string, unknown[]> };
    expect(tBody.labels[threadId]).toHaveLength(1);

    expect((await request(app, "DELETE", `/${id}/threads/${threadId}`)).status).toBe(204);
    const after = await request(app, "GET", `/by-messages?${ids}`);
    expect(await after.json()).toEqual({ labels: {} });
  });
});
