import { type ErrorComponentProps, useNavigate, useRouter } from "@tanstack/react-router";
import { SearchX, TriangleAlert } from "lucide-react";
import { ApiError } from "@/lib/api.ts";
import { Button } from "./ui/button.tsx";
import { EmptyState } from "./ui.tsx";

function BackToInbox() {
  const nav = useNavigate();
  return (
    <Button size="sm" onClick={() => nav({ to: "/app" })}>
      Back to inbox
    </Button>
  );
}

export function RouteError({ error }: ErrorComponentProps) {
  const router = useRouter();
  const gone =
    error instanceof ApiError && (error.code === "not_found" || error.code === "forbidden");
  return (
    <EmptyState
      icon={TriangleAlert}
      title={gone ? "This isn't available" : "Something went wrong"}
      hint={
        gone
          ? "It may have been deleted, or you no longer have access."
          : error instanceof Error
            ? error.message
            : undefined
      }
      className="m-auto"
      action={
        <div className="flex gap-2">
          {!gone && (
            <Button size="sm" variant="primary" onClick={() => void router.invalidate()}>
              Retry
            </Button>
          )}
          <BackToInbox />
        </div>
      }
    />
  );
}

export function RouteNotFound() {
  return (
    <EmptyState icon={SearchX} title="Page not found" className="m-auto" action={<BackToInbox />} />
  );
}
