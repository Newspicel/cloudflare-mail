import { domain, mailbox } from "@cfmail/db/schema";
import { has, Perm } from "@cfmail/shared/permissions";
import type { SearchResultDto, SearchResultsDto } from "@cfmail/shared/responses";
import { searchFilters } from "@cfmail/shared/schemas";
import { eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { buildSearchQuery, type SearchRow } from "../mail/search-query.ts";
import { requireUser } from "../middleware.ts";
import { accessibleMailboxAccess, requirePerm } from "../permissions.ts";

export function searchRoutes() {
  const r = new Hono<AppBindings>()
    .use("*", requireUser)

    .get("/", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const parsed = searchFilters.safeParse(c.req.query());
      if (!parsed.success)
        throw new HTTPException(400, { message: "Those search filters aren't valid." });
      const f = parsed.data;

      // Every mailbox the caller may read; service and purging ones are out.
      const readableIds = (await accessibleMailboxAccess(db, user.id))
        .filter((a) => has(a.perms, Perm.READ))
        .map((a) => a.mailboxId);
      const readable = readableIds.length
        ? await db
            .select({ id: mailbox.id, localPart: mailbox.localPart, domainName: domain.name })
            .from(mailbox)
            .innerJoin(domain, eq(mailbox.domainId, domain.id))
            .where(inArray(mailbox.id, readableIds))
        : [];
      const addressById = new Map(readable.map((m) => [m.id, `${m.localPart}@${m.domainName}`]));

      // Scope to the requested mailbox(es) ("all"/blank = every readable one; a
      // comma-separated list of ids = just those, intersected with what's readable).
      if (f.mailboxId && f.mailboxId !== "all") {
        const wanted = new Set(
          f.mailboxId
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        );
        for (const id of addressById.keys()) {
          if (!wanted.has(id)) addressById.delete(id);
        }
        // Nothing searchable: a mailbox being emptied still opens, so it reads as
        // empty; anything the caller can't read stays a 403.
        if (addressById.size === 0) {
          // eslint-disable-next-line no-await-in-loop -- stop at the first unreadable id
          for (const id of wanted) await requirePerm(db, user.id, id, Perm.READ);
        }
      }
      if (addressById.size === 0) {
        return c.json({ results: [], hasMore: false } satisfies SearchResultsDto);
      }

      const { sql, binds } = buildSearchQuery(f, [...addressById.keys()], user.id);
      const rows = await c.env.DB.prepare(sql)
        .bind(...binds)
        .all<SearchRow>();
      const all = rows.results ?? [];
      const hasMore = all.length > f.limit;
      const page = hasMore ? all.slice(0, f.limit) : all;

      const results = page.map((row) => ({
        messageId: row.messageId,
        threadId: row.threadId,
        mailboxId: row.mailboxId,
        mailboxAddress: addressById.get(row.mailboxId) ?? "",
        subject: row.subject,
        snippet: row.snippet,
        fromName: row.fromName,
        fromAddr: row.fromAddr,
        toAddrs: JSON.parse(row.toAddrs) as SearchResultDto["toAddrs"],
        direction: row.direction,
        flags: row.flags,
        hasAttachments: row.hasAttachments === 1,
        receivedAt: row.receivedAt ? new Date(row.receivedAt * 1000).toISOString() : null,
        sentAt: row.sentAt ? new Date(row.sentAt * 1000).toISOString() : null,
        trashed: row.trashed === 1,
        spam: row.spam === 1,
        dmarcPass: row.dmarcPass === 1,
      }));

      return c.json({ results, hasMore } satisfies SearchResultsDto);
    });

  return r;
}
