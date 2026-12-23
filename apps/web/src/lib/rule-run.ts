import type { RuleRunDto } from "@cfmail/shared";

export interface RuleRunProgress {
  scanned: number;
  matched: number;
}

/**
 * Walk a mailbox batch by batch until the server hands out no further cursor,
 * adding up what was looked at and matched. Aborting stops before the next
 * batch; what earlier batches changed stays, and running again is safe.
 */
export async function walkRule(
  step: (cursor: string | undefined) => Promise<RuleRunDto>,
  onProgress: (p: RuleRunProgress) => void,
  signal: AbortSignal,
): Promise<RuleRunProgress> {
  const total = { scanned: 0, matched: 0 };
  let cursor: string | undefined;
  do {
    // eslint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- each batch starts where the last ended
    const batch = await step(cursor);
    total.scanned += batch.scanned;
    total.matched += batch.matched;
    cursor = batch.cursor ?? undefined;
    if (!signal.aborted) onProgress({ ...total });
  } while (cursor && !signal.aborted);
  return total;
}
