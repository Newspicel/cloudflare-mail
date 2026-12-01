// @vitest-environment jsdom
import type { ThreadDto } from "@cfmail/shared";
import type { HubEvent } from "@cfmail/shared/events";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createThreadChangeCoalescer } from "./invalidate.ts";
import { keys } from "./query-keys.ts";
import { connectStream, handleHubEvent } from "./sse.ts";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = FakeEventSource.CONNECTING;
  private handlers = new Map<string, ((e: { data?: string }) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, fn: (e: { data?: string }) => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  fire(type: string, data?: string) {
    if (type === "open") this.readyState = FakeEventSource.OPEN;
    for (const fn of this.handlers.get(type) ?? []) fn({ data });
  }
  send(evt: HubEvent) {
    this.fire(evt.type, JSON.stringify(evt));
  }
}

const current = () => FakeEventSource.all.at(-1)!;

const thread = (id: string, unreadCount = 0) =>
  ({
    id,
    mailboxId: "mb1",
    msgCount: 1,
    unreadCount,
    lastMsgAt: "2026-01-01T00:00:00Z",
  }) as ThreadDto;

function harness() {
  const qc = new QueryClient();
  qc.setQueryData(keys.threads("mb1", "inbox"), {
    pages: [{ threads: [thread("t0"), thread("t1", 1)], nextCursor: null }],
  });
  qc.setQueryData(keys.mailboxes(), {
    mailboxes: [{ id: "mb1", address: "me@ours.com", displayName: "Me", unread: 1 }],
  });
  const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue(undefined);
  const invalidated = () =>
    invalidate.mock.calls.map((c) => (c[0] as { queryKey: readonly unknown[] }).queryKey);
  const coalescer = createThreadChangeCoalescer(qc, 1500);
  const navigate = vi.fn();
  const handle = (evt: HubEvent) => handleHubEvent(qc, evt, coalescer, navigate);
  const inbox = () =>
    qc.getQueryData<{ pages: { threads: ThreadDto[] }[] }>(keys.threads("mb1", "inbox"))!.pages[0]!
      .threads;
  const unread = () =>
    qc.getQueryData<{ mailboxes: { unread: number }[] }>(keys.mailboxes())!.mailboxes[0]!.unread;
  return { qc, invalidate, invalidated, handle, navigate, inbox, unread };
}

beforeEach(() => {
  vi.useFakeTimers();
  toast.mockClear();
  toast.error.mockClear();
  window.history.replaceState(null, "", "/app/settings");
});
afterEach(() => vi.useRealTimers());

