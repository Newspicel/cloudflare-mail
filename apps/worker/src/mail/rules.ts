import type { DB } from "@cfmail/db";
import type { RuleCondition } from "@cfmail/db/schema";
import { rule } from "@cfmail/db/schema";
import { and, asc, eq } from "drizzle-orm";

// Caps that keep matching on the inbound hot path bounded — the Workers runtime
// has no RE2, so a pathological user regex could otherwise hang receive. Pattern
// length is already capped at 512 by the zod schema; we also truncate haystacks.
export const MAX_HAYSTACK = 16_000;

export interface RuleContext {
  fromAddr: string;
  fromName?: string;
  toAddrs: { name?: string; address: string }[];
  ccAddrs: { name?: string; address: string }[];
  subject: string;
  bodyText: string | null;
  deliveredTo: string;
}

export interface RuleOutcome {
  // Set by a hardBlock action — caller SMTP-rejects with this reason and stores nothing.
  reject?: string;
  // File the thread to Spam regardless of new/existing (explicit user intent).
  markSpam: boolean;
  // Mark the inbound message read (seeds Flag.SEEN, suppresses unread + push).
  markRead: boolean;
  // Labels to attach to the inserted message (per-mailbox label ids).
  labelIds: string[];
  // Last moveFolder wins; files into this user's thread_folder (invariant 17).
  folder?: { userId: string; folderId: string };
  // Best-effort outbound sends, executed after the message is stored (never
  // block delivery). `ruleId` ties each back to its rule for throttle/audit.
  forwards: { ruleId: string; to: string }[];
  autoReplies: { ruleId: string; subject?: string; body: string }[];
}

// Evaluate a mailbox's enabled rules against a parsed inbound message. Pure read
// + fold — all DB mutation stays with the caller so it's ordered relative to the
// message insert. Rules run priority asc; `stopProcessing` halts the rest and
// `hardBlock` short-circuits immediately.
export async function evaluateRules(
  db: DB,
  mailboxId: string,
  ctx: RuleContext,
): Promise<RuleOutcome> {
  const rows = await db
    .select()
    .from(rule)
    .where(and(eq(rule.mailboxId, mailboxId), eq(rule.enabled, true)))
    .orderBy(asc(rule.priority), asc(rule.createdAt));

  const outcome: RuleOutcome = {
    markSpam: false,
    markRead: false,
    labelIds: [],
    forwards: [],
    autoReplies: [],
  };

  const labelIds = new Set<string>();
  for (const r of rows) {
    if (!ruleMatches(r, ctx)) continue;

    let stop = false;
    for (const action of r.actions ?? []) {
      switch (action.type) {
        case "applyLabel":
          labelIds.add(action.labelId);
          break;
        case "moveFolder":
          outcome.folder = { userId: r.createdBy, folderId: action.folderId };
          break;
        case "markRead":
          outcome.markRead = true;
          break;
        case "markSpam":
          outcome.markSpam = true;
          break;
        case "forward":
          outcome.forwards.push({ ruleId: r.id, to: action.to });
          break;
        case "autoReply":
          outcome.autoReplies.push({ ruleId: r.id, subject: action.subject, body: action.body });
          break;
        case "hardBlock":
          outcome.reject = "Address not found";
          return outcome;
        case "stopProcessing":
          stop = true;
          break;
      }
    }
    if (stop) break;
  }

  outcome.labelIds = [...labelIds];
  return outcome;
}

export function ruleMatches(
  r: Pick<typeof rule.$inferSelect, "conditions" | "conditionMode">,
  ctx: RuleContext,
): boolean {
  const conditions = r.conditions ?? [];
  // A rule with no conditions never matches — guards against accidental match-all.
  if (conditions.length === 0) return false;
  if (r.conditionMode === "any") return conditions.some((c) => conditionMatches(c, ctx));
  return conditions.every((c) => conditionMatches(c, ctx));
}

function conditionMatches(cond: RuleCondition, ctx: RuleContext): boolean {
  const haystack = fieldValue(cond.field, ctx).slice(0, MAX_HAYSTACK);
  return matchOp(haystack, cond.op, cond.value);
}

function fieldValue(field: RuleCondition["field"], ctx: RuleContext): string {
  switch (field) {
    case "from":
      return joinAddr({ name: ctx.fromName, address: ctx.fromAddr });
    case "to":
      return ctx.toAddrs.map(joinAddr).join(", ");
    case "cc":
      return ctx.ccAddrs.map(joinAddr).join(", ");
    case "subject":
      return ctx.subject;
    case "body":
      return ctx.bodyText ?? "";
    case "deliveredTo":
      return ctx.deliveredTo;
  }
}

function joinAddr(a: { name?: string; address: string }): string {
  return a.name ? `${a.name} ${a.address}` : a.address;
}

function matchOp(haystack: string, op: RuleCondition["op"], value: string): boolean {
  if (op === "regex") {
    const re = safeRegex(value);
    return re ? re.test(haystack) : false;
  }
  const h = haystack.toLowerCase();
  const v = value.toLowerCase();
  switch (op) {
    case "contains":
      return h.includes(v);
    case "equals":
      return h === v;
    case "startsWith":
      return h.startsWith(v);
    case "endsWith":
      return h.endsWith(v);
    case "wildcard":
      return globMatch(h, v);
  }
}

// Compiled patterns are cached across calls — rule sets are evaluated against
// many messages, so the same regex string recompiles otherwise.
const safeRegexCache = new Map<string, RegExp | null>();

// Anchored `*`/`?` glob over the whole value, newlines included. The literal
// runs between stars are placed leftmost-first, which is exact for globs and
// keeps a sender-controlled body from forcing regex backtracking.
export function globMatch(text: string, glob: string): boolean {
  const parts = glob.split("*");
  const first = parts[0]!;
  if (parts.length === 1) return text.length === first.length && segmentAt(text, 0, first);
  const last = parts[parts.length - 1]!;
  const end = text.length - last.length;
  if (end < first.length || !segmentAt(text, 0, first) || !segmentAt(text, end, last)) {
    return false;
  }
  let pos = first.length;
  for (const seg of parts.slice(1, -1)) {
    const at = findSegment(text, seg, pos, end);
    if (at < 0) return false;
    pos = at + seg.length;
  }
  return true;
}

function segmentAt(text: string, at: number, seg: string): boolean {
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] !== "?" && seg[i] !== text[at + i]) return false;
  }
  return true;
}

function findSegment(text: string, seg: string, from: number, end: number): number {
  if (!seg.includes("?")) {
    const at = text.indexOf(seg, from);
    return at >= 0 && at + seg.length <= end ? at : -1;
  }
  for (let at = from; at + seg.length <= end; at++) if (segmentAt(text, at, seg)) return at;
  return -1;
}

// User regex is opt-in power matching; invalid patterns (or any throw) match
// nothing rather than crashing receive. Case-insensitive by default.
function safeRegex(pattern: string): RegExp | null {
  if (safeRegexCache.has(pattern)) return safeRegexCache.get(pattern) ?? null;
  let re: RegExp | null;
  try {
    re = new RegExp(pattern, "i");
  } catch {
    re = null;
  }
  safeRegexCache.set(pattern, re);
  return re;
}
