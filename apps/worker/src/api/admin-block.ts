import { blocklist, blockRequest, user } from "@cfmail/db/schema";
import { createBlockEntry, setDqsKey, setProtectedDomains } from "@cfmail/shared/schemas";
import { aliasedTable, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { wrapUnique } from "../errors.ts";
import {
  getProtectedDomains,
  isProtectedDomain,
  setProtectedDomains as persistProtectedDomains,
} from "../mail/blocklist.ts";
import { type DqsConfig, getDqsConfig, setDqsConfig, verifyDqsKey } from "../mail/dnsbl.ts";
import { requireAdmin, requireUser } from "../middleware.ts";
import { validate } from "./util.ts";

// Admin-only blocklist + block-request review. Mounted at /api/admin/block.
export function adminBlockRoutes() {
  const r = new Hono<AppBindings>()
    .use("*", requireUser, requireAdmin)

    // ─── Blocklist entries ──────────────────────────────────────────────────────

    .get("/entries", async (c) => {
      const db = dbFromCtx(c);
      const rows = await db
        .select({
          id: blocklist.id,
          type: blocklist.type,
          value: blocklist.value,
          reason: blocklist.reason,
          createdAt: blocklist.createdAt,
          createdByName: user.name,
        })
        .from(blocklist)
        .leftJoin(user, eq(blocklist.createdByUserId, user.id))
        .orderBy(desc(blocklist.createdAt));
      return c.json({ entries: rows });
    })

    .post("/entries", validate("json", createBlockEntry), async (c) => {
      const db = dbFromCtx(c);
      const me = c.get("user")!;
      const body = c.req.valid("json");
      const value = body.value.trim().toLowerCase();

      if (body.type === "domain" && (await isProtectedDomain(db, value))) {
        throw new HTTPException(400, {
          message: "This domain is protected. Block individual addresses instead.",
        });
      }

      const id = crypto.randomUUID();
      await wrapUnique(
        () =>
          db.insert(blocklist).values({
            id,
            type: body.type,
            value,
            reason: body.reason?.trim() || null,
            createdByUserId: me.id,
          }),
        "already on the blocklist",
      );
      return c.json({ id }, 201);
    })

    .delete("/entries/:id", async (c) => {
      const db = dbFromCtx(c);
      const res = await db.delete(blocklist).where(eq(blocklist.id, c.req.param("id")));
      if (res.meta.changes === 0) throw new HTTPException(404, { message: "Not found." });
      return c.body(null, 204);
    })

    // ─── Block requests ──────────────────────────────────────────────────────────

    .get("/requests", async (c) => {
      const db = dbFromCtx(c);
      const requester = aliasedTable(user, "requester");
      const rows = await db
        .select({
          id: blockRequest.id,
          type: blockRequest.type,
          value: blockRequest.value,
          fromName: blockRequest.fromName,
          subject: blockRequest.subject,
          note: blockRequest.note,
          status: blockRequest.status,
          createdAt: blockRequest.createdAt,
          reviewedAt: blockRequest.reviewedAt,
          requestedByName: requester.name,
          requestedByEmail: requester.email,
        })
        .from(blockRequest)
        .leftJoin(requester, eq(blockRequest.requestedByUserId, requester.id))
        // Newest first; the client groups pending ahead of reviewed for display.
        .orderBy(desc(blockRequest.createdAt));
      return c.json({ requests: rows });
    })

    .post("/requests/:id/approve", async (c) => {
      const db = dbFromCtx(c);
      const me = c.get("user")!;
      const req = await db.query.blockRequest.findFirst({
        where: eq(blockRequest.id, c.req.param("id")),
      });
      if (!req) throw new HTTPException(404, { message: "Not found." });
      if (req.status !== "pending")
        throw new HTTPException(409, { message: "This request has already been reviewed." });

      const value = req.value.trim().toLowerCase();
      if (req.type === "domain" && (await isProtectedDomain(db, value))) {
        throw new HTTPException(400, { message: "This domain is protected." });
      }

      // Promote into the blocklist (idempotent if it's already there).
      await db
        .insert(blocklist)
        .values({
          id: crypto.randomUUID(),
          type: req.type,
          value,
          reason: req.note?.trim() || "approved block request",
          createdByUserId: me.id,
        })
        .onConflictDoNothing();
      await db
        .update(blockRequest)
        .set({ status: "approved", reviewedByUserId: me.id, reviewedAt: new Date() })
        .where(eq(blockRequest.id, req.id));
      return c.json({ ok: true });
    })

    .post("/requests/:id/deny", async (c) => {
      const db = dbFromCtx(c);
      const me = c.get("user")!;
      const res = await db
        .update(blockRequest)
        .set({ status: "denied", reviewedByUserId: me.id, reviewedAt: new Date() })
        .where(eq(blockRequest.id, c.req.param("id")));
      if (res.meta.changes === 0) throw new HTTPException(404, { message: "Not found." });
      return c.json({ ok: true });
    })

    .delete("/requests/:id", async (c) => {
      const db = dbFromCtx(c);
      const res = await db.delete(blockRequest).where(eq(blockRequest.id, c.req.param("id")));
      if (res.meta.changes === 0) throw new HTTPException(404, { message: "Not found." });
      return c.body(null, 204);
    })

    // ─── Protected-domains whitelist ─────────────────────────────────────────────

    .get("/protected-domains", async (c) => {
      const db = dbFromCtx(c);
      return c.json({ domains: await getProtectedDomains(db) });
    })

    .put("/protected-domains", validate("json", setProtectedDomains), async (c) => {
      const db = dbFromCtx(c);
      await persistProtectedDomains(db, c.req.valid("json").domains);
      return c.json({ domains: await getProtectedDomains(db) });
    })

    // ─── Spamhaus DQS key ────────────────────────────────────────────────────────

    // The key itself never leaves the Worker — the UI only needs to know whether
    // one is set, and enough of it to recognise which.
    .get("/dqs", async (c) => {
      const db = dbFromCtx(c);
      return c.json({ dqs: keyStatus(await getDqsConfig(db)) });
    })

    .put("/dqs", validate("json", setDqsKey), async (c) => {
      const db = dbFromCtx(c);
      const key = c.req.valid("json").key.trim();
      let hbl = false;
      if (key) {
        // Verify against Spamhaus' test points before storing, so a typo or an
        // inactive key fails here instead of silently disabling every lookup.
        // The same probe records whether the plan includes the Hash Blocklist.
        const check = await verifyDqsKey(key);
        if (!check.ok) throw new HTTPException(400, { message: check.error ?? "invalid DQS key" });
        hbl = check.hbl === true;
      }
      await setDqsConfig(db, key, hbl);
      return c.json({ dqs: keyStatus(await getDqsConfig(db)) });
    });

  return r;
}

function keyStatus(dqs: DqsConfig | null): {
  configured: boolean;
  hint: string | null;
  hbl: boolean;
} {
  return {
    configured: dqs !== null,
    hint: dqs ? `${dqs.key.slice(0, 4)}…${dqs.key.slice(-4)}` : null,
    hbl: dqs?.hbl === true,
  };
}
