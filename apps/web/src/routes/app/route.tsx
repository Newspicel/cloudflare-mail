import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { AppShell } from "@/components/app-shell.tsx";
import { ensureMe, mailboxesQuery } from "@/lib/queries.ts";
import { connectStream } from "@/lib/sse.ts";

export const Route = createFileRoute("/app")({
  beforeLoad: async ({ context, location }) => {
    const me = await ensureMe(context.queryClient);
    if (!me.user) throw redirect({ to: "/login", search: { next: location.href } });
  },
  loader: ({ context }) => context.queryClient.ensureQueryData(mailboxesQuery),
  component: AppLayout,
});

function AppLayout() {
  const qc = useQueryClient();
  const nav = useNavigate();
  useEffect(
    () =>
      connectStream(qc, ({ mailboxId, threadId }) =>
        nav({
          to: "/app/m/$mailboxId/t/$threadId",
          params: { mailboxId, threadId },
          search: { view: "inbox" },
        }),
      ),
    [qc, nav],
  );
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}
