import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { fieldClass, Section } from "@/components/settings-ui.tsx";
import { Button } from "@/components/ui/button.tsx";
import { LabeledField as Field } from "@/components/ui/field.tsx";
import { Progress } from "@/components/ui/progress.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { cn } from "@/lib/cn.ts";
import { type ImportProgress, runImport } from "@/lib/import.ts";
import type { MailboxSummary } from "@/lib/queries.ts";
import { keys } from "@/lib/query-keys.ts";

/**
 * Bulk-import exported mail (.eml/.mbox/.zip, incl. a Proton Mail export) into a
 * chosen mailbox. Extraction runs in the browser; each message is POSTed
 * individually so large archives never hit a Worker body/time limit. Mail is
 * deduped by Message-ID (re-running is safe) and marked read unless an export's
 * metadata says otherwise.
 */
export function MailboxImportSection({
  mailboxes,
}: {
  mailboxes: Pick<MailboxSummary, "id" | "address" | "displayName">[];
}) {
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const [mailboxId, setMailboxId] = useState(mailboxes[0]?.id ?? "");
  const [files, setFiles] = useState<File[]>([]);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [running, setRunning] = useState(false);

  // Keep the selection valid if the mailbox list changes underneath us.
  const selectedId = mailboxes.some((m) => m.id === mailboxId)
    ? mailboxId
    : (mailboxes[0]?.id ?? "");

  // `webkitdirectory` has no JSX typing; set it on the DOM node directly. With it
  // the picker selects a whole folder, and the browser reads each message lazily
  // — so a large Proton export imports without zipping or buffering it all.
  useEffect(() => {
    if (folderRef.current) folderRef.current.webkitdirectory = true;
  }, []);

  async function start() {
    if (!files.length || running || !selectedId) return;
    setRunning(true);
    setProgress(null);
    try {
      const result = await runImport(selectedId, files, setProgress);
      const imported = result.done - result.duplicate - result.skipped - result.failed;
      const extra = [
        result.duplicate ? `${result.duplicate} duplicate` : "",
        result.skipped ? `${result.skipped} empty` : "",
        result.failed ? `${result.failed} failed` : "",
      ]
        .filter(Boolean)
        .join(", ");
      if (result.failed) {
        toast.warning(
          `Imported ${imported} message${imported === 1 ? "" : "s"}${extra ? ` (${extra})` : ""}. Import again to retry the failed ones — duplicates are skipped.`,
        );
      } else {
        toast.success(
          `Imported ${imported} message${imported === 1 ? "" : "s"}${extra ? ` (${extra})` : ""}`,
        );
      }
      qc.invalidateQueries({ queryKey: keys.threadsRoot(selectedId) });
      qc.invalidateQueries({ queryKey: keys.mailboxes() });
      qc.invalidateQueries({ queryKey: keys.folders() });
      // Keep the selection on failures so the user can re-run to retry just the
      // failed messages (re-import is deduped, so successes are skipped fast).
      if (!result.failed) {
        setFiles([]);
        if (inputRef.current) inputRef.current.value = "";
        if (folderRef.current) folderRef.current.value = "";
      }
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Import failed");
    } finally {
      setRunning(false);
    }
  }

  const pct = progress?.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <Section
      title="Import mail"
      description="Upload exported messages — .eml, .mbox, or a .zip. For a large export (e.g. Proton Mail), select its folder instead of zipping it."
      footer={
        <Button
          variant="primary"
          disabled={!files.length || running || !selectedId}
          onClick={start}
        >
          {running
            ? "Importing…"
            : files.length
              ? `Import ${files.length} file${files.length === 1 ? "" : "s"}`
              : "Import"}
        </Button>
      }
      contentClassName="space-y-3"
    >
      <Field label="Import into">
        <Select
          items={mailboxes.map((m) => ({
            value: m.id,
            label: m.displayName ? `${m.displayName} (${m.address})` : m.address,
          }))}
          value={selectedId}
          disabled={running}
          onValueChange={(v) => setMailboxId(v as string)}
        >
          <SelectTrigger aria-label="Import into">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {mailboxes.map((m) => (
              <SelectItem key={m.id} value={m.id}>
                {m.displayName ? `${m.displayName} (${m.address})` : m.address}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <input
        ref={inputRef}
        type="file"
        aria-label="Choose files to import"
        accept=".eml,.mbox,.zip,.json,message/rfc822"
        multiple
        disabled={running}
        onChange={(e) => {
          setFiles(Array.from(e.target.files ?? []));
          if (folderRef.current) folderRef.current.value = "";
        }}
        className={cn(
          fieldClass,
          "cursor-pointer py-1.5 file:mr-3 file:cursor-pointer file:rounded file:border-0 file:bg-muted file:px-2 file:py-1 file:text-foreground",
        )}
      />
      <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
        <span>or</span>
        <Button
          variant="secondary"
          size="sm"
          disabled={running}
          onClick={() => folderRef.current?.click()}
        >
          Select folder
        </Button>
        <input
          ref={folderRef}
          type="file"
          aria-label="Choose a folder to import"
          hidden
          disabled={running}
          onChange={(e) => {
            setFiles(Array.from(e.target.files ?? []));
            if (inputRef.current) inputRef.current.value = "";
          }}
        />
        {files.length > 0 && (
          <span>
            {files.length} file{files.length === 1 ? "" : "s"} selected
          </span>
        )}
      </div>
      {running && progress && (
        <div className="grid gap-1.5">
          <Progress value={pct} />
          <span className="text-[12px] text-muted-foreground">
            {progress.done} / {progress.total} processed
            {progress.duplicate ? ` · ${progress.duplicate} duplicate` : ""}
            {progress.skipped ? ` · ${progress.skipped} empty` : ""}
            {progress.retried ? ` · ${progress.retried} retried` : ""}
            {progress.failed ? ` · ${progress.failed} failed` : ""}
          </span>
        </div>
      )}
    </Section>
  );
}
