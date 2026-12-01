import { domain, domainGrant, user as userTable } from "@cfmail/db/schema";
import type { MeUserDto } from "@cfmail/shared/responses";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";
import { z } from "zod";
import { authFromCtx } from "../auth-ctx.ts";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { requireUser, sessionMiddleware } from "../middleware.ts";
import { adminRoutes } from "./admin.ts";
import { adminBlockRoutes } from "./admin-block.ts";
import { appPasswordsRoutes } from "./app-passwords.ts";
import { attachmentsRoutes } from "./attachments.ts";
import { avatarRoutes } from "./avatar.ts";
import { blocklistRoutes } from "./blocklist.ts";
import { bootstrapRoutes } from "./bootstrap.ts";
import { connectedAppsRoutes } from "./connected-apps.ts";
import { contactsRoutes } from "./contacts.ts";
import { domainsRoutes } from "./domains.ts";
import { draftsRoutes } from "./drafts.ts";
import { foldersRoutes } from "./folders.ts";
import { labelsRoutes } from "./labels.ts";
import { mailboxesRoutes } from "./mailboxes.ts";
import { mcpRoutes } from "./mcp.ts";
import { messagesRoutes } from "./messages.ts";
import { pushRoutes } from "./push.ts";
import { remindersRoutes } from "./reminders.ts";
import { rulesRoutes } from "./rules.ts";
import { searchRoutes } from "./search.ts";
import { streamRoute } from "./stream.ts";
import { svcRoutes } from "./svc.ts";
import { tempRoutes } from "./temp.ts";
import { threadsRoutes } from "./threads.ts";
import { usersRoutes } from "./users.ts";
import { type ApiErrorBody, onApiError, validate } from "./util.ts";

const MAX_PREFS_BYTES = 64 * 1024;

