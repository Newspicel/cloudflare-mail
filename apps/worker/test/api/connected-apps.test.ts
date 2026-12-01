import { oauthAccessToken, oauthConsent, oauthRefreshToken } from "@cfmail/db/schema";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { connectedAppsRoutes } from "../../src/api/connected-apps.ts";
import { applyMigrationsOnce, db, mountApp, request, resetDb } from "../support/app.ts";
import {
  callTool,
  grantMcpConsent,
  MCP_CLIENT_ID,
  mintMcpToken,
  seedMcpClient,
} from "../support/mcp.ts";
import { MEMBER_ID, member, OWNER_ID, owner, seedBase } from "../support/seed.ts";

const USERS = [OWNER_ID, MEMBER_ID];
const tokenRow = (userId: string, kind: string) => ({
  id: `${kind}-${userId}`,
  token: `${kind}-${userId}`,
  clientId: MCP_CLIENT_ID,
  userId,
  scopes: JSON.stringify(["openid"]),
  expiresAt: new Date(Date.now() + 3_600_000),
});

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
  await seedMcpClient();
  await grantMcpConsent(OWNER_ID);
  await grantMcpConsent(MEMBER_ID);
  await db()
    .insert(oauthRefreshToken)
    .values(USERS.map((u) => tokenRow(u, "rt")));
  await db()
    .insert(oauthAccessToken)
    .values(USERS.map((u) => ({ ...tokenRow(u, "at"), refreshId: `rt-${u}` })));
});

const asOwner = () => mountApp(connectedAppsRoutes, owner);
const ownedBy = async (
  t: typeof oauthConsent | typeof oauthAccessToken | typeof oauthRefreshToken,
) => (await db().select({ userId: t.userId }).from(t)).map((r) => r.userId).toSorted();

it("lists the clients the user granted, with the MCP endpoint to give them", async () => {
  const res = await request(asOwner(), "GET", "/");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    apps: [
      {
        clientId: MCP_CLIENT_ID,
        name: "Test client",
        uri: null,
        icon: null,
        grantedAt: expect.any(String),
      },
    ],
    mcpUrl: "http://localhost/api/mcp",
  });
});

it("revokes one user's grant and tokens, and the next MCP call is refused", async () => {
  const token = await mintMcpToken(OWNER_ID);
  expect((await callTool(token, "list_mailboxes", {})).status).toBe(200);

  const res = await request(asOwner(), "POST", "/revoke", { clientId: MCP_CLIENT_ID });
  expect(res.status).toBe(200);
  expect(await ownedBy(oauthConsent)).toEqual([MEMBER_ID]);
  expect(await ownedBy(oauthAccessToken)).toEqual([MEMBER_ID]);
  expect(await ownedBy(oauthRefreshToken)).toEqual([MEMBER_ID]);

  expect((await callTool(token, "list_mailboxes", {})).status).toBe(401);
  expect((await callTool(await mintMcpToken(MEMBER_ID), "list_mailboxes", {})).status).toBe(200);
  expect(await (await request(asOwner(), "GET", "/")).json()).toMatchObject({ apps: [] });
});

it("404s a client the user never granted, touching nobody else's grant", async () => {
  await request(asOwner(), "POST", "/revoke", { clientId: MCP_CLIENT_ID });
  const again = await request(asOwner(), "POST", "/revoke", { clientId: MCP_CLIENT_ID });
  expect(again.status).toBe(404);
  const other = await request(mountApp(connectedAppsRoutes, member), "POST", "/revoke", {
    clientId: "https://unknown.example/meta.json",
  });
  expect(other.status).toBe(404);
  expect(await ownedBy(oauthConsent)).toEqual([MEMBER_ID]);
});

it("400s a body without a client id and 401s without a session", async () => {
  expect((await request(asOwner(), "POST", "/revoke", {})).status).toBe(400);
  expect((await request(mountApp(connectedAppsRoutes, null), "GET", "/")).status).toBe(401);
});
