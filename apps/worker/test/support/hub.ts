import type { HubEvent } from "@cfmail/shared/events";
import { broadcastToUsers } from "../../src/hub.ts";
import { e } from "./app.ts";

// Record exactly what each user's UserHub stream receives while `fn` runs:
// subscribe first, run, then push a sentinel and read every stream up to it,
// so an event that never came is a real absence rather than a slow read.
export async function captureHub(
  userIds: string[],
  fn: () => Promise<unknown>,
): Promise<Record<string, HubEvent[]>> {
  const readers = await Promise.all(
    userIds.map(async (uid) => {
      const res = await e.USER_HUB.get(e.USER_HUB.idFromName(uid)).fetch("https://hub/subscribe");
      if (!res.body) throw new Error("subscribe returned no body");
      return res.body.getReader();
    }),
  );
  try {
    await fn();
    const sentinel = `sentinel-${crypto.randomUUID()}`;
    await broadcastToUsers(e, userIds, { type: "mailbox_expired", mailboxId: sentinel });
    const out: Record<string, HubEvent[]> = {};
    await Promise.all(
      readers.map(async (reader, i) => {
        out[userIds[i]!] = await readUntil(reader, sentinel);
      }),
    );
    return out;
  } finally {
    await Promise.all(readers.map((r) => r.cancel().catch(() => undefined)));
  }
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  sentinel: string,
): Promise<HubEvent[]> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + 3000;
  let acc = "";
  while (!acc.includes(sentinel)) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`hub stream timed out; got: ${acc}`);
    // eslint-disable-next-line no-await-in-loop -- one stream, read in order
    const chunk = await Promise.race([
      reader.read(),
      new Promise<null>((r) => setTimeout(() => r(null), left)),
    ]);
    if (!chunk || chunk.done) throw new Error(`hub stream ended early; got: ${acc}`);
    acc += decoder.decode(chunk.value, { stream: true });
  }
  return acc
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => JSON.parse(l.slice(6)) as HubEvent)
    .filter((evt) => evt.type !== "ping" && !("mailboxId" in evt && evt.mailboxId === sentinel));
}
