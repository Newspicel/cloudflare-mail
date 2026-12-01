import { domain, domainGrant, user } from "@cfmail/db/schema";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { bootstrapRoutes } from "../../src/api/bootstrap.ts";
import { buildApi } from "../../src/api/index.ts";
import type { Env } from "../../src/env.ts";
import { applyMigrationsOnce, db, e, mountApp, request, resetDb } from "../support/app.ts";

beforeAll(applyMigrationsOnce);
beforeEach(resetDb);

let cookie = "";

beforeEach(async () => {
  const boot = await request(mountApp(bootstrapRoutes, null), "POST", "/", {
    email: "first@example.com",
    name: "First Admin",
    password: "longenough123",
  });
  cookie = boot.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .join("; ");
});

function api(method: string, path: string, body?: unknown) {
  return buildApi().request(
    `http://localhost${path}`,
    {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    },
    e as unknown as Env,
  );
}

const stored = async () =>
  (await db().query.user.findFirst({ where: eq(user.email, "first@example.com") }))?.preferences;

it("merges a preferences patch into what is stored, keeping other keys", async () => {
  await db()
    .update(user)
    .set({ preferences: JSON.stringify({ theme: "dark", density: "compact" }) })
    .where(eq(user.email, "first@example.com"));
  const res = await api("PATCH", "/api/me/preferences", { density: null, timeFormat: "24h" });
  expect(res.status).toBe(200);
  const { preferences } = (await res.json()) as { preferences: string };
  expect(JSON.parse(preferences)).toEqual({ theme: "dark", timeFormat: "24h" });
  expect(JSON.parse((await stored())!)).toEqual({ theme: "dark", timeFormat: "24h" });
});

it("starts from an empty object when nothing, or garbage, is stored", async () => {
  await db()
    .update(user)
    .set({ preferences: "not json" })
    .where(eq(user.email, "first@example.com"));
  const res = await api("PATCH", "/api/me/preferences", { theme: "light" });
  expect(res.status).toBe(200);
  expect(JSON.parse((await stored())!)).toEqual({ theme: "light" });
});

it("serves the merged value on the next /api/me despite the session cookie cache", async () => {
  expect(cookie).toContain("session_data");
  expect((await api("GET", "/api/me")).status).toBe(200);
  await api("PATCH", "/api/me/preferences", { theme: "dark" });
  const me = (await (await api("GET", "/api/me")).json()) as { user: { preferences: string } };
  expect(JSON.parse(me.user.preferences)).toEqual({ theme: "dark" });
});

it("400s a body that is not an object", async () => {
  const res = await api("PATCH", "/api/me/preferences", ["theme"]);
  expect(res.status).toBe(400);
  expect(await stored()).toBeNull();
});

it("400s a patch that would grow the blob past 64 KB, leaving it untouched", async () => {
  await api("PATCH", "/api/me/preferences", { theme: "dark" });
  const res = await api("PATCH", "/api/me/preferences", { big: "x".repeat(70_000) });
  expect(res.status).toBe(400);
  expect(JSON.parse((await stored())!)).toEqual({ theme: "dark" });
});

it("401s without a session", async () => {
  cookie = "";
  const res = await api("PATCH", "/api/me/preferences", { theme: "dark" });
  expect(res.status).toBe(401);
});

it("lists the signed-in user's own domain grants", async () => {
  const me = await db().query.user.findFirst({ where: eq(user.email, "first@example.com") });
  await db().insert(domain).values({ id: "d1", name: "example.com", allowedKinds: 15 });
  await db().insert(domainGrant).values({ domainId: "d1", userId: me!.id, allowedKinds: 8 });
  const res = await api("GET", "/api/me/domain-grants");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    grants: [{ domainId: "d1", domainName: "example.com", allowedKinds: 8 }],
  });
  cookie = "";
  expect((await api("GET", "/api/me/domain-grants")).status).toBe(401);
});
