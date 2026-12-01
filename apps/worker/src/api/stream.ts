import { STREAM_RECONNECT } from "@cfmail/shared/events";
import type { Handler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppBindings } from "../env.ts";

const RECONNECT = new TextEncoder().encode(`event: ${STREAM_RECONNECT}\ndata: {}\n\n`);

// The hub's stream ends when its Durable Object does (a deploy resets it). Ending
// ours cleanly with a reconnect hint lets the client reopen without the browser
// reporting a broken connection.
export function endWithReconnect(upstream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const next = await reader.read().catch(() => null);
      if (next && !next.done) return ctrl.enqueue(next.value);
      ctrl.enqueue(RECONNECT);
      ctrl.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

export const streamRoute: Handler<AppBindings> = async (c) => {
  const user = c.get("user");
  if (!user) throw new HTTPException(401, { message: "Sign in to continue." });
  const stub = c.env.USER_HUB.get(c.env.USER_HUB.idFromName(user.id));
  const res = await stub.fetch("https://hub/subscribe");
  if (!res.ok || !res.body) return res;
  return new Response(endWithReconnect(res.body), res);
};
