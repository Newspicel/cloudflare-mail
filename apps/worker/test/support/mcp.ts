import { oauthClient, oauthConsent } from "@cfmail/db/schema";
import { mcpRoutes } from "../../src/api/mcp.ts";
import { createAuth, mcpResource } from "../../src/auth.ts";
import type { Env } from "../../src/env.ts";
import { db, e, mountApp } from "./app.ts";

// Hono's app.request() targets http://localhost, a loopback origin the MCP
// plugin accepts as a resource; the token audience has to name the same URL.
export const MCP_BASE = "http://localhost";
export const MCP_CLIENT_ID = "https://client.example/oauth/metadata.json";

export async function seedMcpClient(): Promise<void> {
  await db()
    .insert(oauthClient)
    .values({
      id: "client-1",
      clientId: MCP_CLIENT_ID,
      name: "Test client",
      redirectUris: JSON.stringify(["https://client.example/callback"]),
    });
}

export async function grantMcpConsent(userId: string): Promise<void> {
  await db()
    .insert(oauthConsent)
    .values({
      id: `consent-${userId}`,
      clientId: MCP_CLIENT_ID,
      userId,
      scopes: JSON.stringify(["openid"]),
    });
}

// A real access token from the Worker's own auth instance: the same JWKS,
// issuer and audience binding requireMcpAuth checks in production.
export async function mintMcpToken(
  userId: string,
  claims: Record<string, unknown> = {},
): Promise<string> {
  const auth = await createAuth({ env: e as unknown as Env, db: db(), baseURL: MCP_BASE });
  // The provider's token endpoint signs with the auth base URL as issuer; the
  // generic signJWT would default to the bare origin.
  const iss = (await auth.$context).baseURL;
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        azp: MCP_CLIENT_ID,
        aud: mcpResource(MCP_BASE),
        iss,
        scope: "openid",
        ...claims,
      },
    },
  });
  return token;
}

export interface ToolReply {
  status: number;
  // tools/call wraps a tool's result (or its refusal, with isError) as JSON text.
  result?: { isError?: boolean; content: { type: string; text: string }[] };
  error?: { code: number; message: string };
}

export async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
  env: Env = e as unknown as Env,
): Promise<ToolReply> {
  const res = await mountApp(mcpRoutes, null).request(
    "/",
    {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    },
    env as never,
  );
  const text = await res.text();
  return { status: res.status, ...(text ? JSON.parse(text) : {}) };
}
