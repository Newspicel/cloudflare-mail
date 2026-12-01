import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { MessageView } from "@/components/message-view.tsx";
import { ThreadList } from "@/components/thread-list.tsx";
import { MessageSkeleton } from "@/components/ui.tsx";
import { isReadOnly, mailboxesQuery, threadQuery } from "@/lib/queries.ts";
import { useThreadFeed } from "@/lib/use-feeds.ts";

export const Route = createFileRoute("/app/m/$mailboxId/t/$threadId")({
  // `msg` opens the thread at one message (a search hit) instead of the newest.
  validateSearch: (search: Record<string, unknown>): { msg?: string } =>
    typeof search.msg === "string" && search.msg ? { msg: search.msg } : {},
  loader: ({ params, context }) =>
    context.queryClient.ensureQueryData(threadQuery(params.threadId)),
  component: ThreadPage,
});

function ThreadPage() {
  const { mailboxId, threadId } = Route.useParams();
  const { view, unread, msg } = Route.useSearch();
  const feed = useThreadFeed(mailboxId, view, true, unread);
  const { data: threadData } = useQuery(threadQuery(threadId));
  const { data: mailboxesData } = useQuery(mailboxesQuery);
  const mailbox = mailboxesData?.mailboxes.find((m) => m.id === mailboxId);
  // On All the param is the sentinel; permissions belong to the thread's own mailbox.
  const threadMailbox = mailboxesData?.mailboxes.find((m) => m.id === threadData?.thread.mailboxId);

  return (
    <div className="flex h-full">
      <aside className="hidden w-[360px] shrink-0 border-r md:block">
        <ThreadList
          key={`${mailboxId}:${view}:${unread ? 1 : 0}`}
          mailboxId={mailboxId}
          view={view}
          unread={unread}
          threads={feed.items}
          loading={feed.loading}
          hasMore={feed.hasMore}
          loadingMore={feed.loadingMore}
          loadMore={feed.loadMore}
          selectedThreadId={threadId}
          expiresAt={mailbox?.expiresAt ?? null}
        />
      </aside>
      <section className="flex flex-1 flex-col overflow-hidden">
        {threadData ? (
          <MessageView
            key={`${threadId}:${msg ?? ""}`}
            thread={threadData.thread}
            focusMessageId={msg}
            messages={threadData.messages}
            view={view}
            unread={unread}
            readOnly={isReadOnly(threadMailbox)}
          />
        ) : (
          <MessageSkeleton />
        )}
      </section>
    </div>
  );
}
