import {
  folder,
  label,
  message,
  messageLabel,
  rule,
  ruleSendLog,
  thread,
  threadFolder,
} from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { Perm } from "@cfmail/shared/permissions";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rulesRoutes } from "../../src/api/rules.ts";
import { applyMigrationsOnce, db, mountApp, request, resetDb } from "../support/app.ts";
import {
  grantMember,
  MAILBOX_ID,
  MEMBER_ID,
  member,
  OTHER_MAILBOX_ID,
  OWNER_ID,
  outsider,
  owner,
  seedBase,
  seedThread,
} from "../support/seed.ts";

const asOwner = () => mountApp(rulesRoutes, owner);
const asMember = () => mountApp(rulesRoutes, member);
const asOutsider = () => mountApp(rulesRoutes, outsider);

// A minimal-but-valid createRule body. Override fields per test.
function ruleBody(over: Record<string, unknown> = {}) {
  return {
    mailboxId: MAILBOX_ID,
    name: "Rule",
    conditions: [{ field: "from", op: "contains", value: "spam@evil.test" }],
    conditionMode: "all",
    actions: [{ type: "markSpam" }],
    ...over,
  };
}

async function makeRule(over: Record<string, unknown> = {}): Promise<string> {
  const res = await request(asOwner(), "POST", "/", ruleBody(over));
  const { id } = (await res.json()) as { id: string };
  return id;
}

// Insert a label directly so clone's cross-mailbox remap has something to map.
async function makeLabel(mailboxId: string, name: string): Promise<string> {
  const id = `label-${name}-${mailboxId}`;
  await db().insert(label).values({ id, mailboxId, name });
  return id;
}

async function makeFolder(userId: string, name: string): Promise<string> {
  const id = `folder-${name}-${userId}`;
  await db().insert(folder).values({ id, userId, name });
  return id;
}

const flagsOf = async (id: string) =>
  (await db().query.message.findFirst({ where: eq(message.id, id) }))!.flags;

async function expectGone(ruleId: string): Promise<void> {
  const res = await request(asOwner(), "POST", `/${ruleId}/run`, { dryRun: false });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toMatch(/no longer exists/);
}

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
});

