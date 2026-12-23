import { folder, label, message, type rule, thread } from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { has, Perm } from "@cfmail/shared/permissions";
import type { RuleRunDto } from "@cfmail/shared/responses";
import { type RetroactiveRuleAction, runsOnExistingMail } from "@cfmail/shared/schemas";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { type Cursor, cursorBefore, nextCursor } from "../api/pagination.ts";
import { AppError } from "../errors.ts";
import { type MailboxAccess, resolveAccess } from "../permissions.ts";
import { MAX_HAYSTACK, ruleMatches } from "./rules.ts";
import {
  ACTIVE_THREAD,
  fileThreads,
  LIVE_MSG,
  labelMessages,
  type OpsCtx,
  updateMessageFlags,
  updateThreads,
} from "./thread-ops.ts";

type Rule = typeof rule.$inferSelect;

// Bounds what one request matches and writes; the client asks for the next batch.
const BATCH = 200;

// Run one rule, on its own, over a batch of received mail already in its mailbox,
// newest first. Spam and Trash are left alone. The same message matches as it
// would have at delivery (mail/rules.ts), and running again changes nothing more,
// so a run that stops halfway can simply be repeated.
export async function runRuleBatch(
  ctx: OpsCtx,
  access: MailboxAccess,
  r: Rule,
  opts: { dryRun: boolean; cursor?: Cursor },
): Promise<RuleRunDto> {
  const actions = r.actions.filter(runsOnExistingMail);
  if (actions.length === 0) {
    throw new AppError(
      "bad_request",
      "Nothing this rule does applies to mail that already arrived.",
    );
  }
  await assertTargetsExist(ctx, r, actions);

  const needsBody = r.conditions.some((c) => c.field === "body");
  const rows = await ctx.db
    .select({
      id: message.id,
      threadId: message.threadId,
      createdAt: message.createdAt,
      fromAddr: message.fromAddr,
      fromName: message.fromName,
      toAddrs: message.toAddrs,
      ccAddrs: message.ccAddrs,
      subject: message.subject,
      deliveredTo: message.deliveredTo,
      bodyText: needsBody
        ? sql<string | null>`substr(${message.bodyText}, 1, ${MAX_HAYSTACK})`
        : sql<null>`null`,
    })
    .from(message)
    .innerJoin(thread, eq(thread.id, message.threadId))
    .where(
      and(
        eq(message.mailboxId, access.mailboxId),
        eq(message.direction, "in"),
        LIVE_MSG,
        ACTIVE_THREAD,
        access.purgeCutoff ? gt(message.createdAt, access.purgeCutoff) : undefined,
        cursorBefore(opts.cursor, message.createdAt, message.id),
      ),
    )
    .orderBy(desc(message.createdAt), desc(message.id))
    .limit(BATCH);

  const hits = rows.filter((m) =>
    ruleMatches(r, {
      ...m,
      fromName: m.fromName ?? undefined,
      ccAddrs: m.ccAddrs ?? [],
      deliveredTo: m.deliveredTo ?? "",
    }),
  );
  if (!opts.dryRun && hits.length > 0) await applyActions(ctx, access, r, actions, hits);

  return {
    scanned: rows.length,
    matched: hits.length,
    cursor: nextCursor(rows, BATCH, (m) => ({ ts: m.createdAt, id: m.id })),
  };
}

// Delivery skips a label or folder that is gone; someone running the rule by hand
// is told instead, before anything changes.
async function assertTargetsExist(
  { db }: OpsCtx,
  r: Rule,
  actions: RetroactiveRuleAction[],
): Promise<void> {
  const labelIds = [
    ...new Set(actions.flatMap((a) => (a.type === "applyLabel" ? [a.labelId] : []))),
  ];
  if (labelIds.length > 0) {
    const found = await db
      .select({ id: label.id })
      .from(label)
      .where(and(eq(label.mailboxId, r.mailboxId), inArray(label.id, labelIds)));
    if (found.length < labelIds.length) {
      throw new AppError("bad_request", "This rule applies a label that no longer exists.");
    }
  }
  const folderId = targetFolder(actions);
  if (!folderId) return;
  const owned = await db.query.folder.findFirst({
    where: and(eq(folder.id, folderId), eq(folder.userId, r.createdBy)),
    columns: { id: true },
  });
  if (!owned) {
    throw new AppError("bad_request", "This rule moves mail to a folder that no longer exists.");
  }
  const creator = await resolveAccess(db, r.createdBy, r.mailboxId);
  if (!creator || !has(creator.perms, Perm.READ)) {
    throw new AppError(
      "bad_request",
      "This rule moves mail to a folder of someone who can no longer read this mailbox.",
    );
  }
}

// The last moveFolder wins, as at delivery.
function targetFolder(actions: RetroactiveRuleAction[]): string | undefined {
  return actions.flatMap((a) => (a.type === "moveFolder" ? [a.folderId] : [])).at(-1);
}

async function applyActions(
  ctx: OpsCtx,
  access: MailboxAccess,
  r: Rule,
  actions: RetroactiveRuleAction[],
  hits: { id: string; threadId: string }[],
): Promise<void> {
  const messageIds = hits.map((m) => m.id);
  const threadIds = hits.map((m) => m.threadId);

  const labelIds = actions.flatMap((a) => (a.type === "applyLabel" ? [a.labelId] : []));
  if (labelIds.length > 0) await labelMessages(ctx, access, labelIds, messageIds);

  const folderId = targetFolder(actions);
  if (folderId) await fileThreads(ctx, r.createdBy, folderId, threadIds);

  // not_found here means every hit was deleted since the select: nothing left to do.
  if (actions.some((a) => a.type === "markRead")) {
    await updateMessageFlags(ctx, access, messageIds, { add: Flag.SEEN }).catch(ignoreGone);
  }
  if (actions.some((a) => a.type === "markSpam")) {
    await updateThreads(ctx, access, threadIds, { spam: true }).catch(ignoreGone);
  }
}

function ignoreGone(err: unknown): void {
  if (!(err instanceof AppError && err.code === "not_found")) throw err;
}
