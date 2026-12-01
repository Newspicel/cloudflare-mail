import { buildApi } from "./api/index.ts";
import { runCron } from "./cron.ts";
import type { Env } from "./env.ts";
import { handleImapConnection } from "./imap/index.ts";
import { handleInbound } from "./mail/receive.ts";

export { UserHub } from "./hub.ts";

const api = buildApi();

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    // /.well-known/ is OAuth discovery for MCP clients (api/index.ts); it has
    // to sit at the origin root by spec, so the API answers it too.
    if (
      url.pathname.startsWith("/api/") ||
      url.pathname === "/api" ||
      url.pathname.startsWith("/.well-known/")
    ) {
      return api.fetch(req, env, ctx);
    }
    // Security headers come from apps/web/public/_headers, applied by the asset layer.
    return env.ASSETS.fetch(req);
  },

  async email(msg: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleInbound(msg, env, ctx);
  },

  // IMAP over inbound TCP: a Spectrum application (TLS terminated at the edge)
  // routes port 993 to this Worker. Same script, same bindings, same RBAC.
  async connect(socket: Socket, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleImapConnection(socket, env, ctx);
  },

  async scheduled(_ctrl: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(env, new Date()));
  },
} satisfies ExportedHandler<Env>;
