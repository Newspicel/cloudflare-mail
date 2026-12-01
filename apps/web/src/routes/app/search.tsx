import type { SearchFilters } from "@cfmail/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowDownToLine,
  ArrowUpDown,
  ArrowUpFromLine,
  Inbox,
  Mails,
  Paperclip,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AdvancedPanel, MailboxScope, Segmented } from "@/components/search/search-filters.tsx";
import { Results } from "@/components/search/search-results.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import {
  hasSearchCriteria,
  mailboxesQuery,
  type SearchFilterInput,
  searchQuery,
} from "@/lib/queries.ts";
import {
  buildChips,
  cleanSearchParams,
  MAX_RESULTS,
  parseMailboxIds,
  type SearchParams,
  searchableMailboxes,
} from "@/lib/search-params.ts";

const FOLDERS: {
  value: NonNullable<SearchFilters["folder"]>;
  label: string;
  icon: typeof Inbox;
}[] = [
  { value: "any", label: "All folders", icon: Mails },
  { value: "inbox", label: "Inbox", icon: Inbox },
  { value: "sent", label: "Sent", icon: ArrowUpFromLine },
  { value: "marked", label: "Marked", icon: Star },
  { value: "spam", label: "Spam", icon: ShieldAlert },
  { value: "trash", label: "Trash", icon: Trash2 },
];

const SORTS: { value: NonNullable<SearchFilters["sort"]>; label: string }[] = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "relevance", label: "Best match" },
];

const PAGE_SIZE = 25;

export const Route = createFileRoute("/app/search")({
  validateSearch: (search: Record<string, unknown>): SearchParams => cleanSearchParams(search),
  component: SearchPage,
});

function sansLimit(key: readonly unknown[]): string {
  const p = new URLSearchParams(String(key[1]));
  p.delete("limit");
  return p.toString();
}

function SearchPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { data: mailboxesData } = useQuery(mailboxesQuery);

  // Inputs are driven by local state for snappiness; committed to the URL on a
  // debounce. `lastWritten` lets us tell our own writes from external nav (back
  // button) so we can resync without a feedback loop.
  // eslint-disable-next-line react-doctor/no-event-handler -- editable draft mirrors URL filters for snappy typing; committed to the URL on a debounce.
  const [form, setForm] = useState<SearchParams>(search);
  const lastWritten = useRef<string | undefined>(undefined);
  if (lastWritten.current === undefined) lastWritten.current = JSON.stringify(search);
  // eslint-disable-next-line react-doctor/no-event-handler -- paging window; reset alongside form on filter changes.
  const [limit, setLimit] = useState(PAGE_SIZE);
  const queryRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    queryRef.current?.focus();
  }, []);

  // Resync the draft on external nav (back/forward) — but not on our own URL
  // writes, which lastWritten dedupes. Intentional prop→state sync.
  useEffect(() => {
    const key = JSON.stringify(search);
    if (key !== lastWritten.current) {
      lastWritten.current = key;
      // eslint-disable-next-line react-doctor/no-derived-state -- external URL change must override the local draft.
      setForm(search);
    }
  }, [search]);

  useEffect(() => {
    const next = cleanSearchParams({ ...form });
    const key = JSON.stringify(next);
    if (key === lastWritten.current) return;
    const handle = setTimeout(() => {
      lastWritten.current = key;
      navigate({ search: next, replace: true });
    }, 300);
    return () => clearTimeout(handle);
  }, [form, navigate]);

  // Query off the debounced URL `search` (not the live `form`) so requests fire
  // after the 300ms settle, not on every keystroke.
  const filters: SearchFilterInput = { ...search, limit };
  const opts = searchQuery(filters);
  // Load more only raises the limit: keep the shown rows while the longer page
  // loads, but never carry hits over to different criteria.
  // eslint-disable-next-line react-doctor/query-destructure-result -- passed whole to <Results> which needs the full UseQueryResult.
  const query = useQuery({
    ...opts,
    placeholderData: (prev, prevQuery) =>
      prevQuery && sansLimit(prevQuery.queryKey) === sansLimit(opts.queryKey) ? prev : undefined,
  });
  const results = query.data?.results ?? [];

  function set<K extends keyof SearchParams>(key: K, value: SearchParams[K]) {
    setLimit(PAGE_SIZE);
    setForm((prev) => {
      const next = { ...prev };
      if (value === undefined || value === "" || value === false) delete next[key];
      else next[key] = value;
      return next;
    });
  }

  const activeChips = buildChips(form, mailboxesData?.mailboxes);
  const filterCount = activeChips.length;

  const mailboxList = searchableMailboxes(mailboxesData?.mailboxes ?? []);
  const selectedMailboxIds = parseMailboxIds(form.mailboxId);

  function setMailboxIds(ids: string[]) {
    // Keep the URL value in the same order the mailboxes are listed.
    const ordered = mailboxList.flatMap((m) => (ids.includes(m.id) ? [m.id] : []));
    set("mailboxId", ordered.length ? ordered.join(",") : undefined);
  }

  function toggleMailbox(id: string, on: boolean) {
    const next = new Set(selectedMailboxIds);
    if (on) next.add(id);
    else next.delete(id);
    setMailboxIds([...next]);
  }

  const scopeText =
    selectedMailboxIds.length === 0
      ? "across all mailboxes"
      : selectedMailboxIds.length === 1
        ? "in 1 mailbox"
        : `across ${selectedMailboxIds.length} mailboxes`;

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Search header */}
      <div className="shrink-0 border-b bg-card px-4 py-3">
        <div className="mx-auto flex max-w-3xl items-center gap-2">
          <div className="flex flex-1 items-center gap-2 rounded-full border bg-muted/60 px-4 py-2 text-[14px] transition focus-within:border-ring focus-within:bg-card focus-within:ring-2 focus-within:ring-ring/30">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input
              ref={queryRef}
              value={form.q ?? ""}
              onChange={(e) => set("q", e.target.value)}
              placeholder="Search all mail…"
              className="w-full bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
              aria-label="Search query"
            />
            {form.q && (
              <button
                type="button"
                onClick={() => set("q", undefined)}
                className="shrink-0 rounded-full p-0.5 text-muted-foreground hover:text-foreground"
                aria-label="Clear query"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <Popover>
            <PopoverTrigger
              render={
                <Button variant="outline" className="gap-1.5">
                  <SlidersHorizontal />
                  Filters
                  {filterCount > 0 && (
                    <Badge variant="primary" className="px-1.5">
                      {filterCount}
                    </Badge>
                  )}
                </Button>
              }
            />
            <PopoverContent align="end" className="w-[22rem] p-3">
              <AdvancedPanel form={form} set={set} />
            </PopoverContent>
          </Popover>
        </div>

        {/* Quick filter row */}
        <div className="mx-auto mt-2.5 flex max-w-3xl flex-wrap items-center gap-2">
          <Select
            items={FOLDERS}
            value={form.folder ?? "any"}
            onValueChange={(v) =>
              set("folder", v === "any" ? undefined : (v as SearchParams["folder"]))
            }
          >
            <SelectTrigger aria-label="Folder" className="h-7 w-auto gap-1.5 text-[12px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FOLDERS.map((f) => (
                <SelectItem key={f.value} value={f.value}>
                  {f.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Segmented
            value={form.direction ?? "any"}
            onChange={(v) => set("direction", v === "any" ? undefined : (v as "in" | "out"))}
            options={[
              { value: "any", label: "Any", icon: Mails },
              { value: "in", label: "Received", icon: ArrowDownToLine },
              { value: "out", label: "Sent", icon: ArrowUpFromLine },
            ]}
          />

          <div className="flex h-7 items-center gap-1.5 rounded-md border bg-card px-2.5 text-[12px] text-muted-foreground shadow-sm">
            <Paperclip className="h-3.5 w-3.5" />
            Attachments
            <Switch
              checked={form.hasAttachment ?? false}
              onCheckedChange={(v) => set("hasAttachment", v || undefined)}
              className="ml-1"
              aria-label="Has attachments"
            />
          </div>

          <div className="flex items-center gap-2 sm:ml-auto">
            <Select
              items={SORTS}
              value={form.sort ?? "newest"}
              onValueChange={(v) =>
                set("sort", v === "newest" ? undefined : (v as SearchParams["sort"]))
              }
            >
              <SelectTrigger aria-label="Sort results" className="h-7 w-auto gap-1.5 text-[12px]">
                <ArrowUpDown className="h-3.5 w-3.5 text-muted-foreground" />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SORTS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <MailboxScope
              mailboxes={mailboxList}
              selected={selectedMailboxIds}
              onToggle={toggleMailbox}
              onClear={() => setMailboxIds([])}
            />
          </div>
        </div>

        {/* Active filter chips */}
        {activeChips.length > 0 && (
          <div className="mx-auto mt-2.5 flex max-w-3xl flex-wrap items-center gap-1.5">
            {activeChips.map((chip) => (
              <button
                key={chip.mailboxId ?? chip.key}
                type="button"
                onClick={() =>
                  chip.mailboxId ? toggleMailbox(chip.mailboxId, false) : set(chip.key, undefined)
                }
                className="group"
                aria-label={`Remove ${chip.label}`}
              >
                <Badge
                  variant="outline"
                  className="gap-1 pr-1 transition-colors group-hover:border-foreground/30"
                >
                  {chip.label}
                  <X className="h-3 w-3 opacity-60 group-hover:opacity-100" />
                </Badge>
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                setLimit(PAGE_SIZE);
                setForm({});
              }}
              className="ml-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              Clear all
            </button>
          </div>
        )}
      </div>

      {/* Results */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl">
          <Results
            query={query}
            results={results}
            active={hasSearchCriteria(filters)}
            scopeText={scopeText}
            hasMore={query.data?.hasMore ?? false}
            shownLimit={limit}
            atCap={limit >= MAX_RESULTS}
            onLoadMore={() => setLimit((l) => Math.min(l + PAGE_SIZE, MAX_RESULTS))}
          />
        </div>
      </div>
    </div>
  );
}
