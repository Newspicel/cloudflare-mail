// Client-side extraction of exported mail. The browser unpacks .eml/.mbox/.zip
// (or a directly-selected export folder) and uploads one raw RFC822 message per
// request, so each call stays within the Worker's body/CPU limits no matter how
// large the export is.
//
// A Proton Mail export is a flat directory of <id>.eml + <id>.metadata.json
// pairs plus a labels.json catalog. The .eml files are plain RFC822, so they
// import like any other; the sidecar metadata carries read/star state and the
// Spam/Trash placement, which we apply via per-message query params. Selecting
// the folder directly (rather than zipping it) lets the browser read each
// message lazily, so a multi-GB export never has to fit in memory at once.

export interface ImportProgress {
  total: number;
  done: number;
  duplicate: number;
  // Content-free fragments the server declined to import (e.g. stray mbox
  // separators that parse into a blank message).
  skipped: number;
  failed: number;
  // Transient failures we retried (network blips, rate-limits, 5xx). Surfaced so
  // a slow-but-recovering import doesn't look stuck.
  retried: number;
}

// Per-message state recovered from an export's sidecar metadata.
interface ImportState {
  seen: boolean;
  starred: boolean;
  trashed: boolean;
  spam: boolean;
}

interface ImportItem {
  raw: Uint8Array;
  state?: ImportState;
}

// mbox is handled as raw bytes throughout: no text decoding (which rewrites
// 8-bit content) and no whole-archive string (which caps out around 512 MB).
const FROM = [0x46, 0x72, 0x6f, 0x6d, 0x20];
const NL = 0x0a;
const CR = 0x0d;
const GT = 0x3e;

function isFromAt(b: Uint8Array, i: number): boolean {
  for (let k = 0; k < FROM.length; k++) if (b[i + k] !== FROM[k]) return false;
  return true;
}

function nextLine(b: Uint8Array, i: number): number {
  const nl = b.indexOf(NL, i);
  return nl === -1 ? -1 : nl + 1;
}

// Byte offsets of every line starting "From " (the mbox separator), read from a
// stream so a multi-GB archive is scanned without ever being held in memory.
export async function mboxSeparators(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const out: number[] = [];
  const reader = stream.getReader();
  let base = 0;
  let carry = new Uint8Array(0);
  let atLineStart = true;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- a stream is read chunk by chunk
    const { done, value } = await reader.read();
    if (done) return out;
    let buf = value;
    if (carry.length) {
      buf = new Uint8Array(carry.length + value.length);
      buf.set(carry);
      buf.set(value, carry.length);
    }
    carry = new Uint8Array(0);
    for (let i = atLineStart ? 0 : nextLine(buf, 0); i !== -1; i = nextLine(buf, i)) {
      if (buf.length - i < FROM.length) {
        carry = buf.slice(i);
        break;
      }
      if (isFromAt(buf, i)) out.push(base + i);
    }
    base += buf.length - carry.length;
    atLineStart = carry.length > 0 || buf[buf.length - 1] === NL;
  }
}

// One message from the bytes between two separators: drop the "From " line and
// the line break that preceded the next separator, and undo mboxrd's "&gt;From "
// escaping. Null for a content-free fragment.
export function mboxMessage(seg: Uint8Array, last: boolean): Uint8Array | null {
  let start = 0;
  if (isFromAt(seg, 0)) {
    const nl = nextLine(seg, 0);
    start = nl === -1 ? seg.length : nl;
  }
  let end = seg.length;
  if (!last && seg[end - 1] === NL) end -= seg[end - 2] === CR ? 2 : 1;
  const body = seg.subarray(start, Math.max(start, end));
  if (body.every((c) => c === 0x20 || (c >= 0x09 && c <= 0x0d))) return null;

  const parts: Uint8Array[] = [];
  let from = 0;
  for (let i = 0; i !== -1 && i < body.length; i = nextLine(body, i)) {
    let j = i;
    while (body[j] === GT) j++;
    if (j > i && isFromAt(body, j)) {
      parts.push(body.subarray(from, i));
      from = i + 1;
    }
  }
  if (!parts.length) return body;
  parts.push(body.subarray(from));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// One lazy task per message; each reads only its own byte range when it runs.
async function mboxTasks(blob: Blob): Promise<Task[]> {
  if (!blob.size) return [];
  const cuts = (await mboxSeparators(blob.stream())).filter((s) => s > 0);
  const bounds = [0, ...cuts, blob.size];
  return bounds.slice(0, -1).map((s, k) => async () => {
    const raw = mboxMessage(
      u8(await blob.slice(s, bounds[k + 1]).arrayBuffer()),
      k === cuts.length,
    );
    return raw ? { raw } : null;
  });
}

function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? path : path.slice(i + 1);
}

