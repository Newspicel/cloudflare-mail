import { label, message, messageLabel } from "@cfmail/db/schema";
import { CHANGE_STATE, Perm } from "@cfmail/shared/permissions";
import type { LabelListDto, MessageLabelsDto, ThreadLabelsDto } from "@cfmail/shared/responses";
import { createLabel, updateLabel } from "@cfmail/shared/schemas";
import { asc, eq, inArray } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { wrapUnique } from "../errors.ts";
import { chunk, type LabelTarget, setLabel } from "../mail/thread-ops.ts";
import { requireUser } from "../middleware.ts";
import { requireEntity, requireEntityAccess, requirePerm } from "../permissions.ts";
import { buildPatch, opsCtx, validate } from "./util.ts";

export function labelsRoutes() {
  const r = new Hono<AppBindings>()
    .use("*", requireUser)

    .get("/", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const mailboxId = c.req.query("mailboxId");
      if (!mailboxId) throw new HTTPException(400, { message: "Choose a mailbox." });
      await requirePerm(db, user.id, mailboxId, Perm.READ);
      const rows = await db
        .select()
        .from(label)
        .where(eq(label.mailboxId, mailboxId))
        .orderBy(asc(label.name));
      return c.json({ labels: rows } satisfies LabelListDto);
    })

    .post("/", validate("json", createLabel), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const body = c.req.valid("json");
      await requirePerm(db, user.id, body.mailboxId, Perm.WRITE);
      const id = crypto.randomUUID();
      await wrapUnique(
        () =>
          db.insert(label).values({
            id,
            mailboxId: body.mailboxId,
            name: body.name.trim(),
            color: body.color ?? "#64748b",
          }),
        "A label with that name already exists.",
      );
      return c.json({ id }, 201);
    })

    .patch("/:id", validate("json", updateLabel), async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      const body = c.req.valid("json");
      await requireEntityAccess(db, user.id, label, id, Perm.WRITE);
      const patch = buildPatch<typeof label.$inferInsert>(body, {
        name: (v: string) => v.trim(),
        color: true,
      });
      if (Object.keys(patch).length === 0) return c.json({ ok: true });
      await wrapUnique(
        () => db.update(label).set(patch).where(eq(label.id, id)),
        "A label with that name already exists.",
      );
      return c.json({ ok: true });
    })

    .delete("/:id", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");
      await requireEntityAccess(db, user.id, label, id, Perm.WRITE);
      await db.delete(label).where(eq(label.id, id));
      return c.body(null, 204);
    })

    // Apply/remove a label on a single message, or across every message in a
    // thread — bulk labelling from the list operates on threads, but labels are
    // stored per message.
    .put("/:id/messages/:messageId", async (c) => {
      await applyLabel(c, c.req.param("id"), { messageId: c.req.param("messageId") }, true);
      return c.json({ ok: true });
    })

    .delete("/:id/messages/:messageId", async (c) => {
      await applyLabel(c, c.req.param("id"), { messageId: c.req.param("messageId") }, false);
      return c.body(null, 204);
    })

    .put("/:id/threads/:threadId", async (c) => {
      await applyLabel(c, c.req.param("id"), { threadId: c.req.param("threadId") }, true);
      return c.json({ ok: true });
    })

    .delete("/:id/threads/:threadId", async (c) => {
      await applyLabel(c, c.req.param("id"), { threadId: c.req.param("threadId") }, false);
      return c.body(null, 204);
    })

    // Resolve labels attached to a set of message ids the caller already has access to.
    .get("/by-messages", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const ids = c.req.queries("id") ?? [];
      if (ids.length === 0) {
        const empty: MessageLabelsDto = { labels: {} };
        return c.json(empty);
      }

      const rows = (
        await Promise.all(
          chunk([...new Set(ids)]).map((part) =>
            db
              .select({
                messageId: messageLabel.messageId,
                labelId: messageLabel.labelId,
                name: label.name,
                color: label.color,
                mailboxId: label.mailboxId,
              })
              .from(messageLabel)
              .innerJoin(label, eq(label.id, messageLabel.labelId))
              .where(inArray(messageLabel.messageId, part)),
          ),
        )
      ).flat();

      const uniqueMailboxIds = [...new Set(rows.map((row) => row.mailboxId))];
      const accessEntries = await Promise.all(
        uniqueMailboxIds.map(async (mid) => {
          try {
            await requirePerm(db, user.id, mid, Perm.READ);
            return [mid, true] as const;
          } catch {
            return [mid, false] as const;
          }
        }),
      );
      const accessCache = new Map<string, boolean>(accessEntries);
      const out: Record<string, { id: string; name: string; color: string }[]> = {};
      for (const row of rows) {
        if (!accessCache.get(row.mailboxId)) continue;
        let list = out[row.messageId];
        if (!list) {
          list = [];
          out[row.messageId] = list;
        }
        list.push({ id: row.labelId, name: row.name, color: row.color });
      }
      return c.json({ labels: out } satisfies MessageLabelsDto);
    })

    // Distinct labels applied to any message in each thread — powers the chips on
    // the thread list rows (labels are per-message, but the list shows threads).
    .get("/by-threads", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const ids = c.req.queries("id") ?? [];
      if (ids.length === 0) {
        const empty: ThreadLabelsDto = { labels: {} };
        return c.json(empty);
      }

      const rows = (
        await Promise.all(
          chunk([...new Set(ids)]).map((part) =>
            db
              .select({
                threadId: message.threadId,
                labelId: messageLabel.labelId,
                name: label.name,
                color: label.color,
                mailboxId: label.mailboxId,
              })
              .from(messageLabel)
              .innerJoin(message, eq(message.id, messageLabel.messageId))
              .innerJoin(label, eq(label.id, messageLabel.labelId))
              .where(inArray(message.threadId, part)),
          ),
        )
      ).flat();

      const uniqueMailboxIds = [...new Set(rows.map((row) => row.mailboxId))];
      const accessEntries = await Promise.all(
        uniqueMailboxIds.map(async (mid) => {
          try {
            await requirePerm(db, user.id, mid, Perm.READ);
            return [mid, true] as const;
          } catch {
            return [mid, false] as const;
          }
        }),
      );
      const accessCache = new Map<string, boolean>(accessEntries);
      const out: Record<string, { id: string; name: string; color: string }[]> = {};
      for (const row of rows) {
        if (!accessCache.get(row.mailboxId)) continue;
        let list = out[row.threadId];
        if (!list) {
          list = [];
          out[row.threadId] = list;
        }
        // A label can ride on several messages in the thread; show it once.
        if (list.some((l) => l.id === row.labelId)) continue;
        list.push({ id: row.labelId, name: row.name, color: row.color });
      }
      return c.json({ labels: out } satisfies ThreadLabelsDto);
    });

  return r;
}

async function applyLabel(
  c: Context<AppBindings>,
  id: string,
  target: LabelTarget,
  attached: boolean,
): Promise<void> {
  const db = dbFromCtx(c);
  const { access } = await requireEntity(db, c.get("user")!.id, label, id, CHANGE_STATE);
  await setLabel(opsCtx(c), access, id, target, attached);
}
