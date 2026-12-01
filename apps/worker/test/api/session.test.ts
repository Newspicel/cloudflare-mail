import { session } from "@cfmail/db/schema";
import { Hono } from "hono";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { bootstrapRoutes } from "../../src/api/bootstrap.ts";
import { createAuth } from "../../src/auth.ts";
import type { AppBindings, Env } from "../../src/env.ts";
import { sessionMiddleware } from "../../src/middleware.ts";
import { applyMigrationsOnce, db, e, mountApp, request, resetDb } from "../support/app.ts";

beforeAll(applyMigrationsOnce);
beforeEach(resetDb);

it("forwards the sliding session refresh to the client as Set-Cookie", async () => {
  const boot = await request(mountApp(bootstrapRoutes, null), "POST", "/", {
    email: "first@example.com",
    name: "First Admin",
    password: "longenough123",
  });
  const token = boot.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .find((c) => c.includes("session_token"));
  expect(token).toBeDefined();

  // Last slid forward two days ago, past the one-day updateAge.
  await db()
    .update(session)
    .set({ expiresAt: new Date(Date.now() + 28 * 86_400_000) });

  const app = new Hono<AppBindings>()
    .use("*", sessionMiddleware)
    .get("/me", (c) => c.json({ id: c.get("user")?.id ?? null }));
  const res = await app.request("/me", { headers: { cookie: token! } }, e as unknown as Env);
  expect(((await res.json()) as { id: string | null }).id).not.toBeNull();
  const refreshed = res.headers.getSetCookie().find((c) => c.includes("session_token"));
  expect(refreshed).toMatch(/Max-Age=2592000/);
  const [row] = await db().select({ expiresAt: session.expiresAt }).from(session);
  expect(row!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
});

it("tells the browser to drop its cache on sign-out", async () => {
  const boot = await request(mountApp(bootstrapRoutes, null), "POST", "/", {
    email: "first@example.com",
    name: "First Admin",
    password: "longenough123",
  });
  const cookie = boot.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .join("; ");
  const auth = await createAuth({
    env: e as unknown as Env,
    db: db(),
    baseURL: "http://localhost",
  });
  const res = await auth.handler(
    new Request("http://localhost/api/auth/sign-out", {
      method: "POST",
      headers: { cookie, origin: "http://localhost" },
    }),
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("clear-site-data")).toBe('"cache"');
  expect(await db().select().from(session)).toHaveLength(0);
});