const META_SUFFIX = ".metadata.json";

// Proton's well-known system label IDs (from labels.json). Custom labels carry
// opaque hashed IDs, which we ignore.
const PROTON_TRASH = "3";
const PROTON_SPAM = "4";
const PROTON_STARRED = "10";

// Derive import state from a Proton <id>.metadata.json sidecar. Returns
// undefined for anything that doesn't look like Proton metadata.
function parseProtonState(bytes: Uint8Array): ImportState | undefined {
  try {
    const payload = JSON.parse(new TextDecoder().decode(bytes))?.Payload;
    if (!payload) return undefined;
    const labels: string[] = Array.isArray(payload.LabelIDs) ? payload.LabelIDs.map(String) : [];
    return {
      seen: !payload.Unread,
      starred: labels.includes(PROTON_STARRED),
      trashed: labels.includes(PROTON_TRASH),
      spam: labels.includes(PROTON_SPAM),
    };
  } catch {
    return undefined;
  }
}

function u8(buf: ArrayBuffer): Uint8Array {
  return new Uint8Array(buf);
}

// fflate is only needed for .zip exports — load it on demand.
async function unzip(bytes: Uint8Array): Promise<Record<string, Uint8Array>> {
  const { unzipSync } = await import("fflate");
  return unzipSync(bytes);
}

// fetch's BodyInit accepts ArrayBuffer cleanly (unlike the now-generic
// Uint8Array type); hand it the exact bytes, copying only a partial view.
function toArrayBuffer(u: Uint8Array): ArrayBuffer {
  if (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength) return u.buffer as ArrayBuffer;
  return u.slice().buffer as ArrayBuffer;
}

// A failure that's worth retrying (transient network/server condition) vs. one
// that won't change on a retry (e.g. 400/413 — malformed or too large).
class ImportError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

// 408 timeout, 425 too-early, 429 rate-limit, and 5xx are all transient.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function postOne(
  mailboxId: string,
  item: ImportItem,
): Promise<{ duplicate?: boolean; skipped?: boolean }> {
  const q = new URLSearchParams();
  const s = item.state;
  if (s) {
    if (!s.seen) q.set("seen", "0");
    if (s.starred) q.set("starred", "1");
    if (s.trashed) q.set("trashed", "1");
    if (s.spam) q.set("spam", "1");
  }
  const qs = q.toString();
  let res: Response;
  try {
    res = await fetch(`/api/mailboxes/${mailboxId}/import${qs ? `?${qs}` : ""}`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "message/rfc822" },
      body: toArrayBuffer(item.raw),
    });
  } catch (e) {
    // Network error / connection reset — always worth a retry.
    throw new ImportError(`import failed (network: ${e})`, true);
  }
  if (res.ok) return (await res.json()) as { duplicate?: boolean; skipped?: boolean };
  const retryAfter = Number(res.headers.get("retry-after"));
  throw new ImportError(
    `import failed (${res.status})`,
    RETRYABLE_STATUS.has(res.status),
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
  );
}

// Upload one message, retrying transient failures with exponential backoff +
// jitter. Imports are idempotent (deduped by Message-ID server-side), so a retry
// after an ambiguous failure can't create duplicates. `onRetry` fires once per
// retried attempt so the UI can show progress isn't stalled.
async function uploadOne(
  mailboxId: string,
  item: ImportItem,
  onRetry: () => void,
  maxRetries = 5,
): Promise<{ duplicate?: boolean; skipped?: boolean }> {
  for (let attempt = 0; ; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- retry loop is sequential by design
      return await postOne(mailboxId, item);
    } catch (e) {
      const retryable = e instanceof ImportError ? e.retryable : true;
      if (!retryable || attempt >= maxRetries) throw e;
      onRetry();
      const hinted = e instanceof ImportError ? e.retryAfterMs : undefined;
      const backoff = hinted ?? Math.min(8000, 250 * 2 ** attempt) + Math.random() * 250;
      // eslint-disable-next-line no-await-in-loop -- intentional backoff between attempts
      await sleep(backoff);
    }
  }
}

