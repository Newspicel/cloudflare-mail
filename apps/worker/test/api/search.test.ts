import { attachment, folder, mailbox, message, thread, threadFolder } from "@cfmail/db/schema";
import { Flag } from "@cfmail/shared/flags";
import { Perm } from "@cfmail/shared/permissions";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { searchRoutes } from "../../src/api/search.ts";
import { applyMigrationsOnce, db, e, mountApp, request, resetDb } from "../support/app.ts";
import {
  grantMember,
  MAILBOX_ID,
  member,
  OTHER_MAILBOX_ID,
  outsider,
  owner,
  seedBase,
} from "../support/seed.ts";

const asOwner = () => mountApp(searchRoutes, owner);

let seq = 0;

// Insert a thread + message with explicit search-relevant fields. The FTS
// triggers index subject/snippet/body/from/to on insert, so the message becomes
// searchable immediately.
async function seedMessage(
  over: {
    mailboxId?: string;
    subject?: string;
    snippet?: string;
    bodyText?: string;
    fromAddr?: string;
    fromName?: string;
    toText?: string;
    direction?: "in" | "out";
    flags?: number;
    trashed?: boolean;
    spam?: boolean;
    receivedAt?: Date;
  } = {},
): Promise<{ threadId: string; messageId: string }> {
  const mailboxId = over.mailboxId ?? MAILBOX_ID;
  const threadId = `s-thread-${++seq}`;
  const messageId = `s-msg-${seq}`;
  await db()
    .insert(thread)
    .values({
      id: threadId,
      mailboxId,
      subjectNorm: over.subject ?? "subject",
      msgCount: 1,
      trashed: over.trashed ?? false,
      spam: over.spam ?? false,
    });
  await db()
    .insert(message)
    .values({
      id: messageId,
      mailboxId,
      threadId,
      direction: over.direction ?? "in",
      fromAddr: over.fromAddr ?? "sender@elsewhere.test",
      fromName: over.fromName ?? "Sender",
      toText: over.toText ?? "team@example.com",
      subject: over.subject ?? "subject",
      snippet: over.snippet ?? "snippet",
      bodyText: over.bodyText ?? "body",
      flags: over.flags ?? 0,
      receivedAt: over.receivedAt ?? new Date(),
    });
  return { threadId, messageId };
}

async function markPurge(mailboxId: string, kind: "empty" | "delete"): Promise<void> {
  await db()
    .update(mailbox)
    .set({ pendingPurge: kind, pendingPurgeAt: new Date() })
    .where(eq(mailbox.id, mailboxId));
}

interface SearchBody {
  results: {
    messageId: string;
    mailboxId: string;
    mailboxAddress: string;
    trashed: boolean;
    spam: boolean;
  }[];
  hasMore: boolean;
}

async function searchIds(qs: string): Promise<string[]> {
  const body = (await (await request(asOwner(), "GET", `/?${qs}`)).json()) as SearchBody;
  return body.results.map((r) => r.messageId).toSorted();
}

beforeAll(applyMigrationsOnce);
beforeEach(async () => {
  await resetDb();
  await seedBase(db());
});