describe("handleHubEvent", () => {
  it("new mail jumps to the top, bumps the badge, toasts, then refetches once", () => {
    const h = harness();
    h.handle({ type: "new_message", mailboxId: "mb1", messageId: "m", threadId: "t1" });
    expect(h.inbox().map((t) => [t.id, t.unreadCount, t.msgCount])).toEqual([
      ["t1", 2, 2],
      ["t0", 0, 1],
    ]);
    expect(h.unread()).toBe(2);
    expect(toast).toHaveBeenCalledWith("New message in Me", expect.anything());
    expect(h.invalidate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).toEqual([
      keys.threadsRoot("mb1"),
      keys.threadsRoot("all"),
      keys.thread("t1"),
      keys.mailboxes(),
      keys.folders(),
      keys.folderThreadsRoot(),
    ]);
  });

  it("quiet mail (spam, rule-read) only refetches", () => {
    const h = harness();
    h.handle({
      type: "new_message",
      mailboxId: "mb1",
      messageId: "m",
      threadId: "t1",
      notify: false,
    });
    expect(h.inbox()[0]!.id).toBe("t0");
    expect(h.unread()).toBe(1);
    expect(toast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).toContainEqual(keys.threadsRoot("mb1"));
  });

  it("does not toast mail for the mailbox on screen, or for an All view that lists it", () => {
    const h = harness();
    window.history.replaceState(null, "", "/app/m/mb1");
    h.handle({ type: "new_message", mailboxId: "mb1", messageId: "m", threadId: "t1" });
    window.history.replaceState(null, "", "/app/m/all/t/x");
    h.handle({ type: "new_message", mailboxId: "mb1", messageId: "m", threadId: "t0" });
    expect(toast).not.toHaveBeenCalled();
  });

  it("the toast for new mail opens its thread", () => {
    const h = harness();
    h.handle({ type: "new_message", mailboxId: "mb1", messageId: "m", threadId: "t1" });
    const opts = toast.mock.calls[0]![1] as { action: { onClick: () => void } };
    opts.action.onClick();
    expect(h.navigate).toHaveBeenCalledWith({ mailboxId: "mb1", threadId: "t1" });
  });

  it("a sent message bumps the thread without unread and refreshes drafts at once", () => {
    const h = harness();
    h.handle({ type: "message_sent", mailboxId: "mb1", messageId: "m", threadId: "t1" });
    expect(h.inbox()[0]).toMatchObject({ id: "t1", unreadCount: 1, msgCount: 2 });
    expect(h.invalidated()).toEqual([keys.drafts("mb1"), keys.drafts("all")]);
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).not.toContainEqual(keys.mailboxes());
    expect(h.invalidated()).toContainEqual(keys.folders());
  });

  it("a peer's read mirrors into the cached row", () => {
    const h = harness();
    h.handle({ type: "thread_read", mailboxId: "mb1", threadId: "t1", read: true });
    expect(h.inbox()[1]!.unreadCount).toBe(0);
    h.handle({ type: "thread_read", mailboxId: "mb1", threadId: "t0", read: false });
    expect(h.inbox()[0]!.unreadCount).toBe(1);
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).toContainEqual(keys.thread("t0"));
    expect(h.invalidated()).toContainEqual(keys.thread("t1"));
  });

  it("a whole-mailbox change refreshes the open thread now and the lists after the window", () => {
    for (const type of ["mailbox_read", "mailbox_changed"] as const) {
      const h = harness();
      h.handle({ type, mailboxId: "mb1" });
      expect(h.invalidated()).toEqual([["thread"]]);
      vi.advanceTimersByTime(1500);
      expect(h.invalidated()).toContainEqual(keys.mailboxes());
    }
  });

  it("thread_updated refreshes the lists, counts and the thread", () => {
    const h = harness();
    h.handle({ type: "thread_updated", mailboxId: "mb1", threadId: "t0" });
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).toContainEqual(keys.thread("t0"));
    expect(h.invalidated()).toContainEqual(keys.mailboxes());
  });

  it("an expired mailbox refreshes the mailbox list only", () => {
    const h = harness();
    h.handle({ type: "mailbox_expired", mailboxId: "mb1" });
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).toEqual([keys.mailboxes()]);
  });

  it("a failed scheduled send refreshes drafts and says why", () => {
    const h = harness();
    h.handle({ type: "scheduled_send_failed", mailboxId: "mb1", draftId: "d", error: "boom" });
    expect(h.invalidated()).toEqual([
      keys.drafts("mb1"),
      keys.drafts("all"),
      keys.folderCounts("mb1"),
    ]);
    expect(toast.error).toHaveBeenCalledWith("Scheduled send failed: boom");
  });

  it("a fired reminder refreshes the bell and offers the thread", () => {
    const h = harness();
    h.handle({
      type: "reminder_fired",
      reminderId: "r",
      mailboxId: "mb1",
      threadId: "t0",
      subject: "",
      note: "call back",
    });
    expect(h.invalidated()).toEqual([keys.reminders()]);
    const [title, opts] = toast.mock.calls[0] as [
      string,
      { description: string; action: { onClick: () => void } },
    ];
    expect(title).toBe("Reminder");
    expect(opts.description).toBe("call back");
    opts.action.onClick();
    expect(h.navigate).toHaveBeenCalledWith({ mailboxId: "mb1", threadId: "t0" });
  });

  it("a ping changes nothing", () => {
    const h = harness();
    h.handle({ type: "ping", ts: 1 });
    vi.advanceTimersByTime(1500);
    expect(h.invalidate).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("connectStream", () => {
  beforeEach(() => {
    FakeEventSource.all = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ user: { id: "u" } })),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("dispatches events and ignores a malformed one", () => {
    const h = harness();
    const stop = connectStream(h.qc);
    current().fire("open");
    current().fire("new_message", "{not json");
    current().send({ type: "thread_read", mailboxId: "mb1", threadId: "t1", read: true });
    expect(h.inbox()[1]!.unreadCount).toBe(0);
    stop();
  });

  it("refetches everything once after a reconnect, never on the first open", () => {
    const h = harness();
    const stop = connectStream(h.qc);
    current().fire("open");
    vi.advanceTimersByTime(5000);
    expect(h.invalidate).not.toHaveBeenCalled();

    current().fire("error");
    current().fire("open");
    current().fire("error");
    current().fire("open");
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).toEqual([
      ["threads"],
      ["thread"],
      keys.mailboxes(),
      keys.folders(),
      keys.folderThreadsRoot(),
      ["drafts"],
      keys.reminders(),
    ]);
    stop();
  });

  it("reopens a stream that went silent while the tab stayed visible", () => {
    const h = harness();
    const stop = connectStream(h.qc);
    const first = current();
    first.fire("open");
    vi.advanceTimersByTime(45_000);
    first.send({ type: "ping", ts: 1 });
    vi.advanceTimersByTime(45_000);
    expect(FakeEventSource.all).toHaveLength(1);

    vi.advanceTimersByTime(30_000);
    expect(first.readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.all).toHaveLength(2);
    current().fire("open");
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).toContainEqual(["threads"]);
    stop();
  });

  it("reopens at once, without an error, when the server ends the stream on purpose", () => {
    const h = harness();
    const stop = connectStream(h.qc);
    const first = current();
    first.fire("open");
    first.fire("reconnect", "{}");
    expect(first.readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.all).toHaveLength(2);
    expect(fetch).not.toHaveBeenCalled();
    current().fire("open");
    vi.advanceTimersByTime(1500);
    expect(h.invalidated()).toContainEqual(["threads"]);
    stop();
  });

  it("reconnects a stream the browser gave up on", () => {
    const h = harness();
    const stop = connectStream(h.qc);
    current().fire("open");
    current().fire("error");
    current().close();
    vi.advanceTimersByTime(30_000);
    expect(FakeEventSource.all).toHaveLength(2);
    stop();
  });

  it("stops for good when disposed", () => {
    const h = harness();
    const stop = connectStream(h.qc);
    current().fire("open");
    stop();
    expect(current().readyState).toBe(FakeEventSource.CLOSED);
    vi.advanceTimersByTime(600_000);
    expect(FakeEventSource.all).toHaveLength(1);
  });
});
