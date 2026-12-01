import type { SearchResultDto, SearchResultsDto } from "@cfmail/shared";
import { Flag, hasFlag } from "@cfmail/shared/flags";
import type { UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Paperclip, Search, SearchX } from "lucide-react";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState, ThreadListSkeleton } from "@/components/ui.tsx";
import { cn } from "@/lib/cn.ts";
import { useDateTimeFmt } from "@/lib/prefs.ts";
import { searchHitView } from "@/lib/queries.ts";
import { MAX_RESULTS } from "@/lib/search-params.ts";
import { type DateTimeFmt, formatStamp } from "@/lib/time.ts";

export function Results({
  query,
  results,
  active,
  scopeText,
  hasMore,
  shownLimit,
  atCap,
  onLoadMore,
}: {
  query: UseQueryResult<SearchResultsDto>;
  results: SearchResultDto[];
  active: boolean;
  scopeText: string;
  hasMore: boolean;
  shownLimit: number;
  atCap: boolean;
  onLoadMore: () => void;
}) {
  if (!active) {
    return (
      <EmptyState
        icon={Search}
        title="Search your mail"
        hint="Find messages by sender, recipient, subject, or anything in the body. Use the filters to narrow by folder, date, or attachments."
        className="mt-16"
      />
    );
  }
  if (query.isLoading) return <ThreadListSkeleton />;
  if (query.isError) {
    return (
      <EmptyState
        icon={SearchX}
        title="Search failed"
        hint="Something went wrong. Try again."
        action={
          <Button variant="outline" size="sm" onClick={() => query.refetch()}>
            Retry
          </Button>
        }
        className="mt-16"
      />
    );
  }
  if (results.length === 0) {
    return (
      <EmptyState
        icon={SearchX}
        title="No matches"
        hint="Try broadening your filters or searching different terms."
        className="mt-16"
      />
    );
  }

  return (
    <div className="py-2">
      <div className="px-4 py-1 text-[11px] text-muted-foreground">
        {results.length}
        {hasMore ? "+" : ""} result{results.length === 1 ? "" : "s"} {scopeText}
      </div>
      <ul>
        {results.map((r) => (
          <ResultRow key={r.messageId} r={r} />
        ))}
      </ul>
      {hasMore && (results.length >= shownLimit || query.isPlaceholderData) && !atCap && (
        <div className="flex justify-center py-3">
          <Button variant="outline" size="sm" onClick={onLoadMore} disabled={query.isFetching}>
            {query.isFetching ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
      {hasMore && atCap && (
        <div className="py-3 text-center text-[11px] text-muted-foreground">
          Showing the first {MAX_RESULTS}. Refine your filters to narrow the results.
        </div>
      )}
    </div>
  );
}

// Who a hit is from, or for one this mailbox sent, who it went to.
export function resultParty(
  r: Pick<SearchResultDto, "direction" | "fromName" | "fromAddr" | "toAddrs">,
): string {
  if (r.direction === "in") return r.fromName || r.fromAddr;
  const to = r.toAddrs.map((a) => a.name || a.address).join(", ");
  return to ? `To ${to}` : "(no recipient)";
}

function ResultRow({ r }: { r: SearchResultDto }) {
  const fmt = useDateTimeFmt();
  const unread = !hasFlag(r.flags, Flag.SEEN);
  const who = resultParty(r);
  return (
    <li className="border-b last:border-b-0">
      <Link
        to="/app/m/$mailboxId/t/$threadId"
        params={{ mailboxId: r.mailboxId, threadId: r.threadId }}
        search={{ view: searchHitView(r), msg: r.messageId }}
        className="flex flex-col gap-0.5 px-4 py-2.5 text-[13px] hover:bg-muted/60"
      >
        <div className="flex items-center justify-between gap-2">
          <span className={cn("truncate", unread && "font-semibold")}>{who}</span>
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {formatWhen(r.receivedAt ?? r.sentAt, fmt)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "truncate text-[12px]",
              unread ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {r.subject || "(no subject)"}
          </span>
          {r.hasAttachments && <Paperclip className="h-3 w-3 shrink-0 text-muted-foreground" />}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[11px] text-muted-foreground">
            {r.snippet || r.fromAddr}
          </span>
          <span className="shrink-0 rounded border bg-muted px-1 text-[10px] text-muted-foreground">
            {r.mailboxAddress}
          </span>
        </div>
      </Link>
    </li>
  );
}

function formatWhen(iso: string | null, fmt: DateTimeFmt): string {
  return iso ? formatStamp(iso, fmt) : "";
}
