import { runsOnExistingMail } from "@cfmail/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { rpc, unwrap } from "@/lib/api.ts";
import { ALL_MAILBOXES, type RuleRow } from "@/lib/queries.ts";
import { keys } from "@/lib/query-keys.ts";
import { type RuleRunProgress, walkRule } from "@/lib/rule-run.ts";
import { ACTION_LABELS } from "./rule-editor.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Spinner } from "./ui/spinner.tsx";

export type RunnableRule = Pick<RuleRow, "id" | "name" | "actions">;

type State = {
  phase: "counting" | "ready" | "running" | "failed";
  error?: string;
} & RuleRunProgress;
const START: State = { phase: "counting", scanned: 0, matched: 0 };

const messages = (n: number) => `${n.toLocaleString()} message${n === 1 ? "" : "s"}`;

const walk = (
  ruleId: string,
  dryRun: boolean,
  onProgress: (p: RuleRunProgress) => void,
  signal: AbortSignal,
) =>
  walkRule(
    (cursor) =>
      unwrap(rpc.rules[":id"].run.$post({ param: { id: ruleId }, json: { dryRun, cursor } })),
    onProgress,
    signal,
  );

interface Props {
  mailboxId: string;
  rule: RunnableRule;
  onClose: () => void;
}

/** Counts what a rule matches in the mail already there, then applies it on confirmation. */
export function RuleRunDialog(props: Props) {
  const [attempt, setAttempt] = useState(0);
  return (
    <Dialog open onOpenChange={(next) => !next && props.onClose()}>
      <DialogContent>
        <RuleRun key={attempt} {...props} onRetry={() => setAttempt((n) => n + 1)} />
      </DialogContent>
    </Dialog>
  );
}

function RuleRun({ mailboxId, rule, onClose, onRetry }: Props & { onRetry: () => void }) {
  const qc = useQueryClient();
  const [state, setState] = useState<State>(START);
  const running = useRef<AbortController | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    walk(rule.id, true, (p) => setState({ phase: "counting", ...p }), abort.signal).then(
      (total) => {
        if (!abort.signal.aborted) setState({ phase: "ready", ...total });
      },
      (e: unknown) => {
        if (!abort.signal.aborted) setState({ ...START, phase: "failed", error: errorText(e) });
      },
    );
    return () => abort.abort();
  }, [rule.id]);

  // Closing the dialog, by any route, stops a run before its next batch.
  useEffect(() => () => running.current?.abort(), []);

  async function run() {
    const abort = new AbortController();
    running.current = abort;
    setState({ phase: "running", scanned: 0, matched: 0 });
    try {
      const total = await walk(
        rule.id,
        false,
        (p) => setState({ phase: "running", ...p }),
        abort.signal,
      );
      if (abort.signal.aborted) {
        toast.info(`Stopped. "${rule.name}" was applied to ${messages(total.matched)}.`);
      } else {
        toast.success(`"${rule.name}" applied to ${messages(total.matched)}`);
        onClose();
      }
    } catch (e: unknown) {
      if (abort.signal.aborted) toast.error(errorText(e));
      else setState((s) => ({ ...s, phase: "failed", error: errorText(e) }));
    } finally {
      for (const id of [mailboxId, ALL_MAILBOXES]) {
        qc.invalidateQueries({ queryKey: keys.threadsRoot(id) });
      }
      qc.invalidateQueries({ queryKey: keys.mailboxes() });
      qc.invalidateQueries({ queryKey: keys.folders() });
      qc.invalidateQueries({ queryKey: keys.threadLabelsRoot() });
      qc.invalidateQueries({ queryKey: keys.messageLabelsRoot() });
    }
  }

  const applied = rule.actions.filter(runsOnExistingMail);
  const skipped = rule.actions.filter((a) => !runsOnExistingMail(a) && a.type !== "stopProcessing");
  const wholeThread = applied.some((a) => a.type === "moveFolder" || a.type === "markSpam");
  const busy = state.phase === "counting" || state.phase === "running";

  return (
    <>
      <DialogHeader>
        <DialogTitle>Run on existing mail</DialogTitle>
        <DialogDescription>
          Apply “{rule.name}” to mail already in this mailbox. Spam and Trash are left alone.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-[13px]">
        <div className="flex items-center gap-2 font-medium" aria-live="polite">
          {busy && <Spinner className="size-3.5" />}
          {statusText(state)}
        </div>
        <div className="text-[12px] text-muted-foreground">{actionList(applied)}</div>
      </div>

      <div className="space-y-1 text-[12px] text-muted-foreground">
        {wholeThread && <p>Moving and marking as spam apply to the whole conversation.</p>}
        {skipped.length > 0 && <p>Skipped for existing mail: {actionList(skipped)}.</p>}
        <p>This can't be undone in one step.</p>
      </div>

      <DialogFooter>
        {state.phase === "running" ? (
          <Button variant="outline" onClick={onClose}>
            Stop
          </Button>
        ) : (
          <DialogClose render={<Button variant="outline">Cancel</Button>} />
        )}
        {state.phase === "failed" ? (
          <Button variant="primary" onClick={onRetry}>
            Try again
          </Button>
        ) : (
          <Button
            variant="primary"
            onClick={run}
            disabled={state.phase !== "ready" || state.matched === 0}
          >
            {state.phase === "running" ? "Running…" : "Run"}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

const actionList = (actions: RuleRow["actions"]) =>
  [...new Set(actions.map((a) => ACTION_LABELS[a.type]))].join(", ");

function statusText(s: State): string {
  switch (s.phase) {
    case "counting":
      return `Checking mail… ${messages(s.matched)} matched so far`;
    case "ready":
      return s.matched === 0
        ? `None of ${messages(s.scanned)} match`
        : `${s.matched.toLocaleString()} of ${messages(s.scanned)} match`;
    case "running":
      return `Applied to ${messages(s.matched)} so far`;
    case "failed":
      return s.error ?? "Something went wrong.";
  }
}
