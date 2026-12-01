import { user } from "@cfmail/db/schema";
import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { authFromCtx } from "./auth-ctx.ts";
import { dbFromCtx } from "./db.ts";
import type { AppBindings } from "./env.ts";

export const sessionMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  const auth = await authFromCtx(c);
  const { headers, response: sess } = await auth.api.getSession({
    headers: c.req.raw.headers,
    returnHeaders: true,
  });
  c.set("user", sess?.user ?? null);
  c.set("sessionId", sess?.session?.id ?? null);
  await next();
  // Better Auth slides the session forward here once per updateAge; without
  // its Set-Cookie the client keeps the sign-in Max-Age and is dropped at 30 days.
  const cookies = headers?.getSetCookie() ?? [];
  if (cookies.length === 0) return;
  c.res = new Response(c.res.body, c.res);
  for (const cookie of cookies) c.res.headers.append("set-cookie", cookie);
};

export const requireUser: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (!c.get("user")) throw new HTTPException(401, { message: "Sign in to continue." });
  return next();
};

export const requireAdmin: MiddlewareHandler<AppBindings> = async (c, next) => {
  const u = c.get("user");
  if (!u) throw new HTTPException(401, { message: "Sign in to continue." });
  // The session user can be up to 60s stale (auth cookieCache). Admin routes
  // re-read role/ban from D1 so a demotion or ban cuts admin access immediately;
  // non-admin routes keep riding the cached session.
  const row = await dbFromCtx(c).query.user.findFirst({
    where: eq(user.id, u.id),
    columns: { role: true, banned: true },
  });
  if (!row || row.banned || row.role !== "admin") {
    throw new HTTPException(403, { message: "Only an admin can do that." });
  }
  return next();
};
