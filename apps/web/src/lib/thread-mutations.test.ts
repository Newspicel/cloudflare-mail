import type { ThreadDto } from "@cfmail/shared";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { removeThreadsFromLists } from "./invalidate.ts";
import { keys } from "./query-keys.ts";
import { threadListMutationOptions } from "./thread-mutations.ts";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const thread = (id: string, mailboxId: string) => ({ id, mailboxId }) as ThreadDto;
const page = (...threads: ThreadDto[]) => ({ pages: [{ threads, nextCursor: null }] });
const ids = (qc: QueryClient, key: readonly unknown[]) =>
  (qc.getQueryData(key) as ReturnType<typeof page>).pages[0]!.threads.map((t) => t.id);

function harness() {
  const qc = new QueryClient();
  qc.setQueryData(keys.threads("all", "inbox"), page(thread("a", "mb1"), thread("b", "mb2")));
  qc.setQueryData(keys.threads("mb2", "inbox"), page(thread("b", "mb2"), thread("c", "mb2")));
  const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue(undefined);
  const cancel = vi.spyOn(qc, "cancelQueries");
  let settle!: { ok: () => void; fail: (e: Error) => void };
  const mutationFn = vi.fn(
    () =>
      new Promise<void>((ok, fail) => {
        settle = { ok, fail };
      }),
  );
  return { qc, invalidate, cancel, mutationFn, settle: () => settle };
}

beforeEach(() => toast.error.mockClear());

const trash = (h: ReturnType<typeof harness>, extra = {}) =>
  new MutationObserver(
    h.qc,
    threadListMutationOptions(h.qc, {
      mailboxId: "all",
      mutationFn: h.mutationFn,
      optimistic: (v: { id: string; mailboxId: string }, qc) => {
        removeThreadsFromLists(qc, "all", [v.id]);
        removeThreadsFromLists(qc, v.mailboxId, [v.id]);
      },
      alsoMailboxIds: (v) => [v.mailboxId],
      threadId: "b",
      ...extra,
    }),
  );

describe("threadListMutationOptions", () => {
  it("applies the change before the request and reconciles afterwards", async () => {
    const h = harness();
    const run = trash(h).mutate({ id: "b", mailboxId: "mb2" });
    await vi.waitFor(() => expect(h.mutationFn).toHaveBeenCalled());
    expect(h.cancel.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
      keys.threadsRoot("all"),
      keys.threadsRoot("mb2"),
    ]);
    expect(ids(h.qc, keys.threads("all", "inbox"))).toEqual(["a"]);
    expect(ids(h.qc, keys.threads("mb2", "inbox"))).toEqual(["c"]);
    h.settle().ok();
    await run;
    expect(h.invalidate.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
      ["threads"],
      keys.thread("b"),
      keys.mailboxes(),
      keys.folders(),
      keys.folderThreadsRoot(),
    ]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("restores every list it touched when the request fails, and says why", async () => {
    const h = harness();
    const run = trash(h).mutate({ id: "b", mailboxId: "mb2" });
    await vi.waitFor(() => expect(h.mutationFn).toHaveBeenCalled());
    h.settle().fail(new Error("You can't change this mailbox."));
    await expect(run).rejects.toThrow();
    expect(ids(h.qc, keys.threads("all", "inbox"))).toEqual(["a", "b"]);
    expect(ids(h.qc, keys.threads("mb2", "inbox"))).toEqual(["b", "c"]);
    expect(toast.error).toHaveBeenCalledWith("You can't change this mailbox.");
    expect(h.invalidate).toHaveBeenCalled();
  });

  it.each([true, false])("runs onApply before the request (optimistic: %s)", async (optimistic) => {
    const h = harness();
    const order: string[] = [];
    h.mutationFn.mockImplementation(async () => {
      order.push("request");
    });
    await trash(h, {
      onApply: () => order.push("apply"),
      ...(optimistic ? {} : { optimistic: undefined }),
    }).mutate({ id: "b", mailboxId: "mb2" });
    expect(order).toEqual(["apply", "request"]);
  });

  it("a fire-and-reconcile mutation leaves the cache alone on failure", async () => {
    const h = harness();
    h.mutationFn.mockRejectedValue("nope");
    await expect(
      trash(h, { optimistic: undefined, errorMessage: "Couldn't move it" }).mutate({
        id: "b",
        mailboxId: "mb2",
      }),
    ).rejects.toBe("nope");
    expect(h.cancel).not.toHaveBeenCalled();
    expect(ids(h.qc, keys.threads("mb2", "inbox"))).toEqual(["b", "c"]);
    expect(toast.error).toHaveBeenCalledWith("Couldn't move it");
  });
});
