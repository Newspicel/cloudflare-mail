import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { rpc, unwrap } from "@/lib/api.ts";
import { keys } from "@/lib/query-keys.ts";
import type { BodyFormat, UploadedAttachment } from "./compose-utils.ts";

export interface QuoteRef {
  messageId: string;
  kind: "reply" | "forward";
  omitAttachmentIds?: string[];
}

export interface DraftSnapshot {
  // The sending mailbox; changing it moves the draft row.
  mailboxId: string;
  // Plus-alias sender override (e.g. "hi+tag@"), or null for the mailbox's own
  // address.
  fromAddress: string | null;
  to: { name?: string; address: string }[];
  cc: { name?: string; address: string }[];
  bcc: { name?: string; address: string }[];
  subject: string;
  // For html mode this is the rich HTML; otherwise the plain/markdown source.
  body: string;
  format: BodyFormat;
  attachments: UploadedAttachment[];
  quote: QuoteRef | null;
}

// A queued/in-flight autosave: the snapshot, whether it's blank (→ delete), and
// `key` so the close/unload paths can mark it persisted. `keepalive` keeps the
// request alive past an unmount or tab close.
interface DraftFlush {
  snap: DraftSnapshot;
  isEmpty: boolean;
  key: string;
  keepalive?: boolean;
}

// Browsers reject a keepalive request whose body is over 64 KiB.
const KEEPALIVE_MAX_BYTES = 60_000;
const fitsKeepalive = (body: unknown) =>
  new Blob([JSON.stringify(body)]).size <= KEEPALIVE_MAX_BYTES;

interface Options {
  initialDraftId: string | null;
  initialMailboxId: string | null;
  mailboxId: string;
  inReplyTo: string | undefined;
  references: string[] | undefined;
  // The current form state as a draft snapshot + whether it's effectively blank.
  currentSnapshot: () => { snap: DraftSnapshot; isEmpty: boolean };
}