describe("search", () => {
  it("401s an anonymous caller", async () => {
    const res = await request(mountApp(searchRoutes, null), "GET", "/");
    expect(res.status).toBe(401);
  });

  it("400s invalid filters (malformed after date)", async () => {
    const res = await request(asOwner(), "GET", "/?after=notadate");
    expect(res.status).toBe(400);
  });

  it("400s invalid filters (limit out of range)", async () => {
    const res = await request(asOwner(), "GET", "/?limit=999");
    expect(res.status).toBe(400);
  });

  it("reads after/before as whole days in the searcher's zone, UTC without one", async () => {
    const noon = await seedMessage({ receivedAt: new Date("2026-12-01T20:00:00Z") });
    const lateLocal = await seedMessage({ receivedAt: new Date("2026-12-02T05:00:00Z") });
    const eveBefore = await seedMessage({ receivedAt: new Date("2026-12-01T06:00:00Z") });
    const day = "after=2026-12-01&before=2026-12-01";
    expect(await searchIds(`${day}&tz=America/Los_Angeles`)).toEqual(
      [noon.messageId, lateLocal.messageId].toSorted(),
    );
    const utc = [noon.messageId, eveBefore.messageId].toSorted();
    expect(await searchIds(day)).toEqual(utc);
    expect(await searchIds(`${day}&tz=Not/AZone`)).toEqual(utc);
  });

  it("full-text matches a message by subject", async () => {
    await seedMessage({ subject: "Quarterly revenue report" });
    const res = await request(asOwner(), "GET", "/?q=quarterly");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SearchBody;
    expect(body.results).toHaveLength(1);
    expect(body.results[0]?.mailboxAddress).toBe("team@example.com");
    expect(body.hasMore).toBe(false);
  });

  it("runs a metadata-only query (no text) returning all readable messages", async () => {
    await seedMessage({ subject: "alpha" });
    await seedMessage({ subject: "beta" });
    const res = await request(asOwner(), "GET", "/");
    const body = (await res.json()) as SearchBody;
    expect(body.results).toHaveLength(2);
  });

  it("returns empty (200) for a caller with no readable mailboxes", async () => {
    const res = await request(mountApp(searchRoutes, outsider), "GET", "/?q=anything");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SearchBody;
    expect(body.results).toEqual([]);
    expect(body.hasMore).toBe(false);
  });

  it("403s when scoping to a mailbox the caller can't read", async () => {
    const res = await request(asOwner(), "GET", "/?mailboxId=does-not-exist");
    expect(res.status).toBe(403);
  });

  it("403s a member scoping to a mailbox outside their grant", async () => {
    await grantMember(db(), Perm.READ, MAILBOX_ID);
    const res = await request(
      mountApp(searchRoutes, member),
      "GET",
      `/?mailboxId=${OTHER_MAILBOX_ID}`,
    );
    expect(res.status).toBe(403);
  });

  it("scopes results to the requested mailbox", async () => {
    await seedMessage({ mailboxId: MAILBOX_ID, subject: "shared topic" });
    await seedMessage({ mailboxId: OTHER_MAILBOX_ID, subject: "shared topic" });
    const res = await request(asOwner(), "GET", `/?q=shared&mailboxId=${MAILBOX_ID}`);
    const body = (await res.json()) as SearchBody;
    expect(body.results).toHaveLength(1);
    expect(body.results[0]?.mailboxId).toBe(MAILBOX_ID);
  });

  it("lets a member with READ search their granted mailbox", async () => {
    await grantMember(db(), Perm.READ, MAILBOX_ID);
    await seedMessage({ mailboxId: MAILBOX_ID, subject: "grant visible" });
    const res = await request(mountApp(searchRoutes, member), "GET", "/?q=visible");
    const body = (await res.json()) as SearchBody;
    expect(body.results).toHaveLength(1);
  });

  it("paginates with a hasMore flag", async () => {
    await Promise.all([0, 1, 2].map((i) => seedMessage({ subject: `page item ${i}` })));
    const first = await request(asOwner(), "GET", "/?q=item&limit=2&page=0");
    const firstBody = (await first.json()) as SearchBody;
    expect(firstBody.results).toHaveLength(2);
    expect(firstBody.hasMore).toBe(true);

    const second = await request(asOwner(), "GET", "/?q=item&limit=2&page=1");
    const secondBody = (await second.json()) as SearchBody;
    expect(secondBody.results).toHaveLength(1);
    expect(secondBody.hasMore).toBe(false);
  });

  it("filters by folder (spam excluded from the default 'any' view)", async () => {
    await seedMessage({ subject: "ham message" });
    await seedMessage({ subject: "spam message", spam: true });
    const any = await request(asOwner(), "GET", "/?q=message");
    expect(((await any.json()) as SearchBody).results).toHaveLength(1);

    const spam = await request(asOwner(), "GET", "/?q=message&folder=spam");
    const hits = ((await spam.json()) as SearchBody).results;
    expect(hits.map((r) => [r.spam, r.trashed])).toEqual([[true, false]]);
  });

  it("reports a whole-thread trash on the hit, not only a per-message flag", async () => {
    await seedMessage({ subject: "binned message", trashed: true });
    const res = await request(asOwner(), "GET", "/?q=binned&folder=trash");
    const hits = ((await res.json()) as SearchBody).results;
    expect(hits.map((r) => [r.trashed, r.spam])).toEqual([[true, false]]);
  });

  it("matches the folder views: no trashed messages, filed threads or spam in active folders", async () => {
    const live = await seedMessage({ subject: "folder probe" });
    const binned = await seedMessage({ subject: "folder probe", flags: Flag.TRASH });
    const filed = await seedMessage({ subject: "folder probe" });
    await db().insert(folder).values({ id: "f-kept", userId: owner.id, name: "Kept" });
    await db()
      .insert(threadFolder)
      .values({ userId: owner.id, threadId: filed.threadId, folderId: "f-kept" });
    await seedMessage({
      subject: "folder probe",
      direction: "out",
      spam: true,
      flags: Flag.STARRED,
    });
    const sent = await seedMessage({ subject: "folder probe", direction: "out" });

    expect(await searchIds("q=probe&folder=inbox")).toEqual([live.messageId]);
    expect(await searchIds("q=probe&folder=sent")).toEqual([sent.messageId]);
    expect(await searchIds("q=probe&folder=marked")).toEqual([]);
    expect(await searchIds("q=probe&folder=trash")).toEqual([binned.messageId]);
    expect(await searchIds("q=probe")).toEqual(
      [live.messageId, filed.messageId, sent.messageId].toSorted(),
    );
  });

  it("counts real attachments, not cid-embedded images", async () => {
    const logo = await seedMessage({ subject: "logo" });
    const pdf = await seedMessage({ subject: "pdf" });
    const att = { contentType: "image/png", sizeBytes: 1, inline: true };
    await db()
      .insert(attachment)
      .values([
        {
          ...att,
          id: "a-logo",
          messageId: logo.messageId,
          filename: "logo.png",
          r2Key: "k1",
          contentId: "<logo@x>",
        },
        {
          ...att,
          id: "a-pdf",
          messageId: pdf.messageId,
          filename: "a.pdf",
          r2Key: "k2",
          contentId: null,
        },
      ]);
    expect(await searchIds("hasAttachment=true")).toEqual([pdf.messageId]);
    const all = (await (await request(asOwner(), "GET", "/")).json()) as {
      results: { messageId: string; hasAttachments: boolean }[];
    };
    expect(all.results.filter((r) => r.hasAttachments).map((r) => r.messageId)).toEqual([
      pdf.messageId,
    ]);
  });

  it("filters by direction", async () => {
    await seedMessage({ subject: "inbound note", direction: "in" });
    await seedMessage({ subject: "outbound note", direction: "out" });
    const res = await request(asOwner(), "GET", "/?q=note&direction=out");
    const body = (await res.json()) as SearchBody;
    expect(body.results).toHaveLength(1);
    expect(body.results[0]?.messageId).toBeDefined();
  });

  it("keeps the index in step through an edit and a delete", async () => {
    const kept = await seedMessage({ subject: "quarterly report" });
    const gone = await seedMessage({ subject: "quarterly draft" });
    await db()
      .update(message)
      .set({ subject: "annual report" })
      .where(eq(message.id, kept.messageId));
    await db().delete(message).where(eq(message.id, gone.messageId));

    const quarterly = await request(asOwner(), "GET", "/?q=quarterly");
    expect(((await quarterly.json()) as SearchBody).results).toHaveLength(0);
    const annual = await request(asOwner(), "GET", "/?q=annual");
    expect(((await annual.json()) as SearchBody).results.map((r) => r.messageId)).toEqual([
      kept.messageId,
    ]);
    const { results } = await e.DB.prepare(
      "SELECT (SELECT count(*) FROM message_fts) AS fts, (SELECT count(*) FROM message_fts_map) AS map",
    ).all<{ fts: number; map: number }>();
    expect(results[0]).toEqual({ fts: 1, map: 1 });
  });

  it("leaves out mailboxes being emptied or deleted", async () => {
    await seedMessage({ mailboxId: MAILBOX_ID, subject: "kept" });
    await seedMessage({ mailboxId: OTHER_MAILBOX_ID, subject: "going" });
    await markPurge(OTHER_MAILBOX_ID, "empty");
    const all = await request(asOwner(), "GET", "/");
    expect(((await all.json()) as SearchBody).results.map((r) => r.mailboxId)).toEqual([
      MAILBOX_ID,
    ]);
    // Scoped to the emptying mailbox: it still opens, so it reads as empty.
    const scoped = await request(asOwner(), "GET", `/?mailboxId=${OTHER_MAILBOX_ID}`);
    expect(scoped.status).toBe(200);
    expect(((await scoped.json()) as SearchBody).results).toEqual([]);

    await markPurge(OTHER_MAILBOX_ID, "delete");
    const gone = await request(asOwner(), "GET", `/?mailboxId=${OTHER_MAILBOX_ID}`);
    expect(gone.status).toBe(403);
  });

  it("ignores a membership without READ", async () => {
    await grantMember(db(), Perm.WRITE, MAILBOX_ID);
    await seedMessage({ mailboxId: MAILBOX_ID, subject: "private" });
    const res = await request(mountApp(searchRoutes, member), "GET", "/");
    expect(((await res.json()) as SearchBody).results).toEqual([]);
  });
});

