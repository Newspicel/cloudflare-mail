import type { MessageDto, ThreadDto } from "@cfmail/shared";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bumpMailboxUnread,
  bumpThreadToTop,
  createThreadChangeCoalescer,
  invalidateThreadChange,
  markListRead,
  patchMessageFlags,
  patchThreadsInLists,
  removeMessageFromThread,
  removeThreadsFromLists,
  restoreSnapshot,
  snapshotMailboxThreads,
} from "./invalidate.ts";
import { keys } from "./query-keys.ts";

function harness() {
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "invalidateQueries").mockResolvedValue(undefined);
  const invalidatedKeys = () =>
    spy.mock.calls.map((c) => (c[0] as { queryKey: readonly unknown[] }).queryKey);
  return { qc, spy, invalidatedKeys };
}

describe("invalidateThreadChange — scope semantics", () => {
  it("a bare mailbox change refreshes only that mailbox's thread root (plus the All view)", () => {
    const { qc, invalidatedKeys } = harness();
    invalidateThreadChange(qc, { mailboxId: "mb-1" });
    expect(invalidatedKeys()).toEqual([keys.threadsRoot("mb-1"), keys.threadsRoot("all")]);
  });

  it("threadId adds the open thread detail", () => {
    const { qc, invalidatedKeys } = harness();
    invalidateThreadChange(qc, { mailboxId: "mb-1", threadId: "t-1" });
    expect(invalidatedKeys()).toContainEqual(keys.thread("t-1"));
  });

  it("counts gates the mailbox badge refresh", () => {
    const { qc, invalidatedKeys } = harness();
    invalidateThreadChange(qc, { mailboxId: "mb-1" });
    expect(invalidatedKeys()).not.toContainEqual(keys.mailboxes());

    invalidateThreadChange(qc, { mailboxId: "mb-1", counts: true });
    expect(invalidatedKeys()).toContainEqual(keys.mailboxes());
  });

  it("folders gates the folder list + folder-threads refresh", () => {
    const { qc, invalidatedKeys } = harness();
    invalidateThreadChange(qc, { mailboxId: "mb-1" });
    expect(invalidatedKeys()).not.toContainEqual(keys.folders());
    expect(invalidatedKeys()).not.toContainEqual(keys.folderThreadsRoot());

    invalidateThreadChange(qc, { mailboxId: "mb-1", folders: true });
    expect(invalidatedKeys()).toContainEqual(keys.folders());
    expect(invalidatedKeys()).toContainEqual(keys.folderThreadsRoot());
  });

  it("a change made in the All view refreshes every mailbox's thread root", () => {
    const { qc, invalidatedKeys } = harness();
    invalidateThreadChange(qc, { mailboxId: "all" });
    expect(invalidatedKeys()).toEqual([["threads"]]);
  });

  it("an All-view change refreshes a cached per-mailbox list", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.threads("mb-1", "inbox"), { pages: [] });
    invalidateThreadChange(qc, { mailboxId: "all" });
    expect(qc.getQueryState(keys.threads("mb-1", "inbox"))?.isInvalidated).toBe(true);
  });
});

describe("createThreadChangeCoalescer — batching", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("merges a burst of pushes into one invalidation cycle with the union scope", () => {
    const { qc, spy, invalidatedKeys } = harness();
    const co = createThreadChangeCoalescer(qc, 1500);

    co.push({ mailboxId: "mb-1", threadId: "t-1" });
    co.push({ mailboxId: "mb-1", threadId: "t-2", counts: true });
    co.push({ mailboxId: "mb-2", folders: true });

    // Nothing fires inside the window.
    vi.advanceTimersByTime(1499);
    expect(spy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    const got = invalidatedKeys();
    // One cycle: each root exactly once, with the merged flags applied.
    expect(got).toContainEqual(keys.threadsRoot("mb-1"));
    expect(got).toContainEqual(keys.threadsRoot("mb-2"));
    expect(got).toContainEqual(keys.threadsRoot("all"));
    expect(got).toContainEqual(keys.thread("t-1"));
    expect(got).toContainEqual(keys.thread("t-2"));
    expect(got).toContainEqual(keys.mailboxes());
    expect(got).toContainEqual(keys.folders());
    expect(got).toContainEqual(keys.folderThreadsRoot());
    expect(got).toHaveLength(8);
  });

  it("a push after a flush opens a fresh window with a clean scope", () => {
    const { qc, spy, invalidatedKeys } = harness();
    const co = createThreadChangeCoalescer(qc, 1500);

    co.push({ mailboxId: "mb-1", counts: true });
    vi.advanceTimersByTime(1500);
    spy.mockClear();

    co.push({ mailboxId: "mb-2" });
    vi.advanceTimersByTime(1500);
    const got = invalidatedKeys();
    // The earlier counts/mailbox scope must not bleed into the new cycle.
    expect(got).toEqual([keys.threadsRoot("mb-2"), keys.threadsRoot("all")]);
  });

  it("dispose flushes pending work immediately", () => {
    const { qc, spy, invalidatedKeys } = harness();
    const co = createThreadChangeCoalescer(qc, 1500);

    co.push({ mailboxId: "mb-1", threadId: "t-1" });
    co.dispose();
    expect(invalidatedKeys()).toContainEqual(keys.threadsRoot("mb-1"));
    expect(invalidatedKeys()).toContainEqual(keys.thread("t-1"));

    // And nothing fires again when the timer would have elapsed.
    spy.mockClear();
    vi.advanceTimersByTime(5000);
    expect(spy).not.toHaveBeenCalled();
  });

  it("dispose with nothing pending is a no-op", () => {
    const { qc, spy } = harness();
    const co = createThreadChangeCoalescer(qc, 1500);
    co.dispose();
    expect(spy).not.toHaveBeenCalled();
  });
});

