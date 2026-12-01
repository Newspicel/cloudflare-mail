// FTS5 search query builder, shared by every transport that searches mail: the
// REST endpoint (api/search.ts) and the MCP tool surface (mcp/store.ts). Only
// the SQL lives here — scoping a caller to the mailboxes it may read, and
// shaping rows for the wire, stay with the transport.

import { Flag } from "@cfmail/shared/flags";
import type { SearchFilters, SearchIn } from "@cfmail/shared/schemas";
import { localDayRange } from "@cfmail/shared/tz";

// Message-level mirrors of thread-ops' view predicates, so a hit in a folder is
// a message that folder's view shows.
const LIVE = `(m.flags & ${Flag.TRASH}) = 0`;
const ACTIVE = "t.trashed = 0 AND t.spam = 0";
const NOT_FILED =
  "NOT EXISTS (SELECT 1 FROM thread_folder tf WHERE tf.thread_id = t.id AND tf.user_id = ?)";
// A cid-referenced inline part is an embedded image, not an attachment — the
// reader's rule.
const ATTACHED =
  "EXISTS (SELECT 1 FROM attachment a WHERE a.message_id = m.id AND NOT (a.inline = 1 AND a.content_id IS NOT NULL))";

// Cap tokens per field and skip prefix (`*`) globbing on very short tokens —
// otherwise `q=a b c …` forces broad prefix scans over all readable body text.
const MAX_TOKENS = 16;
const MIN_PREFIX_LEN = 3;
// unicode61 doesn't split CJK, so a whole run is one token and a word is only
// found as its prefix. One such character carries a word's worth of meaning.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export const SEARCH_SELECT_COLS = `m.id AS messageId,
       m.thread_id AS threadId,
       m.mailbox_id AS mailboxId,
       m.subject AS subject,
       m.snippet AS snippet,
       m.from_name AS fromName,
       m.from_addr AS fromAddr,
       m.to_addrs AS toAddrs,
       m.direction AS direction,
       m.flags AS flags,
       m.received_at AS receivedAt,
       m.sent_at AS sentAt,
       t.trashed AS trashed,
       t.spam AS spam,
       coalesce(json_extract(m.spam_auth, '$.dmarc') = 'pass', 0) AS dmarcPass`;

export interface SearchRow {
  messageId: string;
  threadId: string;
  mailboxId: string;
  subject: string;
  snippet: string;
  fromName: string | null;
  fromAddr: string;
  toAddrs: string;
  direction: "in" | "out";
  flags: number;
  hasAttachments: number;
  receivedAt: number | null;
  sentAt: number | null;
  trashed: number;
  spam: number;
  dmarcPass: number;
}

// Compose the statement for one search over `mailboxIds` by `userId` (whose
// filing hides threads from the active folders). Selects `limit + 1` rows so
// the caller can tell whether another page exists without a count.
export function buildSearchQuery(
  f: SearchFilters,
  mailboxIds: string[],
  userId: string,
): { sql: string; binds: (string | number)[] } {
  const { match, exclude, never } = buildMatch(f);
  const binds: (string | number)[] = [];

  // WHERE clauses shared by both query shapes (text-search vs metadata-only).
  const where: string[] = [`m.mailbox_id IN (${mailboxIds.map(() => "?").join(",")})`];
  binds.push(...mailboxIds);

  applyFilters(f, userId, where, binds);
  if (never) where.push("0");
  if (exclude) {
    where.push("m.id NOT IN (SELECT message_id FROM message_fts WHERE message_fts MATCH ?)");
    binds.push(exclude);
  }

  const date = "coalesce(m.received_at, m.sent_at)";
  const orderBy =
    f.sort === "relevance" && match
      ? `bm25(message_fts), ${date} DESC`
      : f.sort === "oldest"
        ? `${date} ASC`
        : `${date} DESC`;

  let sql: string;
  if (match) {
    where.unshift("message_fts MATCH ?");
    binds.unshift(match);
    sql = `SELECT ${SEARCH_SELECT_COLS}, (${ATTACHED}) AS hasAttachments
               FROM message_fts f
               JOIN message m ON m.id = f.message_id
               JOIN thread t ON t.id = m.thread_id
              WHERE ${where.join(" AND ")}
              ORDER BY ${orderBy}
              LIMIT ? OFFSET ?`;
  } else {
    sql = `SELECT ${SEARCH_SELECT_COLS}, (${ATTACHED}) AS hasAttachments
               FROM message m
               JOIN thread t ON t.id = m.thread_id
              WHERE ${where.join(" AND ")}
              ORDER BY ${orderBy}
              LIMIT ? OFFSET ?`;
  }
  binds.push(f.limit + 1, f.page * f.limit);

  return { sql, binds };
}

// Append metadata WHERE clauses + their bind params (folder, direction, dates,
// attachments). Mutates `where`/`binds` in place.
function applyFilters(
  f: SearchFilters,
  userId: string,
  where: string[],
  binds: (string | number)[],
): void {
  switch (f.folder) {
    case "inbox":
      where.push("m.direction = 'in'", LIVE, ACTIVE, NOT_FILED);
      binds.push(userId);
      break;
    case "sent":
      where.push("m.direction = 'out'", LIVE, ACTIVE, NOT_FILED);
      binds.push(userId);
      break;
    case "marked":
      where.push(`(m.flags & ${Flag.STARRED}) = ${Flag.STARRED}`, LIVE, ACTIVE, NOT_FILED);
      binds.push(userId);
      break;
    case "spam":
      where.push("t.spam = 1", "t.trashed = 0");
      break;
    case "trash":
      where.push(`(t.trashed = 1 OR (t.spam = 0 AND (m.flags & ${Flag.TRASH}) = ${Flag.TRASH}))`);
      break;
    default:
      // Every folder, custom ones included: only trash and spam stay out.
      where.push(LIVE, ACTIVE);
  }

  if (f.direction) {
    where.push("m.direction = ?");
    binds.push(f.direction);
  }
  if (f.hasAttachment) where.push(ATTACHED);
  if (f.after) {
    where.push("coalesce(m.received_at, m.sent_at) >= ?");
    binds.push(Math.floor(localDayRange(f.after, f.tz).start / 1000));
  }
  if (f.before) {
    where.push("coalesce(m.received_at, m.sent_at) < ?");
    binds.push(Math.floor(localDayRange(f.before, f.tz).end / 1000));
  }
}

const SCOPE_COLS: Record<SearchIn, string | null> = {
  all: null,
  subject: "{subject}",
  from: "{from_text to_text}",
  body: "{body snippet}",
};

// The text side of a search. `match` is a positive FTS5 expression; `exclude`
// is the negative one when there is nothing positive to subtract it from (FTS5
// has no unary NOT); `never` means the caller typed text that can't match
// anything, which must not widen into "every message".
interface TextQuery {
  match?: string;
  exclude?: string;
  never?: boolean;
}

function buildMatch(f: SearchFilters): TextQuery {
  const { positives, negatives } = splitQuery(f.q);
  const clauses: string[] = [];
  let never = !!f.q.trim() && !positives.length && !negatives.length;

  if (positives.length) {
    const scope = SCOPE_COLS[f.searchIn];
    const group = positives.join(" ");
    clauses.push(scope ? `${scope} : (${group})` : group);
  }
  for (const [value, col] of [
    [f.from, "{from_text}"],
    [f.to, "{to_text}"],
    [f.subject, "{subject}"],
  ] as const) {
    const terms = tokensOf(value);
    if (terms.length) clauses.push(`${col} : (${terms.join(" ")})`);
    else if (value?.trim()) never = true;
  }

  if (never) return { never };
  const excludes = [...negatives, ...tokensOf(f.exclude)].join(" OR ");
  if (!clauses.length) return excludes ? { exclude: excludes } : {};
  const core = clauses.join(" AND ");
  return { match: excludes ? `(${core}) NOT (${excludes})` : core };
}

// One user term as a quoted FTS5 string, so AND/OR/NOT/NEAR and punctuation stay
// literal. FTS5 runs the index's own tokenizer (unicode61, diacritics folded) on
// it: "März" matches "marz", and "alice@example.com" becomes the phrase "alice
// example com". A long enough last token gets a prefix match; shorter ones match
// exactly to avoid fanning out across the whole index, except CJK (see CJK). Null
// when the term has no letter or digit.
function ftsTerm(raw: string): string | null {
  const parts = raw
    .toLowerCase()
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter((p) => /[\p{L}\p{N}]/u.test(p));
  const last = parts.at(-1);
  if (!last) return null;
  const prefix = [...last].length >= MIN_PREFIX_LEN || CJK.test(last);
  return `"${parts.join(" ")}"${prefix ? "*" : ""}`;
}

// Split a query into positive terms and `-`-prefixed negatives.
function splitQuery(q: string): { positives: string[]; negatives: string[] } {
  const positives: string[] = [];
  const negatives: string[] = [];
  for (const raw of q.split(/\s+/)) {
    if (!raw) continue;
    if (positives.length + negatives.length >= MAX_TOKENS) break;
    const neg = raw.startsWith("-");
    const term = ftsTerm(neg ? raw.slice(1) : raw);
    if (term) (neg ? negatives : positives).push(term);
  }
  return { positives, negatives };
}

function tokensOf(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/\s+/)
    .map(ftsTerm)
    .filter((t): t is string => t !== null)
    .slice(0, MAX_TOKENS);
}