async function ids(qs: string): Promise<string[]> {
  const res = await request(asOwner(), "GET", `/?${qs}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as SearchBody).results.map((r) => r.messageId);
}

describe("search text tokenization", () => {
  it("matches non-ASCII words, folding diacritics like the index does", async () => {
    const de = await seedMessage({ bodyText: "Ihre Rechnung für März" });
    const ru = await seedMessage({ subject: "Привет из Москвы" });
    await seedMessage({ subject: "unrelated" });
    expect(await ids(`q=${encodeURIComponent("Rechnung März")}`)).toEqual([de.messageId]);
    expect(await ids("q=marz")).toEqual([de.messageId]);
    expect(await ids(`q=${encodeURIComponent("привет")}`)).toEqual([ru.messageId]);
  });

  it("finds a short CJK word at the start of a run", async () => {
    const ja = await seedMessage({ subject: "東京の会議について" });
    const zh = await seedMessage({ bodyText: "你好世界" });
    expect(await ids(`q=${encodeURIComponent("東京")}`)).toEqual([ja.messageId]);
    expect(await ids(`q=${encodeURIComponent("你好")}`)).toEqual([zh.messageId]);
  });

  it("finds an email address as a phrase, on the From filter only", async () => {
    const a = await seedMessage({ fromAddr: "alice@example.org", toText: "carol@x.test" });
    await seedMessage({ fromAddr: "bob@example.org", toText: "alice@example.org" });
    expect(await ids("from=alice@example.org")).toEqual([a.messageId]);
  });

  it("returns nothing, not everything, for text with no searchable terms", async () => {
    await seedMessage({ subject: "alpha" });
    await seedMessage({ subject: "beta" });
    expect(await ids(`q=${encodeURIComponent("@@ ---")}`)).toEqual([]);
    expect(await ids(`subject=${encodeURIComponent("…")}`)).toEqual([]);
  });

  it("applies a negative-only query as an exclusion", async () => {
    await seedMessage({ subject: "alpha report" });
    const b = await seedMessage({ subject: "beta report" });
    expect(await ids("q=-alpha")).toEqual([b.messageId]);
  });

  it("treats FTS operator words as plain terms", async () => {
    const m = await seedMessage({ subject: "black or white" });
    expect(await ids("q=NOT")).toEqual([]);
    expect(await ids(`q=${encodeURIComponent("black OR")}`)).toEqual([m.messageId]);
  });
});

async function seedCombo() {
  const a = await seedMessage({
    subject: "QA release notes",
    fromAddr: "lead@acme.test",
    fromName: "Zoë Lead",
    toText: "team@example.com",
    bodyText: "ship the follow-up today",
  });
  const b = await seedMessage({
    subject: "QA release notes",
    fromAddr: "other@zeta.test",
    fromName: "Other",
    toText: "Ops <ops@example.com>",
    bodyText: "near and far",
  });
  const c = await seedMessage({
    subject: "attachments review",
    fromAddr: "lead@acme.test",
    fromName: "Zoë Lead",
    toText: "ops@example.com",
    bodyText: "QA sign-off",
  });
  return { a: a.messageId, b: b.messageId, c: c.messageId };
}
const qs = (p: Record<string, string>) => new URLSearchParams(p).toString();
const sorted = (...xs: string[]) => xs.toSorted();

describe("search combining free text with field filters", () => {
  it("ANDs every pair of q, from, to and subject, and all four together", async () => {
    const { a, b, c } = await seedCombo();
    const cases: [Record<string, string>, string[]][] = [
      [{ q: "QA", from: "lead@acme.test" }, [a, c]],
      [{ q: "QA", to: "ops" }, [b, c]],
      [{ q: "QA", subject: "release" }, [a, b]],
      [{ from: "lead", to: "ops" }, [c]],
      [{ from: "lead", subject: "attachments" }, [c]],
      [{ to: "team", subject: "release" }, [a]],
      [{ q: "QA", from: "lead", to: "ops" }, [c]],
      [{ q: "QA", from: "lead", to: "team", subject: "release" }, [a]],
      [{ q: "QA", from: "lead", to: "team", subject: "attachments" }, []],
      [{ q: "QA -ship", from: "lead" }, [c]],
      [{ q: "QA", searchIn: "subject", from: "other" }, [b]],
    ];
    for (const [p, want] of cases) {
      // oxlint-disable-next-line no-await-in-loop
      expect(await ids(qs(p)), qs(p)).toEqual(sorted(...want));
    }
  });

  it("keeps quotes, hyphens, @, non-ASCII letters and operator words literal in any combination", async () => {
    const { a, b, c } = await seedCombo();
    const cases: [Record<string, string>, string[]][] = [
      [{ q: '"QA"', from: "zoë" }, [a, c]],
      [{ q: "follow-up", from: '"lead@acme.test"' }, [a]],
      [{ q: "sign-off", to: "ops@example.com", subject: "attachments" }, [c]],
      [{ q: "NEAR", from: "other" }, [b]],
      [{ q: "AND", to: "ops", subject: "release" }, [b]],
      [{ q: "OR", from: "lead" }, []],
      [{ q: "NOT", subject: "attachments" }, []],
      [{ q: "NOT", subject: "QA" }, [a, b]],
      [{ q: "QA", from: "AND", to: "OR", subject: "NEAR" }, []],
      [{ q: "(QA", from: "lead)", subject: "{release}" }, [a]],
      [{ q: "QA*", to: "^team:" }, [a]],
    ];
    for (const [p, want] of cases) {
      // oxlint-disable-next-line no-await-in-loop
      expect(await ids(qs(p)), qs(p)).toEqual(sorted(...want));
    }
  });
});
