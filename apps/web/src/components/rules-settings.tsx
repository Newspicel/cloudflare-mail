import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Copy, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { rpc, unwrap } from "@/lib/api.ts";
import { type MailboxSummary, type RuleRow, rulesQuery } from "@/lib/queries.ts";
import { keys } from "@/lib/query-keys.ts";
import { ACTION_LABELS, copyName, RuleEditor } from "./rule-editor.tsx";
import { Section } from "./settings-ui.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirmHelpers } from "./ui/confirm.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";
import { Switch } from "./ui/switch.tsx";

export function RulesSection({ mailboxes }: { mailboxes: MailboxSummary[] }) {
  const [mailboxId, setMailboxId] = useState(mailboxes[0]?.id ?? "");
  const selected = mailboxes.find((m) => m.id === mailboxId) ?? mailboxes[0];

  return (
    <Section
      id="rules"
      title="Rules"
      description="Automatically label, file, mark, or block incoming mail. Rules run top to bottom."
      action={
        mailboxes.length > 1 ? (
          <div className="w-48">
            <Select value={mailboxId} onValueChange={(v) => setMailboxId(v as string)}>
              <SelectTrigger aria-label="Mailbox">
                <SelectValue>
                  {(value) => {
                    const m = mailboxes.find((mb) => mb.id === value);
                    return m?.displayName ?? m?.address ?? "";
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {mailboxes.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.displayName ?? m.address}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : undefined
      }
    >
      {mailboxes.length === 0 ? (
        <div className="text-[13px] text-muted-foreground">No editable mailboxes yet.</div>
      ) : selected ? (
        <RulesList mailbox={selected} mailboxes={mailboxes} />
      ) : null}
    </Section>
  );
}

function RulesList({
  mailbox,
  mailboxes,
}: {
  mailbox: MailboxSummary;
  mailboxes: MailboxSummary[];
}) {
  const qc = useQueryClient();
  const { confirmDelete } = useConfirmHelpers();
  const mailboxId = mailbox.id;
  const { data } = useQuery(rulesQuery(mailboxId));
  const rules = data?.rules ?? [];
  const [editing, setEditing] = useState<RuleRow | null>(null);
  const [creating, setCreating] = useState(false);

  const invalidate = (id: string) => qc.invalidateQueries({ queryKey: keys.rules(id) });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- onSuccess refreshes the rules cache via invalidate()
  const update = useMutation({
    mutationFn: ({ id, ...body }: { id: string; priority?: number; enabled?: boolean }) =>
      unwrap(rpc.rules[":id"].$patch({ param: { id }, json: body })),
    onSuccess: () => invalidate(mailboxId),
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- onSuccess refreshes the rules cache via invalidate()
  const remove = useMutation({
    mutationFn: (id: string) => unwrap(rpc.rules[":id"].$delete({ param: { id } })),
    onSuccess: () => invalidate(mailboxId),
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- onSuccess refreshes the target mailbox's rules cache via invalidate()
  const clone = useMutation({
    mutationFn: async ({ rule, targetId }: { rule: RuleRow; targetId: string }) => {
      const { rules: taken } = await qc.fetchQuery({ ...rulesQuery(targetId), staleTime: 0 });
      const name = copyName(rule.name, new Set(taken.map((t) => t.name)));
      return unwrap(
        rpc.rules[":id"].clone.$post({
          param: { id: rule.id },
          json: { mailboxId: targetId, name },
        }),
      );
    },
    onSuccess: (res, vars) => {
      invalidate(vars.targetId);
      const dropped = [
        res.strippedLabels.length &&
          `labels not in the target mailbox (${res.strippedLabels.join(", ")})`,
        res.strippedFolder && "the move to another member's folder",
      ].filter(Boolean);
      if (dropped.length) toast.warning(`Cloned without ${dropped.join(" and ")}`);
      else toast.success("Rule cloned");
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  // Swap a rule's priority with its neighbour to reorder.
  const move = (index: number, dir: -1 | 1) => {
    const a = rules[index];
    const b = rules[index + dir];
    if (!a || !b) return;
    update.mutate({ id: a.id, priority: b.priority });
    update.mutate({ id: b.id, priority: a.priority });
  };

  async function onDelete(r: RuleRow) {
    if (await confirmDelete(`rule "${r.name}"`, "It stops running on new mail immediately.")) {
      remove.mutate(r.id);
    }
  }

  return (
    <>
      {rules.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-md border border-dashed px-5 py-8 text-center">
          <p className="text-[13px] text-muted-foreground">
            No rules yet. Add one to automate incoming mail.
          </p>
          <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
            <Plus className="size-3.5" /> Add rule
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[12px] text-muted-foreground">
              {rules.length} rule{rules.length === 1 ? "" : "s"}
            </span>
            <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
              <Plus className="size-3.5" /> Add rule
            </Button>
          </div>
          <ul className="divide-y overflow-hidden rounded-md border">
            {rules.map((r, i) => (
              <li
                key={r.id}
                className="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted/40"
              >
                <Switch
                  checked={r.enabled}
                  disabled={update.isPending}
                  onCheckedChange={(checked) => update.mutate({ id: r.id, enabled: checked })}
                  aria-label={`Enable ${r.name}`}
                />
                <div className="min-w-0 flex-1">
                  <div
                    className={
                      r.enabled
                        ? "truncate text-[13px] font-medium"
                        : "truncate text-[13px] font-medium text-muted-foreground"
                    }
                  >
                    {r.name}
                  </div>
                  <div className="truncate text-[12px] text-muted-foreground">{summarize(r)}</div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Move up"
                    disabled={i === 0 || update.isPending}
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Move down"
                    disabled={i === rules.length - 1 || update.isPending}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Edit ${r.name}`}
                    onClick={() => setEditing(r)}
                  >
                    <Pencil />
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      aria-label={`Clone ${r.name}`}
                      className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [&_svg]:size-3.5"
                    >
                      <Copy />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuLabel>Clone to…</DropdownMenuLabel>
                      <DropdownMenuItem
                        onClick={() => clone.mutate({ rule: r, targetId: mailboxId })}
                      >
                        This mailbox (duplicate)
                      </DropdownMenuItem>
                      {mailboxes.filter((m) => m.id !== mailboxId).length > 0 && (
                        <DropdownMenuSeparator />
                      )}
                      {mailboxes.flatMap((m) =>
                        m.id !== mailboxId
                          ? [
                              <DropdownMenuItem
                                key={m.id}
                                onClick={() => clone.mutate({ rule: r, targetId: m.id })}
                              >
                                {m.displayName ?? m.address}
                              </DropdownMenuItem>,
                            ]
                          : [],
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Delete ${r.name}`}
                    onClick={() => onDelete(r)}
                    className="hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(creating || editing) && (
        <RuleEditor
          mailboxId={mailboxId}
          rule={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          onSaved={() => invalidate(mailboxId)}
        />
      )}
    </>
  );
}

function summarize(r: RuleRow): string {
  const conds = r.conditions.length;
  const condText = `${conds} condition${conds === 1 ? "" : "s"} (${r.conditionMode})`;
  const acts = r.actions.map((a) => ACTION_LABELS[a.type]).join(", ");
  return `${condText} → ${acts || "no actions"}`;
}
