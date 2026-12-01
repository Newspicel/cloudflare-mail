import type { SearchFilters } from "@cfmail/shared";
import { ChevronsUpDown, Inbox } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { LabeledField as Field } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { ToggleGroup, ToggleItem } from "@/components/ui/toggle-group.tsx";
import { cn } from "@/lib/cn.ts";
import type { SearchParams } from "@/lib/search-params.ts";

const SEARCH_IN: { value: NonNullable<SearchFilters["searchIn"]>; label: string }[] = [
  { value: "all", label: "Everything" },
  { value: "subject", label: "Subject" },
  { value: "from", label: "People" },
  { value: "body", label: "Body" },
];

export type SetFn = <K extends keyof SearchParams>(key: K, value: SearchParams[K]) => void;

export function AdvancedPanel({ form, set }: { form: SearchParams; set: SetFn }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[12px] font-medium text-foreground">Advanced filters</div>
      <Field label="Search in">
        <Select
          items={SEARCH_IN}
          value={form.searchIn ?? "all"}
          onValueChange={(v) =>
            set("searchIn", v === "all" ? undefined : (v as SearchParams["searchIn"]))
          }
        >
          <SelectTrigger aria-label="Search in">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SEARCH_IN.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-2.5">
        <Field label="From">
          <Input
            value={form.from ?? ""}
            onChange={(e) => set("from", e.target.value)}
            placeholder="name or email"
          />
        </Field>
        <Field label="To">
          <Input
            value={form.to ?? ""}
            onChange={(e) => set("to", e.target.value)}
            placeholder="recipient"
          />
        </Field>
        <Field label="Subject">
          <Input
            value={form.subject ?? ""}
            onChange={(e) => set("subject", e.target.value)}
            placeholder="words in subject"
          />
        </Field>
        <Field label="Exclude">
          <Input
            value={form.exclude ?? ""}
            onChange={(e) => set("exclude", e.target.value)}
            placeholder="words to omit"
          />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <Field label="After">
          <Input
            type="date"
            value={form.after ?? ""}
            onChange={(e) => set("after", e.target.value || undefined)}
          />
        </Field>
        <Field label="Before">
          <Input
            type="date"
            value={form.before ?? ""}
            onChange={(e) => set("before", e.target.value || undefined)}
          />
        </Field>
      </div>
      <Separator />
      <p className="text-[11px] text-muted-foreground">
        Tip: prefix a word with <code className="rounded bg-muted px-1">-</code> in the search box
        to exclude it.
      </p>
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string; icon: typeof Inbox }[];
}) {
  return (
    <ToggleGroup value={value} onValueChange={onChange} className="h-7 bg-card">
      {options.map((o) => (
        <ToggleItem key={o.value} value={o.value} variant="accent" className="px-2 py-0.5">
          <o.icon />
          {o.label}
        </ToggleItem>
      ))}
    </ToggleGroup>
  );
}

export function MailboxScope({
  className,
  mailboxes,
  selected,
  onToggle,
  onClear,
}: {
  className?: string;
  mailboxes: { id: string; address: string; displayName?: string | null }[];
  selected: string[];
  onToggle: (id: string, on: boolean) => void;
  onClear: () => void;
}) {
  const count = selected.length;
  const label =
    count === 0
      ? "All mailboxes"
      : count === 1
        ? (mailboxes.find((m) => m.id === selected[0])?.address ?? "1 mailbox")
        : `${count} mailboxes`;

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label="Filter by mailbox"
            className={cn(
              "flex h-7 min-w-0 max-w-[14rem] items-center gap-1.5 rounded-md border bg-card px-2.5 text-[12px] shadow-sm transition-colors hover:bg-accent/60",
              count > 0 ? "text-foreground" : "text-muted-foreground",
              className,
            )}
          >
            <Inbox className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{label}</span>
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
        }
      />
      <PopoverContent align="end" className="w-[16rem] max-w-[calc(100vw-2rem)] p-1.5">
        <div className="px-2 py-1.5 text-[11px] font-medium text-muted-foreground">Mailboxes</div>
        <div className="max-h-64 overflow-y-auto">
          <button
            type="button"
            onClick={onClear}
            className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-accent"
          >
            <Checkbox checked={count === 0} tabIndex={-1} className="pointer-events-none" />
            <span className="truncate">All mailboxes</span>
          </button>
          {mailboxes.map((m) => {
            const on = selected.includes(m.id);
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => onToggle(m.id, !on)}
                className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-accent"
              >
                <Checkbox checked={on} tabIndex={-1} className="pointer-events-none" />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{m.address}</span>
                  {m.displayName && (
                    <span className="truncate text-[11px] text-muted-foreground">
                      {m.displayName}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