describe("rules", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(mountApp(rulesRoutes, null), "GET", `/?mailboxId=${MAILBOX_ID}`);
    expect(res.status).toBe(401);
  });

  // ── list ──────────────────────────────────────────────────────────────────
  it("requires mailboxId on list (400)", async () => {
    const res = await request(asOwner(), "GET", "/");
    expect(res.status).toBe(400);
  });

  it("403s an outsider listing a mailbox they can't read", async () => {
    const res = await request(asOutsider(), "GET", `/?mailboxId=${MAILBOX_ID}`);
    expect(res.status).toBe(403);
  });

  it("creates rules and lists them in priority then createdAt order", async () => {
    await makeRule({ name: "B", priority: 5 });
    await makeRule({ name: "A", priority: 1 });
    const res = await request(asOwner(), "GET", `/?mailboxId=${MAILBOX_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rules: { name: string; priority: number }[] };
    expect(body.rules.map((r) => r.name)).toEqual(["A", "B"]);
    expect(body.rules.map((r) => r.priority)).toEqual([1, 5]);
  });

  // ── create ────────────────────────────────────────────────────────────────
  it("creates a rule (201) and auto-assigns the next priority", async () => {
    const first = await request(asOwner(), "POST", "/", ruleBody({ name: "One" }));
    expect(first.status).toBe(201);
    await request(asOwner(), "POST", "/", ruleBody({ name: "Two" }));
    const list = await request(asOwner(), "GET", `/?mailboxId=${MAILBOX_ID}`);
    const body = (await list.json()) as { rules: { name: string; priority: number }[] };
    // First gets priority 0, second priority 1 (max + 1).
    expect(body.rules.find((r) => r.name === "One")?.priority).toBe(0);
    expect(body.rules.find((r) => r.name === "Two")?.priority).toBe(1);
  });

  it("400s an invalid create body (empty actions)", async () => {
    const res = await request(asOwner(), "POST", "/", ruleBody({ actions: [] }));
    expect(res.status).toBe(400);
  });

  it("400s an invalid create body (bad condition op)", async () => {
    const res = await request(asOwner(), "POST", "/", {
      ...ruleBody(),
      conditions: [{ field: "from", op: "bogus", value: "x" }],
    });
    expect(res.status).toBe(400);
  });

  it("409s a duplicate rule name within a mailbox", async () => {
    await makeRule({ name: "Dup" });
    const res = await request(asOwner(), "POST", "/", ruleBody({ name: "Dup" }));
    expect(res.status).toBe(409);
  });

  it("forbids a member without MANAGE from creating (403)", async () => {
    await grantMember(db(), Perm.READ | Perm.WRITE);
    const res = await request(asMember(), "POST", "/", ruleBody());
    expect(res.status).toBe(403);
  });

  it("lets a member with MANAGE create (201)", async () => {
    await grantMember(db(), Perm.READ | Perm.MANAGE);
    const res = await request(asMember(), "POST", "/", ruleBody({ name: "Member rule" }));
    expect(res.status).toBe(201);
  });

  // ── patch ─────────────────────────────────────────────────────────────────
  it("patches a rule's fields (200)", async () => {
    const id = await makeRule({ name: "Old" });
    const res = await request(asOwner(), "PATCH", `/${id}`, { name: " New ", enabled: false });
    expect(res.status).toBe(200);
    const list = await request(asOwner(), "GET", `/?mailboxId=${MAILBOX_ID}`);
    const body = (await list.json()) as { rules: { name: string; enabled: boolean }[] };
    expect(body.rules[0]).toMatchObject({ name: "New", enabled: false });
  });

  it("treats an empty patch as a no-op (200)", async () => {
    const id = await makeRule();
    const res = await request(asOwner(), "PATCH", `/${id}`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("400s an invalid patch body (empty name)", async () => {
    const id = await makeRule();
    const res = await request(asOwner(), "PATCH", `/${id}`, { name: "" });
    expect(res.status).toBe(400);
  });

  it("404s patching a missing rule", async () => {
    const res = await request(asOwner(), "PATCH", "/nope", { name: "x" });
    expect(res.status).toBe(404);
  });

  it("409s a patch that collides with another rule's name", async () => {
    await makeRule({ name: "Taken" });
    const id = await makeRule({ name: "Free" });
    const res = await request(asOwner(), "PATCH", `/${id}`, { name: "Taken" });
    expect(res.status).toBe(409);
  });

  it("forbids a member without MANAGE from patching (403)", async () => {
    const id = await makeRule();
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "PATCH", `/${id}`, { name: "x" });
    expect(res.status).toBe(403);
  });

  // ── delete ────────────────────────────────────────────────────────────────
  it("deletes a rule (204)", async () => {
    const id = await makeRule();
    const res = await request(asOwner(), "DELETE", `/${id}`);
    expect(res.status).toBe(204);
    const list = await request(asOwner(), "GET", `/?mailboxId=${MAILBOX_ID}`);
    expect(((await list.json()) as { rules: unknown[] }).rules).toHaveLength(0);
  });

  it("404s deleting a missing rule", async () => {
    const res = await request(asOwner(), "DELETE", "/nope");
    expect(res.status).toBe(404);
  });

  it("forbids a member without MANAGE from deleting (403)", async () => {
    const id = await makeRule();
    await grantMember(db(), Perm.READ);
    const res = await request(asMember(), "DELETE", `/${id}`);
    expect(res.status).toBe(403);
  });

  // ── clone ─────────────────────────────────────────────────────────────────
  it("clones a rule within the same mailbox (201, default name + new priority)", async () => {
    const id = await makeRule({ name: "Source", priority: 3 });
    const res = await request(asOwner(), "POST", `/${id}/clone`, {});
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; strippedLabels: string[] };
    expect(body.strippedLabels).toEqual([]);

    const list = await request(asOwner(), "GET", `/?mailboxId=${MAILBOX_ID}`);
    const rules = ((await list.json()) as { rules: { name: string; priority: number }[] }).rules;
    const copy = rules.find((r) => r.name === "Source (copy)");
    expect(copy).toBeDefined();
    // nextPriority = max(existing) + 1 = 4.
    expect(copy?.priority).toBe(4);
  });

  it("clones cross-mailbox, remapping labels by name and reporting strays", async () => {
    const srcLabel = await makeLabel(MAILBOX_ID, "Important");
    const stray = await makeLabel(MAILBOX_ID, "Orphan");
    // Destination has a matching "Important" label but no "Orphan".
    const dstLabel = await makeLabel(OTHER_MAILBOX_ID, "Important");
    const id = await makeRule({
      name: "Tagger",
      actions: [
        { type: "applyLabel", labelId: srcLabel },
        { type: "applyLabel", labelId: stray },
      ],
    });

    const res = await request(asOwner(), "POST", `/${id}/clone`, { mailboxId: OTHER_MAILBOX_ID });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; strippedLabels: string[] };
    expect(body.strippedLabels).toEqual(["Orphan"]);

    const cloned = await db().select().from(rule).where(eq(rule.id, body.id));
    const actions = cloned[0]?.actions ?? [];
    expect(actions).toEqual([{ type: "applyLabel", labelId: dstLabel }]);
  });

  it("404s cloning a missing rule", async () => {
    const res = await request(asOwner(), "POST", "/nope/clone", {});
    expect(res.status).toBe(404);
  });

  it("400s an invalid clone body (name too long)", async () => {
    const id = await makeRule();
    const res = await request(asOwner(), "POST", `/${id}/clone`, { name: "x".repeat(101) });
    expect(res.status).toBe(400);
  });

  it("403s cloning into a mailbox where the caller lacks MANAGE", async () => {
    // Member can READ the source mailbox but holds nothing on the target.
    await grantMember(db(), Perm.READ | Perm.MANAGE, MAILBOX_ID);
    const ownerRule = await makeRule({ name: "X" });
    const res = await request(asMember(), "POST", `/${ownerRule}/clone`, {
      mailboxId: OTHER_MAILBOX_ID,
    });
    expect(res.status).toBe(403);
  });

  // ── action targets ────────────────────────────────────────────────────────
  it("400s a moveFolder into someone else's folder or a label of another mailbox", async () => {
    const theirs = await makeFolder(MEMBER_ID, "Theirs");
    const folderRes = await request(
      asOwner(),
      "POST",
      "/",
      ruleBody({ actions: [{ type: "moveFolder", folderId: theirs }] }),
    );
    expect(folderRes.status).toBe(400);

    const foreign = await makeLabel(OTHER_MAILBOX_ID, "Elsewhere");
    const labelRes = await request(
      asOwner(),
      "POST",
      "/",
      ruleBody({ actions: [{ type: "applyLabel", labelId: foreign }] }),
    );
    expect(labelRes.status).toBe(400);
  });

  it("keeps the creator on an edit that leaves the folder, hands it over on a new one", async () => {
    await grantMember(db(), Perm.READ | Perm.MANAGE);
    const ownerFolder = await makeFolder(OWNER_ID, "Owner's");
    const memberFolder = await makeFolder(MEMBER_ID, "Member's");
    const id = await makeRule({ actions: [{ type: "moveFolder", folderId: ownerFolder }] });
    const creator = async () =>
      (await db().query.rule.findFirst({ where: eq(rule.id, id) }))?.createdBy;

    const rename = await request(asMember(), "PATCH", `/${id}`, {
      name: "Renamed",
      actions: [{ type: "moveFolder", folderId: ownerFolder }, { type: "markRead" }],
    });
    expect(rename.status).toBe(200);
    expect(await creator()).toBe(OWNER_ID);

    const foreign = await request(asOwner(), "PATCH", `/${id}`, {
      actions: [{ type: "moveFolder", folderId: memberFolder }],
    });
    expect(foreign.status).toBe(400);

    const mine = await request(asMember(), "PATCH", `/${id}`, {
      actions: [{ type: "moveFolder", folderId: memberFolder }],
    });
    expect(mine.status).toBe(200);
    expect(await creator()).toBe(MEMBER_ID);
  });

  it("drops a moveFolder the cloner doesn't own and reports it", async () => {
    await grantMember(db(), Perm.READ | Perm.MANAGE);
    const ownerFolder = await makeFolder(OWNER_ID, "Owner's");
    const id = await makeRule({
      actions: [{ type: "moveFolder", folderId: ownerFolder }, { type: "markRead" }],
    });
    const res = await request(asMember(), "POST", `/${id}/clone`, {});
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; strippedFolder?: boolean };
    expect(body.strippedFolder).toBe(true);
    const cloned = await db().query.rule.findFirst({ where: eq(rule.id, body.id) });
    expect(cloned?.actions).toEqual([{ type: "markRead" }]);
  });

  // ── run on existing mail ──────────────────────────────────────────────────
  type Run = { scanned: number; matched: number; cursor: string | null };
  const FROM_SENDER = [{ field: "from", op: "contains", value: "sender@elsewhere.test" }];

  async function run(id: string, body: Record<string, unknown> = { dryRun: false }): Promise<Run> {
    const res = await request(asOwner(), "POST", `/${id}/run`, body);
    expect(res.status).toBe(200);
    return (await res.json()) as Run;
  }

  it("labels, files and marks read mail that already arrived", async () => {
    const { threadId, messageId } = await seedThread(db(), MAILBOX_ID, { unreadCount: 1 });
    const labelId = await makeLabel(MAILBOX_ID, "Work");
    const folderId = await makeFolder(OWNER_ID, "Clients");
    const id = await makeRule({
      conditions: FROM_SENDER,
      actions: [
        { type: "applyLabel", labelId },
        { type: "moveFolder", folderId },
        { type: "markRead" },
      ],
    });
    expect(await run(id)).toEqual({ scanned: 1, matched: 1, cursor: null });
    expect(await db().select().from(messageLabel)).toEqual([
      expect.objectContaining({ messageId, labelId }),
    ]);
    expect(await db().select().from(threadFolder)).toEqual([
      expect.objectContaining({ threadId, folderId, userId: OWNER_ID }),
    ]);
    expect((await flagsOf(messageId)) & Flag.SEEN).toBe(Flag.SEEN);
    const th = await db().query.thread.findFirst({ where: eq(thread.id, threadId) });
    expect(th?.unreadCount).toBe(0);
    // Again: same matches, nothing doubled.
    expect((await run(id)).matched).toBe(1);
    expect(await db().select().from(messageLabel)).toHaveLength(1);
  });

  it("only counts on a dry run", async () => {
    const { messageId } = await seedThread(db());
    const id = await makeRule({ conditions: FROM_SENDER, actions: [{ type: "markRead" }] });
    expect((await run(id, { dryRun: true })).matched).toBe(1);
    expect(await flagsOf(messageId)).toBe(0);
  });

  it("runs a switched-off rule and leaves mail that doesn't match alone", async () => {
    const { messageId } = await seedThread(db());
    const off = await makeRule({ name: "Off", enabled: false, conditions: FROM_SENDER });
    const miss = await makeRule({ name: "Miss", actions: [{ type: "markRead" }] });
    expect(await run(miss)).toMatchObject({ scanned: 1, matched: 0 });
    expect(await flagsOf(messageId)).toBe(0);
    expect((await run(off)).matched).toBe(1);
    expect((await db().query.thread.findFirst())?.spam).toBe(true);
  });

  it("matches on the stored body", async () => {
    const { messageId } = await seedThread(db());
    await db().update(message).set({ bodyText: "Your invoice" }).where(eq(message.id, messageId));
    const id = await makeRule({
      conditions: [{ field: "body", op: "contains", value: "INVOICE" }],
    });
    expect((await run(id, { dryRun: true })).matched).toBe(1);
  });

  it("skips sent mail, Spam, Trash and other mailboxes", async () => {
    await seedThread(db(), MAILBOX_ID, { spam: true });
    await seedThread(db(), MAILBOX_ID, { trashed: true });
    await seedThread(db(), OTHER_MAILBOX_ID);
    const sent = await seedThread(db());
    await db().update(message).set({ direction: "out" }).where(eq(message.id, sent.messageId));
    const binned = await seedThread(db());
    await db().update(message).set({ flags: Flag.TRASH }).where(eq(message.id, binned.messageId));
    const id = await makeRule({ conditions: FROM_SENDER });
    expect(await run(id)).toEqual({ scanned: 0, matched: 0, cursor: null });
  });

  it("never forwards, replies or rejects, and refuses a rule that only does that", async () => {
    await seedThread(db());
    const sends = [
      { type: "forward", to: "x@elsewhere.test" },
      { type: "autoReply", body: "Away" },
      { type: "hardBlock" },
    ];
    const mixed = await makeRule({
      name: "Mixed",
      conditions: FROM_SENDER,
      actions: [...sends, { type: "markRead" }],
    });
    expect((await run(mixed)).matched).toBe(1);
    expect(await db().select().from(ruleSendLog)).toHaveLength(0);
    expect(await db().select().from(message)).toHaveLength(1);
    const only = await makeRule({ name: "Only", conditions: FROM_SENDER, actions: sends });
    const res = await request(asOwner(), "POST", `/${only}/run`, { dryRun: true });
    expect(res.status).toBe(400);
  });

  it("pages through a mailbox by cursor, every message once, ties included", async () => {
    const { threadId } = await seedThread(db());
    const createdAt = new Date(1_700_000_000_000);
    const rows = Array.from({ length: 250 }, (_, i) => ({
      id: `bulk-${i}`,
      mailboxId: MAILBOX_ID,
      threadId,
      direction: "in" as const,
      fromAddr: "sender@elsewhere.test",
      createdAt,
    }));
    // Five rows per statement stay under D1's bound-parameter cap.
    const inserts = Array.from({ length: rows.length / 5 }, (_, i) =>
      db()
        .insert(message)
        .values(rows.slice(i * 5, i * 5 + 5)),
    );
    await Promise.all(inserts);
    const id = await makeRule({ conditions: FROM_SENDER, actions: [{ type: "markRead" }] });
    const first = await run(id);
    expect(first).toMatchObject({ scanned: 200, matched: 200 });
    const second = await run(id, { dryRun: false, cursor: first.cursor });
    expect(second).toEqual({ scanned: 51, matched: 51, cursor: null });
    const all = await db().select({ flags: message.flags }).from(message);
    expect(all.every((m) => m.flags & Flag.SEEN)).toBe(true);
  });

  it("400s a cursor it didn't hand out", async () => {
    const id = await makeRule();
    const res = await request(asOwner(), "POST", `/${id}/run`, { dryRun: true, cursor: "junk" });
    expect(res.status).toBe(400);
  });

  it("says so when the folder or label is gone, before changing anything", async () => {
    const { messageId } = await seedThread(db());
    const folderId = await makeFolder(OWNER_ID, "Gone");
    const labelId = await makeLabel(MAILBOX_ID, "Gone");
    const files = await makeRule({
      name: "Files",
      conditions: FROM_SENDER,
      actions: [{ type: "markRead" }, { type: "moveFolder", folderId }],
    });
    const labels = await makeRule({
      name: "Labels",
      conditions: FROM_SENDER,
      actions: [{ type: "markRead" }, { type: "applyLabel", labelId }],
    });
    await db().delete(folder);
    await db().delete(label);
    await expectGone(files);
    await expectGone(labels);
    expect(await flagsOf(messageId)).toBe(0);
  });

  it("files into the creator's folder when another manager runs it", async () => {
    const { threadId } = await seedThread(db());
    await grantMember(db(), Perm.READ | Perm.WRITE | Perm.MANAGE);
    const folderId = await makeFolder(OWNER_ID, "Clients");
    const id = await makeRule({
      conditions: FROM_SENDER,
      actions: [{ type: "moveFolder", folderId }],
    });
    const res = await request(asMember(), "POST", `/${id}/run`, { dryRun: false });
    expect(res.status).toBe(200);
    expect(await db().select().from(threadFolder)).toEqual([
      expect.objectContaining({ threadId, folderId, userId: OWNER_ID }),
    ]);
  });
});
