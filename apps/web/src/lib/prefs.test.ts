import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prefsMutationOptions } from "./prefs.ts";
import { meQuery } from "./queries.ts";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

type Reply = { status: number; body: unknown };

// The PATCH endpoint, answered by hand so a test decides when and how each save lands.
function server() {
  const calls: { body: unknown; reply: (r: Reply) => void }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: unknown, init: RequestInit) =>
        new Promise<Response>((resolve) => {
          calls.push({
            body: JSON.parse(String(init.body)),
            reply: (r) => resolve(Response.json(r.body, { status: r.status })),
          });
        }),
    ),
  );
  return calls;
}

function harness(prefs: Record<string, unknown>) {
  const qc = new QueryClient();
  qc.setQueryData(meQuery.queryKey, {
    user: { id: "u", preferences: JSON.stringify(prefs) },
  } as never);
  const cached = () =>
    JSON.parse(
      (qc.getQueryData(meQuery.queryKey) as { user: { preferences: string } }).user.preferences,
    );
  const save = (patch: Record<string, unknown>) =>
    new MutationObserver(qc, prefsMutationOptions(qc)).mutate(patch).catch(() => {});
  return { qc, cached, save };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => toast.error.mockClear());
afterEach(() => vi.unstubAllGlobals());

describe("prefsMutationOptions", () => {
  it("applies a change at once and sends only the changed keys", async () => {
    const calls = server();
    const h = harness({ theme: "dark", sendShortcut: true });
    const done = h.save({ sendShortcut: false });
    await flush();
    expect(h.cached()).toMatchObject({ theme: "dark", sendShortcut: false });
    expect(calls.map((c) => c.body)).toEqual([{ sendShortcut: false }]);
    calls[0]!.reply({
      status: 200,
      body: { preferences: JSON.stringify({ theme: "light", sendShortcut: false }) },
    });
    await done;
    // The server's merged blob wins: another device changed the theme meanwhile.
    expect(h.cached()).toMatchObject({ theme: "light", sendShortcut: false });
  });

  it("sends saves one at a time and keeps a queued one on top of an earlier answer", async () => {
    const calls = server();
    const h = harness({ sendShortcut: true, replyAllDefault: false });
    const first = h.save({ sendShortcut: false });
    const second = h.save({ replyAllDefault: true });
    await flush();
    expect(calls).toHaveLength(1);
    expect(h.cached()).toMatchObject({ sendShortcut: false, replyAllDefault: true });

    calls[0]!.reply({
      status: 200,
      body: { preferences: JSON.stringify({ sendShortcut: false, replyAllDefault: false }) },
    });
    await first;
    expect(h.cached()).toMatchObject({ sendShortcut: false, replyAllDefault: true });

    await flush();
    expect(calls.map((c) => c.body)).toEqual([{ sendShortcut: false }, { replyAllDefault: true }]);
    calls[1]!.reply({
      status: 200,
      body: { preferences: JSON.stringify({ sendShortcut: false, replyAllDefault: true }) },
    });
    await second;
    expect(h.cached()).toMatchObject({ sendShortcut: false, replyAllDefault: true });
  });

  it("a failed save undoes only its own keys and says so", async () => {
    const calls = server();
    const h = harness({ sendShortcut: true, replyAllDefault: false });
    const failing = h.save({ sendShortcut: false });
    const later = h.save({ replyAllDefault: true });
    await flush();
    calls[0]!.reply({ status: 500, body: { error: "Couldn't save your preferences." } });
    await failing;
    expect(h.cached()).toMatchObject({ sendShortcut: true, replyAllDefault: true });
    expect(toast.error).toHaveBeenCalledWith("Couldn't save your preferences.");
    await flush();
    calls[1]!.reply({
      status: 200,
      body: { preferences: JSON.stringify({ sendShortcut: true, replyAllDefault: true }) },
    });
    await later;
  });
});