// Server-persisted drafts: debounced autosave while typing, a close/unload
// flush so the last <700ms of edits survive, and the delete/ensure-saved
// operations the send/schedule/pop-out paths need.
export function useDraftPersistence({
  initialDraftId,
  initialMailboxId,
  mailboxId,
  inReplyTo,
  references,
  currentSnapshot,
}: Options) {
  const qc = useQueryClient();
  // Outcome of the latest save, for the footer: a failed autosave must not
  // keep claiming "Draft saved".
  const [saveState, setSaveState] = useState<"saved" | "error" | null>(null);

  const draftIdRef = useRef<string | null>(initialDraftId);
  // The mailbox the server-side row currently lives in.
  const rowMailboxRef = useRef<string | null>(initialMailboxId);
  const lastFailedRef = useRef(false);
  const initialKeyRef = useRef<string | null>(null);
  // Key of the snapshot last persisted (or the initial, untouched state). Lets
  // the close/unload handlers tell whether there's an unsaved edit to flush.
  const savedKeyRef = useRef<string | null>(null);
  // The most recent snapshot, kept current so close/unmount can flush the last
  // <700ms of typing that the debounce timer would otherwise drop.
  const latestRef = useRef<DraftFlush | null>(null);
  // Sent, scheduled or discarded: nothing may save this draft again — queued
  // saves are dropped and a pending close-flush is skipped.
  const closedRef = useRef(false);
  const saveRef = useRef<{
    running: Promise<void> | null;
    queued: DraftFlush | null;
  }>({
    running: null,
    queued: null,
  });

  // eslint-disable-next-line react-doctor/react-compiler-no-manual-memoization -- stable identity feeds `removeDraft`/`flush` deps (autosave), which exhaustive-deps requires
  const invalidate = useCallback(
    (ids: (string | null)[]) => {
      for (const id of new Set(ids)) {
        if (!id) continue;
        qc.invalidateQueries({ queryKey: keys.drafts(id) });
        // Refresh the Drafts badge count (keyed under the threads prefix).
        qc.invalidateQueries({ queryKey: keys.folderCounts(id) });
      }
    },
    [qc],
  );
  const invalidateDrafts = () => invalidate([mailboxId, rowMailboxRef.current]);

  // eslint-disable-next-line react-doctor/react-compiler-no-manual-memoization -- stable identity feeds `flush` deps (autosave), which exhaustive-deps requires
  const removeDraft = useCallback(
    async (keepalive?: boolean) => {
      const id = draftIdRef.current;
      if (!id) return;
      draftIdRef.current = null;
      await unwrap(rpc.drafts[":id"].$delete({ param: { id } }, { init: { keepalive } }));
      invalidate([rowMailboxRef.current]);
    },
    [invalidate],
  );

  // eslint-disable-next-line react-doctor/react-compiler-no-manual-memoization -- stable identity feeds the pagehide-flush effect's exhaustive-deps
  // eslint-disable-next-line react-doctor/react-compiler-no-manual-memoization -- stable identity feeds `flush` and the unload effect
  const payloadFor = useCallback(
    (snap: DraftSnapshot) => ({ ...snap, inReplyTo, references }),
    [inReplyTo, references],
  );

  // eslint-disable-next-line react-doctor/react-compiler-no-manual-memoization -- stable identity feeds the pagehide-flush effect's exhaustive-deps
  const flush = useCallback(
    (first: DraftFlush): Promise<void> => {
      const st = saveRef.current;
      if (closedRef.current) return Promise.resolve();
      if (st.running) {
        st.queued = first;
        return st.running;
      }
      const run = async () => {
        let data: DraftFlush | null = first;
        // Serial on purpose: a save queued behind a running one must land after it.
        while (data && !closedRef.current) {
          const { snap, key } = data;
          try {
            if (data.isEmpty) {
              // oxlint-disable-next-line no-await-in-loop
              await removeDraft(data.keepalive);
            } else if (snap.mailboxId) {
              const payload = payloadFor(snap);
              // A body too big for keepalive goes as a normal request: it may not
              // outlive the page, but a keepalive one would fail outright.
              const keepalive = data.keepalive && fitsKeepalive(payload);
              const prevMailbox = rowMailboxRef.current;
              if (draftIdRef.current) {
                // oxlint-disable-next-line no-await-in-loop
                await unwrap(
                  rpc.drafts[":id"].$patch(
                    { param: { id: draftIdRef.current }, json: payload },
                    { init: { keepalive } },
                  ),
                );
              } else {
                // createDraft's schema takes `fromAddress` as optional (not null) —
                // updateDraft is the nullish one — so drop a null before sending.
                // oxlint-disable-next-line no-await-in-loop
                const res = await unwrap(
                  rpc.drafts.$post(
                    { json: { ...payload, fromAddress: payload.fromAddress ?? undefined } },
                    { init: { keepalive } },
                  ),
                );
                draftIdRef.current = res.draft.id;
              }
              rowMailboxRef.current = snap.mailboxId;
              setSaveState("saved");
              invalidate([prevMailbox, snap.mailboxId]);
            }
            savedKeyRef.current = key;
            lastFailedRef.current = false;
          } catch {
            // Leave the snapshot unsaved so the next edit or the close-flush
            // retries it, and say so in the footer.
            if (savedKeyRef.current === key) savedKeyRef.current = null;
            lastFailedRef.current = true;
            setSaveState("error");
          }
          data = st.queued;
          st.queued = null;
        }
      };
      st.running = run().finally(() => {
        st.running = null;
      });
      return st.running;
    },
    [payloadFor, removeDraft, invalidate],
  );

  // Latest-`flush` shim so the debounce effect below doesn't re-subscribe (and
  // reset its timer) every time `flush`'s captured form state changes.
  const onFlush = useEffectEvent((data: DraftFlush) => void flush(data));

  // Debounced autosave. Skips while the form is untouched (so merely opening a
  // reply/forward doesn't spawn a draft) and serializes writes via `flush`.
  useEffect(() => {
    const { snap, isEmpty } = currentSnapshot();
    const key = JSON.stringify(snap);
    if (initialKeyRef.current === null) {
      initialKeyRef.current = key;
      savedKeyRef.current = key;
    }
    latestRef.current = { snap, isEmpty, key };
    if (key === savedKeyRef.current) return;
    const handle = setTimeout(() => onFlush({ snap, isEmpty, key }), 700);
    return () => clearTimeout(handle);
  }, [currentSnapshot]);

  // Flush the last edit when the composer closes or the tab is torn down — the
  // debounce timer is cancelled on unmount, so without this the final <700ms of
  // typing is lost. `keepalive` lets the request outlive the page on tab close.
  useEffect(() => {
    const flushPending = (keepalive: boolean) => {
      const latest = latestRef.current;
      if (!latest || closedRef.current || latest.key === savedKeyRef.current) return;
      savedKeyRef.current = latest.key;
      void flush({ ...latest, keepalive });
    };
    // pagehide can carry a small last edit on a keepalive request. One too big
    // for keepalive, or stuck behind a save still in flight, can't outlive the
    // page: ask before leaving, and start saving while the prompt is up.
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const latest = latestRef.current;
      if (!latest || closedRef.current || latest.key === savedKeyRef.current) return;
      if (!saveRef.current.running && fitsKeepalive(payloadFor(latest.snap))) return;
      e.preventDefault();
      flushPending(false);
    };
    const onUnload = () => flushPending(true);
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onUnload);
      flushPending(false);
    };
  }, [flush, payloadFor]);

  // Persist the current state and resolve the draft id — used by the pop-out so
  // the new window can rehydrate from the server-saved draft. Returns null only
  // when there is genuinely nothing to carry over.
  const ensureDraftSaved = async (): Promise<string | null> => {
    const { snap, isEmpty } = currentSnapshot();
    if (isEmpty) return draftIdRef.current;
    const key = JSON.stringify(snap);
    savedKeyRef.current = key;
    await flush({ snap, isEmpty: false, key });
    if (lastFailedRef.current) throw new Error("Couldn't save the draft");
    return draftIdRef.current;
  };

  // The draft is sent/scheduled/discarded — don't let the close-flush or a
  // queued autosave resurrect it.
  const suppressCloseFlush = () => {
    closedRef.current = true;
    latestRef.current = null;
  };

  // Delete the server-side draft for good. Waits out a save in flight first, so
  // a first POST still running can't leave an orphan row behind.
  const deleteDraft = async () => {
    suppressCloseFlush();
    await saveRef.current.running;
    await removeDraft();
  };

  return { saveState, invalidateDrafts, deleteDraft, ensureDraftSaved, suppressCloseFlush };
}
