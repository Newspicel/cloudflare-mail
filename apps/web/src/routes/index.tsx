import { createFileRoute, redirect } from "@tanstack/react-router";
import { ensureMe } from "@/lib/queries.ts";

export const Route = createFileRoute("/")({
  beforeLoad: async ({ context }) => {
    const me = await ensureMe(context.queryClient);
    throw redirect({ to: me.user ? "/app" : "/login" });
  },
});
