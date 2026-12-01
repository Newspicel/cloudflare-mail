import { useMutation } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { type AdminMailbox, KindBadge, Select } from "@/components/admin/shared.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useConfirmHelpers } from "@/components/ui/confirm.tsx";
import { rpc, unwrap } from "@/lib/api.ts";
import type { Redirect } from "./entries.ts";

export function RedirectRow({
  redirect: rd,
  allMailboxes,
  invalidate,
}: {
  redirect: Redirect;
  allMailboxes: AdminMailbox[];
  invalidate: () => void;
}) {
  const [migrateOpen, setMigrateOpen] = useState(false);
  const [target, setTarget] = useState(() => rd.targetMailboxId);
  const { confirmDelete } = useConfirmHelpers();

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in injected invalidate
  const migrate = useMutation({
    mutationFn: () =>
      unwrap(
        rpc.admin.redirects[":id"].$patch({
          param: { id: rd.id },
          json: { targetMailboxId: target },
        }),
      ),
    onSuccess: () => {
      setMigrateOpen(false);
      invalidate();
      toast.success("Redirect re-pointed");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- invalidation runs in injected invalidate
  const remove = useMutation({
    mutationFn: () => unwrap(rpc.admin.redirects[":id"].$delete({ param: { id: rd.id } })),
    onSuccess: () => {
      invalidate();
      toast.success("Redirect removed");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  const targets = allMailboxes.filter((m) => m.type !== "temp" && m.type !== "service");

  return (
    <li className="px-3 py-2.5 text-[13px]">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium">{rd.address}</span>
            <KindBadge kind="redirect" />
          </div>
          <div className="flex items-center gap-1 truncate text-[11px] text-muted-foreground">
            <ArrowRight className="h-3 w-3 shrink-0" />
            {rd.targetAddress}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setTarget(rd.targetMailboxId);
              setMigrateOpen((v) => !v);
            }}
          >
            Migrate
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={async () => {
              if (
                await confirmDelete(
                  `redirect ${rd.address}`,
                  "Mail to this address stops being forwarded.",
                )
              )
                remove.mutate();
            }}
          >
            Remove
          </Button>
        </div>
      </div>

      {migrateOpen && (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 p-3">
          <span className="text-[11px] text-muted-foreground">New target</span>
          <Select
            value={target}
            onValueChange={setTarget}
            className="flex-1"
            ariaLabel="New target"
            options={targets.map((t) => ({ value: t.id, label: t.address }))}
          />
          <Button
            variant="primary"
            onClick={() => migrate.mutate()}
            disabled={target === rd.targetMailboxId || migrate.isPending}
          >
            Migrate
          </Button>
        </div>
      )}
    </li>
  );
}