// Lazily-evaluated unit of work: produces a single message to upload (null for
// a content-free mbox fragment). Bodies are resolved here (not up front) so a
// large selection reads at most `concurrency` messages into memory at a time.
type Task = () => Promise<ImportItem | null>;

// Build the upload tasks from the selection. Sidecar metadata is indexed first
// so each .eml can pick up its read/star/folder state by base name.
async function plan(files: File[]): Promise<Task[]> {
  const stateByBase = new Map<string, ImportState>();
  const tasks: Task[] = [];
  const mboxes: Blob[] = [];

  const registerMeta = (name: string, bytes: Uint8Array) => {
    const st = parseProtonState(bytes);
    if (st) stateByBase.set(name.slice(0, -META_SUFFIX.length), st);
  };

  // Route in-memory bytes (a zip entry) into the metadata index or an upload task.
  const routeBytes = (name: string, bytes: Uint8Array) => {
    const lower = name.toLowerCase();
    if (lower.endsWith(META_SUFFIX) || lower === "labels.json") return;
    if (lower.endsWith(".mbox")) {
      mboxes.push(new Blob([toArrayBuffer(bytes)]));
    } else if (lower.endsWith(".eml")) {
      tasks.push(async () => ({ raw: bytes, state: stateByBase.get(name.slice(0, -4)) }));
    } else if (!lower.endsWith(".json")) {
      tasks.push(async () => ({ raw: bytes }));
    }
  };

  const looseMessages: File[] = [];
  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".zip")) {
      // A zip is fully in memory once unpacked; two-pass its entries so .eml
      // items can resolve metadata that may appear after them.
      // eslint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- one archive at a time bounds peak memory
      const entries = Object.entries(await unzip(u8(await file.arrayBuffer()))).flatMap(([p, b]) =>
        p.endsWith("/") ? [] : [[basename(p), b] as const],
      );
      for (const [name, b] of entries) {
        if (name.toLowerCase().endsWith(META_SUFFIX)) registerMeta(name, b);
      }
      for (const [name, b] of entries) routeBytes(name, b);
    } else if (lower.endsWith(META_SUFFIX)) {
      // eslint-disable-next-line no-await-in-loop -- sidecars are tiny; sequential reads are fine
      registerMeta(file.name, u8(await file.arrayBuffer()));
    } else if (lower !== "labels.json" && !lower.endsWith(".json")) {
      looseMessages.push(file);
    }
  }

  // Loose files (a selected folder or individually-picked messages) are read
  // lazily at upload time. An .mbox is scanned once for its separators here.
  for (const f of looseMessages) {
    const lower = f.name.toLowerCase();
    if (lower.endsWith(".mbox")) {
      mboxes.push(f);
    } else {
      const state = lower.endsWith(".eml") ? stateByBase.get(f.name.slice(0, -4)) : undefined;
      tasks.push(async () => ({ raw: u8(await f.arrayBuffer()), state }));
    }
  }
  for (const m of mboxes) {
    // eslint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- one archive scanned at a time
    for (const t of await mboxTasks(m)) tasks.push(t);
  }

  return tasks;
}

export async function runImport(
  mailboxId: string,
  files: File[],
  onProgress: (p: ImportProgress) => void,
  concurrency = 25,
): Promise<ImportProgress> {
  const tasks = await plan(files);

  const progress: ImportProgress = {
    total: tasks.length,
    done: 0,
    duplicate: 0,
    skipped: 0,
    failed: 0,
    retried: 0,
  };
  onProgress({ ...progress });

  // Coalesce progress callbacks: at high concurrency a per-message setState storm
  // bogs the UI down. Flush at most ~every 100ms (and once at the end).
  let dirty = false;
  let lastFlush = 0;
  const flush = (force: boolean) => {
    if (!dirty && !force) return;
    const now = performance.now();
    if (!force && now - lastFlush < 100) return;
    lastFlush = now;
    dirty = false;
    onProgress({ ...progress });
  };

  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= tasks.length) return;
      try {
        // eslint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- a worker drains items sequentially; parallelism is across workers
        const item = await tasks[i]!();
        const res = item
          ? // eslint-disable-next-line no-await-in-loop -- same as above
            await uploadOne(mailboxId, item, () => {
              progress.retried++;
            })
          : { skipped: true };
        if (res.skipped) progress.skipped++;
        else if (res.duplicate) progress.duplicate++;
      } catch {
        progress.failed++;
      }
      progress.done++;
      dirty = true;
      flush(false);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  flush(true);
  return progress;
}
