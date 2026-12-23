import type { DB } from "@cfmail/db";
import { folder, label, type RuleAction, rule } from "@cfmail/db/schema";
import { CHANGE_STATE, Perm } from "@cfmail/shared/permissions";
import type {
  RuleCloneResultDto,
  RuleDto,
  RuleListDto,
  RuleRunDto,
} from "@cfmail/shared/responses";
import { cloneRule, createRule, runRule, updateRule } from "@cfmail/shared/schemas";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { wrapUnique } from "../errors.ts";
import { runRuleBatch } from "../mail/rule-run.ts";
import { requireUser } from "../middleware.ts";
import { requireEntity, requireEntityAccess, requirePerm } from "../permissions.ts";
import { decodeCursor } from "./pagination.ts";
import { buildPatch, opsCtx, validate } from "./util.ts";

function serializeRule(r: typeof rule.$inferSelect): RuleDto {
  return { ...r, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() };
}

// Next free priority for a mailbox (max + 1), so a created/cloned rule sorts last.
async function nextPriority(db: DB, mailboxId: string): Promise<number> {
  const top = await db
    .select({ priority: rule.priority })
    .from(rule)
    .where(eq(rule.mailboxId, mailboxId))
    .orderBy(desc(rule.priority))
    .limit(1);
  return (top[0]?.priority ?? -1) + 1;
}

export function rulesRoutes() {
  const r = new Hono<AppBindings>()
    .use("*", requireUser)

    // List a mailbox's rules in evaluation order.
    .get("/", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const mailboxId = c.req.query("mailboxId");
      if (!mailboxId) throw new HTTPException(400, { message: "Choose a mailbox." });
      await requirePerm(db, user.id, mailboxId, Perm.READ);
      const rows = await db
        .select()
        .from(rule)
        .where(eq(rule.mailboxId, mailboxId))
        .orderBy(asc(rule.priority), asc(rule.createdAt));
      return c.json({ rules: rows.map(serializeRule) } satisfies RuleListDto);
    })

    .post("/", validate("json", createRule), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const body = c.req.valid("json");
      await requirePerm(db, user.id, body.mailboxId, Perm.MANAGE);
      await assertTargets(db, user.id, body.mailboxId, {
        folderIds: folderTargets(body.actions),
        labelIds: labelTargets(body.actions),
      });
      const id = crypto.randomUUID();
      const priority = body.priority ?? (await nextPriority(db, body.mailboxId));
      await wrapUnique(
        () =>
          db.insert(rule).values({
            id,
            mailboxId: body.mailboxId,
            createdBy: user.id,
            name: body.name.trim(),
            conditions: body.conditions,
            conditionMode: body.conditionMode,
            actions: body.actions,
            priority,
            enabled: body.enabled ?? undefined,
          }),
        "A rule with that name already exists.",
      );
      return c.json({ id }, 201);
    })

    .patch("/:id", validate("json", updateRule), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      const cur = await requireEntityAccess(db, user.id, rule, id, Perm.MANAGE);
      const patch = buildPatch<typeof rule.$inferInsert>(body, {
        name: (v: string) => v.trim(),
        conditions: true,
        conditionMode: true,
        actions: true,
        priority: true,
        enabled: true,
      });
      if (body.actions) {
        // Ingest files into the creator's folders, so a newly picked folder has to
        // be the editor's own and makes them the creator; an untouched target
        // keeps filing for whoever set it.
        const oldFolders = new Set(folderTargets(cur.actions));
        const oldLabels = new Set(labelTargets(cur.actions));
        const folderIds = folderTargets(body.actions);
        const folderChanged = folderIds.some((f) => !oldFolders.has(f));
        await assertTargets(db, user.id, cur.mailboxId, {
          folderIds: folderChanged ? folderIds : [],
          labelIds: labelTargets(body.actions).filter((l) => !oldLabels.has(l)),
        });
        if (folderChanged) patch.createdBy = user.id;
      }
      if (Object.keys(patch).length === 0) return c.json({ ok: true });
      await wrapUnique(
        () => db.update(rule).set(patch).where(eq(rule.id, id)),
        "A rule with that name already exists.",
      );
      return c.json({ ok: true });
    })

    .delete("/:id", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      await requireEntityAccess(db, user.id, rule, id, Perm.MANAGE);
      await db.delete(rule).where(eq(rule.id, id));
      return c.body(null, 204);
    })

    // Run a rule over mail that already arrived, one batch per call: the client
    // follows `cursor` until it is null. It counts what it reads and changes shared
    // state, so MANAGE alone (enough to edit the rule) isn't enough here.
    .post("/:id/run", validate("json", runRule), async (c) => {
      const { dryRun, cursor: raw } = c.req.valid("json");
      const cursor = decodeCursor(raw);
      if (raw && !cursor) throw new HTTPException(400, { message: "That cursor isn't valid." });
      const { row, access } = await requireEntity(
        dbFromCtx(c),
        c.get("user")!.id,
        rule,
        c.req.param("id"),
        CHANGE_STATE | Perm.MANAGE,
      );
      return c.json(
        (await runRuleBatch(opsCtx(c), access, row, { dryRun, cursor })) satisfies RuleRunDto,
      );
    })

    // Copy a rule, optionally into another mailbox. Labels are per-mailbox, so on a
    // cross-mailbox clone each applyLabel target is remapped by name into the
    // destination — dropped (and reported) when there's no match. createdBy becomes
    // the cloner, so a moveFolder into someone else's folder is dropped (reported
    // as strippedFolder): ingest only files into the creator's folders.
    .post("/:id/clone", validate("json", cloneRule), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      const src = await requireEntityAccess(db, user.id, rule, id, Perm.READ);
      const targetMailbox = body.mailboxId ?? src.mailboxId;
      await requirePerm(db, user.id, targetMailbox, Perm.MANAGE);

      let actions = src.actions ?? [];
      const strippedLabels: string[] = [];
      if (targetMailbox !== src.mailboxId) {
        const remap = await remapLabels(db, src.mailboxId, targetMailbox, actions);
        actions = remap.actions;
        strippedLabels.push(...remap.stripped);
      }
      const mine = await ownFolders(db, user.id, folderTargets(actions));
      const strippedFolder = folderTargets(actions).some((f) => !mine.has(f));
      if (strippedFolder) {
        actions = actions.filter((a) => a.type !== "moveFolder" || mine.has(a.folderId));
      }

      const newId = crypto.randomUUID();
      const name = (body.name ?? `${src.name} (copy)`).trim();
      const priority = await nextPriority(db, targetMailbox);
      await wrapUnique(
        () =>
          db.insert(rule).values({
            id: newId,
            mailboxId: targetMailbox,
            createdBy: user.id,
            name,
            conditions: src.conditions,
            conditionMode: src.conditionMode,
            actions,
            priority,
            enabled: src.enabled,
          }),
        "A rule with that name already exists.",
      );
      return c.json(
        { id: newId, strippedLabels, strippedFolder } satisfies RuleCloneResultDto,
        201,
      );
    });

  return r;
}

