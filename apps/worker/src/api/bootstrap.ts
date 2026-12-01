import { account, user } from "@cfmail/db/schema";
import { bootstrapAdmin } from "@cfmail/shared/schemas";
import { hashPassword } from "better-auth/crypto";
import { count, eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { authFromCtx } from "../auth-ctx.ts";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { wrapUnique } from "../errors.ts";
import { validate } from "./util.ts";

export function bootstrapRoutes() {
  const r = new Hono<AppBindings>()

    .get("/", async (c) => {
      const db = dbFromCtx(c);
      const rows = await db.select({ n: count() }).from(user);
      const n = rows[0]?.n ?? 0;
      return c.json({ needsBootstrap: n === 0 });
    })

    .post("/", validate("json", bootstrapAdmin), async (c) => {
      const body = c.req.valid("json");

      const email = body.email.toLowerCase();
      const userId = crypto.randomUUID();
      const accountId = crypto.randomUUID();
      const password = await hashPassword(body.password);

      // Atomic first-user claim: the row is written only if the table is still
      // empty, so two concurrent bootstraps can't both succeed. One batch is one
      // transaction, so the admin never exists without its password; the
      // credential only lands if this request's claim did.
      const d1 = c.env.DB;
      const [claim] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO "user" (id, name, email, email_verified, role)
              SELECT ?1, ?2, ?3, 1, 'admin' WHERE NOT EXISTS (SELECT 1 FROM "user")`,
          )
          .bind(userId, body.name, email),
        d1
          .prepare(
            `INSERT INTO account (id, user_id, account_id, provider_id, password)
              SELECT ?1, ?2, ?2, 'credential', ?3 WHERE EXISTS (SELECT 1 FROM "user" WHERE id = ?2)`,
          )
          .bind(accountId, userId, password),
      ]);
      if (!claim?.meta.changes) {
        throw new HTTPException(409, { message: "This server is already set up." });
      }

      // Sign the new admin in immediately so the SPA can redirect to /app.
      const auth = await authFromCtx(c);
      const res = await auth.api.signInEmail({
        body: { email, password: body.password },
        asResponse: true,
        headers: c.req.raw.headers,
      });
      return res;
    });

  return r;
}

// Helper exported for /api/users and /api/invites/accept — both create a
// user + account pair the same way bootstrap does, just without the admin
// role.
export async function createUserWithPassword(
  db: ReturnType<typeof dbFromCtx>,
  input: { name: string; email: string; password: string; role: "admin" | "user" },
): Promise<{ id: string }> {
  const email = input.email.toLowerCase();
  const existing = await db.query.user.findFirst({
    where: eq(user.email, email),
    columns: { id: true },
  });
  if (existing) {
    throw new HTTPException(409, { message: "An account with that email already exists." });
  }
  const userId = crypto.randomUUID();
  const password = await hashPassword(input.password);
  await wrapUnique(
    () =>
      db.batch([
        db.insert(user).values({
          id: userId,
          name: input.name,
          email,
          emailVerified: true,
          role: input.role,
        }),
        db.insert(account).values({
          id: crypto.randomUUID(),
          userId,
          accountId: userId,
          providerId: "credential",
          password,
        }),
      ]),
    "user exists",
  );
  return { id: userId };
}