// Single chained expression: Hono RPC (`hc<AppType>` in the web app) can only
// infer the route schema when every registration flows through the chain.
export function buildApi() {
  const app = new Hono<AppBindings>()
    .use("*", logger())
    .use(
      "/api/*",
      cors({
        // Web app and API are one Worker on one origin, so the only legitimate
        // credentialed caller is the instance's own origin. Reflect the Origin
        // only when it matches; otherwise send no CORS headers.
        origin: (o, c) => {
          const self = new URL(c.req.url).origin;
          return o === self ? o : null;
        },
        credentials: true,
        allowHeaders: ["content-type", "authorization"],
        allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      }),
    )
    // Bootstrap endpoints sit outside session middleware — they're how the
    // first admin is created when the DB has zero users.
    .route("/api/bootstrap", bootstrapRoutes())
    // Service-mailbox API is bearer-key authed, not session authed — mount it
    // before the session middleware so it never touches cookies.
    .route("/api/svc", svcRoutes())
    // MCP authenticates with an OAuth bearer token, not a cookie, so mount it
    // above the session middleware too — below it every tool call would pay
    // for a Better Auth session lookup whose result MCP never reads.
    .route("/api/mcp", mcpRoutes())
    // OAuth discovery for MCP clients (RFC 8414 / RFC 9728). These live at the
    // origin root by spec; Better Auth's mcp plugin answers them from its
    // handler, so hand the request straight through.
    .get("/.well-known/*", async (c) => {
      const auth = await authFromCtx(c);
      return auth.handler(c.req.raw);
    })
    // Public HTTP sign-up is closed via `disableSignUp: true` in auth.ts.
    // All account creation flows through /api/bootstrap (first admin) or
    // /api/users (admin-created) or /api/invites/accept (invited user).
    .all("/api/auth/*", async (c) => {
      const auth = await authFromCtx(c);
      return auth.handler(c.req.raw);
    })
    .use("/api/*", sessionMiddleware)
    .get("/api/health", (c) => c.json({ ok: true, ts: Date.now() }))
    .get("/api/me", async (c) => {
      // Better Auth's inferred session-user type drops plugin fields (role,
      // twoFactorEnabled) that the runtime object carries; MeUserDto is the
      // canonical wire shape, so surface it to the RPC client.
      const user = c.get("user") as MeUserDto | null;
      if (!user) return c.json({ user });
      // The session cookie cache can be a minute old; preferences come from D1
      // so a write from another client shows on the next load.
      const row = await dbFromCtx(c).query.user.findFirst({
        where: eq(userTable.id, user.id),
        columns: { preferences: true },
      });
      return c.json({ user: row ? { ...user, preferences: row.preferences } : user });
    })
    // RFC 7396 merge patch of the preferences blob, applied in one UPDATE so two
    // clients changing different keys never drop each other's write.
    .patch(
      "/api/me/preferences",
      requireUser,
      validate("json", z.record(z.string(), z.unknown())),
      async (c) => {
        const patch = JSON.stringify(c.req.valid("json"));
        if (patch.length > MAX_PREFS_BYTES) {
          throw new HTTPException(400, { message: "Preferences are too large to save." });
        }
        const current = sql`iif(json_valid(${userTable.preferences}), ${userTable.preferences}, '{}')`;
        const merged = sql<string>`json_patch(${current}, ${patch})`;
        const db = dbFromCtx(c);
        const id = c.get("user")!.id;
        const [row] = await db
          .update(userTable)
          .set({ preferences: merged })
          .where(
            and(eq(userTable.id, id), sql`length(cast(${merged} as blob)) <= ${MAX_PREFS_BYTES}`),
          )
          .returning({ preferences: userTable.preferences });
        if (!row) {
          const exists = await db.query.user.findFirst({
            where: eq(userTable.id, id),
            columns: { id: true },
          });
          if (!exists) throw new HTTPException(401, { message: "Sign in to continue." });
          throw new HTTPException(400, { message: "Preferences are too large to save." });
        }
        return c.json({ preferences: row.preferences ?? "{}" });
      },
    )
    // What the signed-in user may create where; /api/users/:id/domain-grants is
    // the admin's view of anyone.
    .get("/api/me/domain-grants", requireUser, async (c) => {
      const grants = await dbFromCtx(c)
        .select({
          domainId: domainGrant.domainId,
          domainName: domain.name,
          allowedKinds: domainGrant.allowedKinds,
        })
        .from(domainGrant)
        .innerJoin(domain, eq(domain.id, domainGrant.domainId))
        .where(eq(domainGrant.userId, c.get("user")!.id));
      return c.json({ grants });
    })
    .route("/api/domains", domainsRoutes())
    .route("/api/users", usersRoutes())
    .route("/api/admin", adminRoutes())
    .route("/api/admin/block", adminBlockRoutes())
    .route("/api/blocklist", blocklistRoutes())
    .route("/api/mailboxes", mailboxesRoutes())
    .route("/api/contacts", contactsRoutes())
    .route("/api/threads", threadsRoutes())
    .route("/api/drafts", draftsRoutes())
    .route("/api/messages", messagesRoutes())
    .route("/api/labels", labelsRoutes())
    .route("/api/folders", foldersRoutes())
    .route("/api/rules", rulesRoutes())
    .route("/api/attachments", attachmentsRoutes())
    .route("/api/avatar", avatarRoutes())
    .route("/api/temp", tempRoutes())
    .route("/api/push", pushRoutes())
    .route("/api/app-passwords", appPasswordsRoutes())
    .route("/api/connected-apps", connectedAppsRoutes())
    .route("/api/reminders", remindersRoutes())
    .route("/api/search", searchRoutes())
    .get("/api/stream", streamRoute);

  app.onError(onApiError);
  app.notFound((c) =>
    c.json({ error: "Not found.", code: "not_found" } satisfies ApiErrorBody, 404),
  );

  return app;
}

// The composed route schema, consumed type-only by `hc<AppType>` in apps/web.
export type AppType = ReturnType<typeof buildApi>;
export type { ApiErrorBody, ApiErrorCode, ApiIssue } from "./util.ts";
