import { describe, expect, it, vi } from "vitest";
import { walkRule } from "./rule-run.ts";

const batches = [
  { scanned: 200, matched: 3, cursor: "a" },
  { scanned: 200, matched: 0, cursor: "b" },
  { scanned: 40, matched: 2, cursor: null },
];

function server() {
  let i = 0;
  return vi.fn(async (_cursor: string | undefined) => batches[i++]!);
}

describe("walkRule", () => {
  it("follows the cursor to the end and adds the batches up", async () => {
    const step = server();
    const seen: number[] = [];
    const total = await walkRule(step, (p) => seen.push(p.scanned), new AbortController().signal);
    expect(step.mock.calls.map(([c]) => c)).toEqual([undefined, "a", "b"]);
    expect(total).toEqual({ scanned: 440, matched: 5 });
    expect(seen).toEqual([200, 400, 440]);
  });

  it("stops before the next batch once aborted, and reports nothing more", async () => {
    const abort = new AbortController();
    const inner = server();
    const step = vi.fn(async (c: string | undefined) => {
      if (c === "a") abort.abort();
      return inner(c);
    });
    const onProgress = vi.fn();
    await walkRule(step, onProgress, abort.signal);
    expect(step).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it("passes a failed batch on", async () => {
    const step = vi.fn().mockRejectedValue(new Error("offline"));
    await expect(walkRule(step, () => {}, new AbortController().signal)).rejects.toThrow("offline");
  });
});