const t = (id: string, unreadCount = 0) =>
  ({ id, unreadCount, msgCount: 1, lastMsgAt: "2026-01-01T00:00:00Z" }) as ThreadDto;
const m = (id: string) => ({ id, flags: 0 }) as MessageDto;
const row = (id: string, mailboxId: string, unreadCount: number) =>
  ({ ...t(id, unreadCount), mailboxId }) as ThreadDto;

describe("optimistic cache helpers", () => {
  const counts = { inbox: { total: 3, unread: 1 } };

  function seeded() {
    const qc = new QueryClient();
    qc.setQueryData(keys.threads("mb-1", "inbox"), {
      pages: [
        { threads: [t("a"), t("b", 2)], nextCursor: "x" },
        { threads: [t("c", 1)], nextCursor: null },
      ],
    });
    qc.setQueryData(keys.threads("mb-1", "inbox", true), { pages: [{ threads: [t("b", 2)] }] });
    qc.setQueryData(keys.folderCounts("mb-1"), counts);
    qc.setQueryData(keys.threads("mb-2", "inbox"), { pages: [{ threads: [t("a")] }] });
    const rows = (unread = false) =>
      (
        qc.getQueryData(keys.threads("mb-1", "inbox", unread)) as {
          pages: { threads: ThreadDto[] }[];
        }
      ).pages.flatMap((p) => p.threads.map((x) => `${x.id}:${x.unreadCount}:${x.msgCount}`));
    return { qc, rows };
  }

  it("patches and removes rows in every list of one mailbox, leaving counts and other mailboxes alone", () => {
    const { qc, rows } = seeded();
    patchThreadsInLists(qc, "mb-1", ["b", "c"], { unreadCount: 0 });
    expect(rows()).toEqual(["a:0:1", "b:0:1", "c:0:1"]);
    removeThreadsFromLists(qc, "mb-1", ["a"]);
    expect(rows()).toEqual(["b:0:1", "c:0:1"]);
    expect(rows(true)).toEqual(["b:0:1"]);
    expect(qc.getQueryData(keys.folderCounts("mb-1"))).toBe(counts);
    expect(qc.getQueryData(keys.threads("mb-2", "inbox"))).toEqual({
      pages: [{ threads: [t("a")] }],
    });
  });

  it("a snapshot restores the lists exactly", () => {
    const { qc, rows } = seeded();
    const snap = snapshotMailboxThreads(qc, "mb-1");
    removeThreadsFromLists(qc, "mb-1", ["a", "b", "c"]);
    expect(rows()).toEqual([]);
    restoreSnapshot(qc, snap);
    expect(rows()).toEqual(["a:0:1", "b:2:1", "c:1:1"]);
    expect(rows(true)).toEqual(["b:2:1"]);
  });

  it("mark-all-read reads the view and empties its unread-only variant", () => {
    const { qc, rows } = seeded();
    markListRead(qc, "mb-1", "inbox");
    expect(rows()).toEqual(["a:0:1", "b:0:1", "c:0:1"]);
    expect(rows(true)).toEqual([]);
  });

  it("mark-all-read on All leaves a read-only mailbox's rows unread", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.threads("all", "inbox"), {
      pages: [{ threads: [row("a", "mine", 2), row("b", "shared", 1)] }],
    });
    qc.setQueryData(keys.threads("all", "inbox", true), {
      pages: [{ threads: [row("a", "mine", 2), row("b", "shared", 1)] }],
    });
    markListRead(qc, "all", "inbox", new Set(["shared"]));
    const ids = (unread: boolean) =>
      (
        qc.getQueryData(keys.threads("all", "inbox", unread)) as {
          pages: { threads: ThreadDto[] }[];
        }
      ).pages.flatMap((p) => p.threads.map((x) => `${x.id}:${x.unreadCount}`));
    expect(ids(false)).toEqual(["a:0", "b:1"]);
    expect(ids(true)).toEqual(["b:1"]);
  });

  it("bumping moves a thread from any page to the top of the first", () => {
    const { qc, rows } = seeded();
    bumpThreadToTop(qc, "mb-1", "c", "2026-02-01T00:00:00Z", true);
    expect(rows()).toEqual(["c:2:2", "a:0:1", "b:2:1"]);
    bumpThreadToTop(qc, "mb-1", "missing", "2026-02-01T00:00:00Z", true);
    expect(rows()).toEqual(["c:2:2", "a:0:1", "b:2:1"]);
    expect(qc.getQueryData(keys.folderCounts("mb-1"))).toBe(counts);
  });

  it("the mailbox badge moves but never below zero", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.mailboxes(), {
      mailboxes: [
        { id: "mb-1", unread: 1 },
        { id: "mb-2", unread: 4 },
      ],
    });
    bumpMailboxUnread(qc, "mb-1", -3);
    bumpMailboxUnread(qc, "mb-2", 1);
    expect(qc.getQueryData(keys.mailboxes())).toEqual({
      mailboxes: [
        { id: "mb-1", unread: 0 },
        { id: "mb-2", unread: 5 },
      ],
    });
  });

  it("edits one message of the open thread", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.thread("t"), { thread: t("t"), messages: [m("1"), m("2")] });
    patchMessageFlags(qc, "t", "2", 5);
    removeMessageFromThread(qc, "t", "1");
    expect(qc.getQueryData(keys.thread("t"))).toEqual({
      thread: t("t"),
      messages: [{ id: "2", flags: 5 }],
    });
  });
});
