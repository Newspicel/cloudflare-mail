import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { type DB, makeDB, schema } from "@cfmail/db";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import { admin } from "better-auth/plugins/admin";
import { jwt } from "better-auth/plugins/jwt";
import { twoFactor } from "better-auth/plugins/two-factor";
import { getConfig, getOrCreateAuthSecret } from "./config.ts";
import type { Env } from "./env.ts";
import { materializeInvites } from "./invites.ts";
import { sendMail } from "./mail/notify.ts";
import { fetchClientMetadataResource } from "./oauth-fetch.ts";

export type Auth = Awaited<ReturnType<typeof createAuth>>;
export type User =
  Awaited<ReturnType<Auth["api"]["getSession"]>> extends infer S | null | undefined
    ? S extends { user: infer U }
      ? U
      : never
    : never;

interface CreateAuthOpts {
  env: Env;
  db?: DB;
  baseURL: string;
}

// App preferences (a JSON UserPrefs string) live on the user row. They stay out
// of the session payload, which is copied into a cookie on every request:
// GET /api/me reads them from D1 and PATCH /api/me/preferences merges them.
// updateUser still accepts the field for clients installed before that route.
export const userAdditionalFields = {
  preferences: { type: "string", required: false, input: true, returned: false },
} as const;

// The protected resource MCP access tokens are audience-bound to. Derived from
// the request like every other URL here, so it follows the deployment's host.
export function mcpResource(baseURL: string): string {
  return `${baseURL}/api/mcp`;
}