const folderTargets = (actions: RuleAction[]): string[] => [
  ...new Set(actions.flatMap((a) => (a.type === "moveFolder" ? [a.folderId] : []))),
];
const labelTargets = (actions: RuleAction[]): string[] => [
  ...new Set(actions.flatMap((a) => (a.type === "applyLabel" ? [a.labelId] : []))),
];

async function ownFolders(db: DB, userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: folder.id })
    .from(folder)
    .where(and(eq(folder.userId, userId), inArray(folder.id, ids)));
  return new Set(rows.map((r) => r.id));
}

// A rule may only point at the acting user's folders and its own mailbox's labels.
async function assertTargets(
  db: DB,
  userId: string,
  mailboxId: string,
  t: { folderIds: string[]; labelIds: string[] },
): Promise<void> {
  const mine = await ownFolders(db, userId, t.folderIds);
  if (t.folderIds.some((f) => !mine.has(f))) {
    throw new HTTPException(400, { message: "Choose one of your own folders to move mail into." });
  }
  if (t.labelIds.length === 0) return;
  const found = await db
    .select({ id: label.id })
    .from(label)
    .where(and(eq(label.mailboxId, mailboxId), inArray(label.id, t.labelIds)));
  if (found.length !== t.labelIds.length) {
    throw new HTTPException(400, { message: "Choose a label of this mailbox to apply." });
  }
}

// Translate applyLabel actions from a source mailbox to a destination by label
// name; actions whose label has no destination match are removed and their names
// returned for the UI to surface.
async function remapLabels(
  db: DB,
  fromMailbox: string,
  toMailbox: string,
  actions: RuleAction[],
): Promise<{ actions: RuleAction[]; stripped: string[] }> {
  const labelIds = actions.flatMap((a) => (a.type === "applyLabel" ? [a.labelId] : []));
  if (labelIds.length === 0) return { actions, stripped: [] };

  const srcLabels = await db
    .select({ id: label.id, name: label.name })
    .from(label)
    .where(and(eq(label.mailboxId, fromMailbox), inArray(label.id, labelIds)));
  const srcNameById = new Map(srcLabels.map((l) => [l.id, l.name]));

  const names = [...new Set(srcLabels.map((l) => l.name))];
  const dstLabels = names.length
    ? await db
        .select({ id: label.id, name: label.name })
        .from(label)
        .where(and(eq(label.mailboxId, toMailbox), inArray(label.name, names)))
    : [];
  const dstIdByName = new Map(dstLabels.map((l) => [l.name, l.id]));

  const stripped: string[] = [];
  const out = actions.flatMap((a): RuleAction[] => {
    if (a.type !== "applyLabel") return [a];
    const name = srcNameById.get(a.labelId);
    const dstId = name ? dstIdByName.get(name) : undefined;
    if (dstId) return [{ type: "applyLabel", labelId: dstId }];
    if (name) stripped.push(name);
    return [];
  });
  return { actions: out, stripped };
}
