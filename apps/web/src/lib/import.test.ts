import { describe, expect, it } from "vitest";
import { mboxMessage, mboxSeparators } from "./import.ts";

const enc = (s: string) => new TextEncoder().encode(s);

function streamOf(bytes: Uint8Array, chunk: number): ReadableStream<Uint8Array> {
  let o = 0;
  return new ReadableStream({
    pull(c) {
      if (o >= bytes.length) return c.close();
      c.enqueue(bytes.slice(o, o + chunk));
      o += chunk;
    },
  });
}

async function split(bytes: Uint8Array, chunk: number): Promise<Uint8Array[]> {
  const cuts = (await mboxSeparators(streamOf(bytes, chunk))).filter((s) => s > 0);
  const bounds = [0, ...cuts, bytes.length];
  return bounds
    .slice(0, -1)
    .map((s, k) => mboxMessage(bytes.slice(s, bounds[k + 1]), k === cuts.length))
    .filter((m): m is Uint8Array => m !== null);
}

describe("mbox split", () => {
  const mbox = enc(
    "From a@x Mon Jan 1 00:00:00 2024\r\nSubject: Grüße — “hi” 😀\r\n\r\n>From here\r\n>>From there\r\n\r\nFrom b@x Tue Jan 2 00:00:00 2024\nSubject: two\n\nFromage\n",
  );

  it("keeps 8-bit bytes intact and unescapes mboxrd", async () => {
    const runs = await Promise.all([1, 2, 3, 5, 7, 64, 4096].map((chunk) => split(mbox, chunk)));
    for (const msgs of runs) {
      expect(msgs.map((m) => new TextDecoder().decode(m))).toEqual([
        "Subject: Grüße — “hi” 😀\r\n\r\nFrom here\r\n>From there\r\n",
        "Subject: two\n\nFromage\n",
      ]);
    }
  });

  it("drops content-free fragments", () => {
    expect(mboxMessage(enc("From a@x\r\n\r\n"), false)).toBeNull();
  });
});