// The MCP plugin only accepts an HTTPS resource, or plain HTTP on loopback; on
// any other origin (wrangler dev reached over a LAN) MCP is off rather than
// taking every other route down with it.
export function mcpEnabled(baseURL: string): boolean {
  const { protocol, hostname } = new URL(baseURL);
  return (
    protocol === "https:" ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
}

// Clients register by Client ID Metadata Document (an HTTPS URL they own),
// never anonymously — open dynamic registration stays off. One instance per
// isolate: the resolver's metadata cache and per-origin fetch budget live in
// it, and a stored document stays usable through a day of upstream outage.
const cimdPlugin = cimd({
  fetchClientMetadataResource,
  metadataProfile: "mcp-2026-07-28",
  metadataStaleIfError: "24h",
});

// The Better Auth plugin list. Kept here (not inlined below) so the schema
// drift test can ask Better Auth for the exact tables/columns these plugins
// require and diff them against schema.ts. This is the single source of truth.
export function authPlugins(baseURL: string) {
  const core = [
    admin({
      defaultRole: "user",
      adminRoles: ["admin"],
    }),
    twoFactor(),
    // rpID/origin derive from the request-scoped baseURL (no hardcoded host),
    // so passkeys bind to whatever domain the deployment is served on.
    passkey({
      rpID: new URL(baseURL).hostname,
      rpName: "cfmail",
      origin: baseURL,
    }),
    // MCP clients sign in as the user over OAuth 2.1 and get a JWT access token
    // signed with these keys. `/token` (a JWT for the browser session) is
    // disabled below and its header suppressed — nothing here should mint one.
    jwt({ disableSettingJwtHeader: true }),
  ];
  type Plugin = (typeof core)[number] | ReturnType<typeof mcp> | typeof cimdPlugin;
  if (!mcpEnabled(baseURL)) return core as Plugin[];
  return [
    ...core,
    mcp({
      loginPage: "/login",
      consentPage: "/oauth/consent",
      resource: mcpResource(baseURL),
      // No signed-in user manages OAuth clients: CIMD is the only way in.
      clientPrivileges: () => false,
    }),
    cimdPlugin,
  ];
}

// Routes after which this browser holds no live session.
const SESSION_ENDING_PATHS = new Set(["/sign-out", "/revoke-sessions"]);

// Immutable once written, so one D1 read per isolate rather than per request.
let authSecret: string | undefined;

// Client management a signed-in user could otherwise reach through the
// /api/auth passthrough; registration is CIMD only (invariant 14).
const OAUTH_CLIENT_PATHS = [
  "/oauth2/create-client",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/update-client",
  "/oauth2/client/rotate-secret",
  "/oauth2/delete-client",
];

// The admin plugin stays for its role/ban fields, but user changes go through
// api/users.ts: these would skip its self-demote/self-ban checks and its refusal
// to cascade a user's mailboxes past markMailboxPurge.
const ADMIN_WRITE_PATHS = [
  "/admin/create-user",
  "/admin/update-user",
  "/admin/set-role",
  "/admin/set-user-password",
  "/admin/ban-user",
  "/admin/unban-user",
  "/admin/remove-user",
  "/admin/impersonate-user",
  "/admin/stop-impersonating",
  "/admin/revoke-user-session",
  "/admin/revoke-user-sessions",
];

export async function createAuth({ env, db, baseURL }: CreateAuthOpts) {
  const database = db ?? makeDB(env.DB);
  authSecret ??= await getOrCreateAuthSecret(database);
  const secret = authSecret;

  return betterAuth({
    baseURL,
    secret,
    trustedOrigins: [baseURL],
    disabledPaths: ["/token", ...OAUTH_CLIENT_PATHS, ...ADMIN_WRITE_PATHS],
    // Off at runtime; the bundle drop happens via the semantic-conventions
    // shim alias in wrangler.jsonc (the flag alone doesn't tree-shake it).
    telemetry: { enabled: false },
    database: drizzleAdapter(database, {
      provider: "sqlite",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        twoFactor: schema.twoFactor,
        passkey: schema.passkey,
        rateLimit: schema.rateLimit,
        jwks: schema.jwks,
        oauthClient: schema.oauthClient,
        oauthResource: schema.oauthResource,
        oauthClientResource: schema.oauthClientResource,
        oauthRefreshToken: schema.oauthRefreshToken,
        oauthAccessToken: schema.oauthAccessToken,
        oauthConsent: schema.oauthConsent,
        oauthClientAssertion: schema.oauthClientAssertion,
      },
      usePlural: false,
    }),
    // Brute-force protection for login/2FA/password-reset. Database storage —
    // Workers isolates have no shared memory, so counters must live in D1.
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 120,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
      },
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      // Public HTTP sign-up is blocked at the Hono layer (api/index.ts).
      // Bootstrap + admin-created users + invite acceptance call
      // auth.api.signUpEmail internally, which is unaffected by this flag.
      disableSignUp: true,
      sendResetPassword: async ({ user, url }) => {
        // Admins cannot use the self-service reset flow — they must recover
        // via 2FA backup codes or a CLI `wrangler d1 execute` reset.
        const u = user as { email: string; role?: string };
        if (u.role === "admin") return;
        const from = await getConfig(database, "auth_from_address");
        if (!from) return;
        await sendMail(env, {
          from,
          to: u.email,
          subject: "Reset your password",
          text:
            `A password reset was requested for your account.\n\n` +
            `Reset link (valid 1 hour):\n${url}\n\n` +
            `If you didn't request this, ignore this email.`,
        });
      },
      resetPasswordTokenExpiresIn: 3600,
    },
    // Only reachable via the change-email flow below: sign-up is closed and
    // all accounts are created pre-verified, so plain verify-email never runs.
    emailVerification: {
      sendVerificationEmail: async ({ user, url }) => {
        const from = await getConfig(database, "auth_from_address");
        if (!from) return;
        await sendMail(env, {
          from,
          to: user.email,
          subject: "Confirm your new email address",
          text:
            `A request was made to use this address for your account.\n\n` +
            `Confirm the change:\n${url}\n\n` +
            `If you didn't request this, ignore this email.`,
        });
      },
    },
    user: {
      additionalFields: userAdditionalFields,
      // Sends the confirmation link to the NEW address (accounts are always
      // email-verified); the email only changes once that link is clicked.
      changeEmail: { enabled: true },
    },
    advanced: {
      crossSubDomainCookies: { enabled: false },
      defaultCookieAttributes: { sameSite: "lax" },
      // Cloudflare's canonical client-IP header, so rate-limit buckets key on
      // the real client rather than an easily spoofed X-Forwarded-For.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"] },
    },
    // Message bodies, attachments and proxied images are cached long-lived and
    // privately; once the session ends, evict them so they can't be reopened.
    hooks: {
      after: createAuthMiddleware(async (ctx) => {
        if (SESSION_ENDING_PATHS.has(ctx.path) && !isAPIError(ctx.context.returned)) {
          ctx.setHeader("Clear-Site-Data", '"cache"');
        }
      }),
    },
    databaseHooks: {
      session: {
        create: {
          // Materialize pending mailbox invites at login instead of on every
          // request (the mailbox list also runs this for long-lived sessions).
          after: async (session) => {
            await materializeInvites(database, session.userId).catch((err) =>
              console.error("invite materialization failed", err),
            );
          },
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      // Serve the session from a signed cookie to skip the per-request D1
      // read. Short TTL so admin bans / role changes still take effect fast.
      cookieCache: { enabled: true, maxAge: 60 },
    },
    plugins: authPlugins(baseURL),
  });
}

export function baseUrlFromRequest(req: Request): string {
  const url = new URL(req.url);
  return `${url.protocol}//${url.host}`;
}
