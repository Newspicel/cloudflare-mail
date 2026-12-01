import { ATTACHMENT_LIMITS } from "@cfmail/shared/limits";
import { Perm } from "@cfmail/shared/permissions";
import { describe, expect, it } from "vitest";
import type { DraftRow, MailboxSummary, MessageRow } from "@/lib/queries.ts";
import {
  attachedBytes,
  canSend,
  committedAddresses,
  composeTitle,
  forwardedFiles,
  initialFields,
  isBlank,
  outboundAttachments,
  quoteRefFor,
  scheduleProblem,
  selfAddresses,
  sendableMailboxes,
  sendWarnings,
  threadingFor,
} from "./compose-model.ts";
import type { ComposeState } from "./compose-store.ts";
import { admitFiles, attachmentRejection, type RecipientsValue } from "./compose-utils.ts";

const message = (m: Partial<MessageRow>): MessageRow =>
  ({
    id: "m1",
    mailboxId: "mb1",
    direction: "in",
    subject: "Plans",
    fromName: "Alice",
    fromAddr: "alice@x.com",
    toAddrs: [{ address: "me@ours.com" }],
    ccAddrs: null,
    replyToAddrs: null,
    deliveredTo: null,
    messageIdHdr: "<m1@x.com>",
    references: null,
    snippet: "",
    ...m,
  }) as MessageRow;

const state = (s: Partial<ComposeState>): ComposeState => ({
  open: true,
  replyToMessage: null,
  forwardMessage: null,
  ...s,
});

const field = (input: string, ...addresses: string[]): RecipientsValue => ({
  items: addresses.map((address) => ({ address })),
  input,
});

const addrs = (v: RecipientsValue) => v.items.map((r) => r.address);

describe("initialFields: reply", () => {
  const self = selfAddresses("me@ours.com", "me+news@ours.com");

  it("answers Reply-To rather than the sender, with a Re: subject", () => {
    const rep = message({ replyToAddrs: [{ address: "support@x.com" }] });
    const f = initialFields(state({ replyToMessage: rep }), self, undefined);
    expect(addrs(f.to)).toEqual(["support@x.com"]);
    expect(f.cc.items).toEqual([]);
    expect(f.subject).toBe("Re: Plans");
    expect(f.showCc).toBe(false);
  });

  it("reply-all copies the room, honouring Reply-To and dropping every address of ours", () => {
    const rep = message({
      replyToAddrs: [{ address: "support@x.com" }],
      toAddrs: [{ address: "me+news@ours.com" }, { address: "bob@x.com" }],
      ccAddrs: [{ address: "ME@ours.com" }, { address: "Bob@x.com" }, { address: "carol@y.com" }],
    });
    const f = initialFields(state({ replyToMessage: rep, replyAll: true }), self, undefined);
    expect(addrs(f.to)).toEqual(["support@x.com"]);
    expect(addrs(f.cc)).toEqual(["alice@x.com", "bob@x.com", "carol@y.com"]);
    expect(f.showCc).toBe(true);
  });

  it("does not add a second Re:", () => {
    const f = initialFields(
      state({ replyToMessage: message({ subject: "RE: Plans" }) }),
      self,
      undefined,
    );
    expect(f.subject).toBe("RE: Plans");
  });
});

describe("initialFields: forward, draft and seed", () => {
  const none = new Set<string>();

  it("a forward starts unaddressed with a Fwd: subject", () => {
    const f = initialFields(state({ forwardMessage: message({}) }), none, "markdown");
    expect(f.to.items).toEqual([]);
    expect(f.subject).toBe("Fwd: Plans");
    expect(f.mode).toBe("markdown");
  });

  it("a reopened draft comes back as saved, its HTML body in the rich buffer", () => {
    const draft = {
      id: "d1",
      subject: "Saved",
      body: "<p>hi</p>",
      format: "html",
      toAddrs: [{ address: "a@x.com" }],
      ccAddrs: null,
      bccAddrs: [{ address: "b@x.com" }],
    } as unknown as DraftRow;
    const f = initialFields(state({ draft }), none, "text");
    expect(addrs(f.to)).toEqual(["a@x.com"]);
    expect(addrs(f.bcc)).toEqual(["b@x.com"]);
    expect(f.showCc).toBe(true);
    expect(f).toMatchObject({ subject: "Saved", mode: "html", html: "<p>hi</p>", text: "" });
  });

  it("a seeded body opens as plain text whatever the default editor", () => {
    const f = initialFields(
      state({ initialTo: ['"Doe, Jane" <Jane@x.com>'], initialBody: "Hello" }),
      none,
      "markdown",
    );
    expect(f.to.items).toEqual([{ name: "Doe, Jane", address: "jane@x.com" }]);
    expect(f).toMatchObject({ mode: "text", text: "Hello", html: "" });
  });
});

describe("quoteRefFor and forwardedFiles", () => {
  const original = [
    { id: "a1", inline: false },
    { id: "a2", inline: false },
    { id: "img", inline: true },
  ];

  it("a forward carries the original's files, minus the ones removed", () => {
    const s = state({ forwardMessage: message({ id: "f1" }) });
    expect(quoteRefFor(s, [])).toEqual({ messageId: "f1", kind: "forward" });
    const q = quoteRefFor(s, ["a2"]);
    expect(q).toEqual({ messageId: "f1", kind: "forward", omitAttachmentIds: ["a2"] });
    expect(forwardedFiles(q, original, ["a2"]).map((a) => a.id)).toEqual(["a1"]);
    expect(forwardedFiles(q, original, []).map((a) => a.id)).toEqual(["a1", "a2"]);
  });

  it("a reply quotes without carrying files", () => {
    const q = quoteRefFor(state({ replyToMessage: message({}) }), ["a1"]);
    expect(q).toEqual({ messageId: "m1", kind: "reply" });
    expect(forwardedFiles(q, original, [])).toEqual([]);
  });

  it("a reopened draft keeps the quote it saved", () => {
    const draft = { quoteMessageId: "q1", quoteKind: "forward" } as unknown as DraftRow;
    expect(quoteRefFor(state({ draft }), ["a1"])).toEqual({
      messageId: "q1",
      kind: "forward",
      omitAttachmentIds: ["a1"],
    });
    expect(quoteRefFor(state({}), [])).toBeNull();
  });
});

describe("threadingFor", () => {
  it("a reply threads under its original", () => {
    const rep = message({ messageIdHdr: "<m2@x.com>", references: ["<root@x.com>"] });
    expect(threadingFor({ replyToMessage: rep, draft: null })).toEqual({
      inReplyTo: "<m2@x.com>",
      references: ["<root@x.com>", "<m2@x.com>"],
    });
  });

  it("a fresh message has no threading", () => {
    expect(threadingFor({ replyToMessage: null, draft: null })).toEqual({
      inReplyTo: undefined,
      references: undefined,
    });
  });
});

describe("canSend", () => {
  const ok = {
    mailboxId: "mb1",
    to: field("", "a@x.com"),
    cc: field(""),
    bcc: field(""),
    uploading: 0,
    busy: false,
  };

  it("sends a valid, addressed message from a mailbox", () => {
    expect(canSend(ok)).toBe(true);
    expect(canSend({ ...ok, to: field("b@y.com") })).toBe(true);
  });

  it("is blocked by any invalid recipient, in any field, chip or typed", () => {
    expect(canSend({ ...ok, cc: field("", "bad@@address") })).toBe(false);
    expect(canSend({ ...ok, bcc: field("nope") })).toBe(false);
    expect(canSend({ ...ok, to: field("a@b", "a@x.com") })).toBe(false);
  });

  it("needs a To, a mailbox, and nothing in flight", () => {
    expect(canSend({ ...ok, to: field(""), cc: field("", "c@x.com") })).toBe(false);
    expect(canSend({ ...ok, mailboxId: null })).toBe(false);
    expect(canSend({ ...ok, uploading: 1 })).toBe(false);
    expect(canSend({ ...ok, busy: true })).toBe(false);
  });
});

describe("sendWarnings", () => {
  const base = { subject: "Hi", composed: "See you", attached: 0, blocked: [] };

  it("has nothing to say about an ordinary message", () => {
    expect(sendWarnings(base)).toEqual([]);
  });

  it("asks about a missing subject, a forgotten attachment and a blocked recipient, in order", () => {
    const titles = sendWarnings({
      subject: " ",
      composed: "Report attached.",
      attached: 0,
      blocked: ["x@spam.test"],
    }).map((w) => w.title);
    expect(titles).toEqual([
      "Send without a subject?",
      "Send without an attachment?",
      "Send to a blocked address?",
    ]);
  });

  it("counts forwarded and uploading files as attached", () => {
    expect(sendWarnings({ ...base, composed: "Anbei der Bericht", attached: 1 })).toEqual([]);
  });
});

const upload = (r2Key: string, contentId?: string) => ({
  r2Key,
  filename: r2Key,
  contentType: "image/png",
  sizeBytes: 1,
  ...(contentId ? { inline: true, contentId } : {}),
});
const mailbox = (id: string, perms: number) => ({ id, perms }) as MailboxSummary;

describe("attachments", () => {
  it("drops inline images whose <img> left the body", () => {
    expect(
      outboundAttachments(
        [upload("doc"), upload("kept", "c1"), upload("gone", "c2")],
        new Set(["c1"]),
      ),
    ).toEqual([
      { r2Key: "doc", filename: "doc", contentType: "image/png" },
      { r2Key: "kept", filename: "kept", contentType: "image/png", inline: true, contentId: "c1" },
    ]);
    expect(outboundAttachments([upload("gone", "c2")], new Set())).toBeUndefined();
  });

  it("counts only the bytes that will be sent: a deleted inline image is free again", () => {
    const sized = (a: ReturnType<typeof upload>, sizeBytes: number) => ({ ...a, sizeBytes });
    const list = [
      sized(upload("doc"), 3),
      sized(upload("kept", "c1"), 5),
      sized(upload("gone", "c2"), 7),
    ];
    expect(attachedBytes(list, new Set(["c1"]), 0)).toBe(8);
    expect(attachedBytes(list, new Set(), 0)).toBe(3);
  });

  it("holds a finished upload's bytes until it is in the list, so a batch can't overshoot", () => {
    const half = Math.floor(ATTACHMENT_LIMITS.maxTotalBytes / 2) + 1;
    expect(attachmentRejection(half, attachedBytes([], new Set(), half))).toMatch(/total/);
    expect(attachmentRejection(half, attachedBytes([], new Set(), 0))).toBeNull();
  });

  it("admits files up to the per-message count, counting slots already taken", () => {
    const files = [{ type: "image/png" }, { type: "application/pdf" }, { type: "text/plain" }];
    expect(admitFiles(files, 0)).toEqual({
      images: [files[0]],
      others: [files[1], files[2]],
      dropped: 0,
    });
    expect(admitFiles(files, ATTACHMENT_LIMITS.maxCount - 1)).toEqual({
      images: [files[0]],
      others: [],
      dropped: 2,
    });
    expect(admitFiles(files, ATTACHMENT_LIMITS.maxCount + 3).dropped).toBe(3);
  });
});

describe("small derivations", () => {
  it("only mailboxes with WRITE can send", () => {
    expect(
      sendableMailboxes([mailbox("r", Perm.READ), mailbox("w", Perm.READ | Perm.WRITE)]).map(
        (m) => m.id,
      ),
    ).toEqual(["w"]);
  });

  it("self addresses ignore plus-tags and case", () => {
    expect([...selfAddresses("Me+x@Ours.com", undefined)]).toEqual(["me@ours.com"]);
  });

  it("checks only committed chips against the blocklist, once each", () => {
    expect(
      committedAddresses(field("typed@x.com", "A@x.com"), field("", "a@x.com", "name-only")),
    ).toEqual(["a@x.com"]);
  });

  it("a blank composer is one with nothing typed, addressed or attached", () => {
    const blank = { to: field(""), cc: field(""), bcc: field(""), subject: "", bodyText: " " };
    expect(isBlank({ ...blank, attachments: 0 })).toBe(true);
    expect(isBlank({ ...blank, attachments: 1 })).toBe(false);
    expect(isBlank({ ...blank, attachments: 0, bcc: field("x@y.com") })).toBe(false);
  });

  it("titles the composer by what opened it", () => {
    expect(composeTitle(state({ replyToMessage: message({}), replyAll: true }), null)).toBe(
      "Reply all",
    );
    expect(composeTitle(state({}), { messageId: "q", kind: "forward" })).toBe("Forward");
    expect(composeTitle(state({}), null)).toBe("New message");
  });

  it("schedules only a valid time at least a minute out", () => {
    const now = Date.UTC(2026, 0, 1);
    expect(scheduleProblem(new Date(Number.NaN), now)).toMatch(/valid/);
    expect(scheduleProblem(new Date(now + 30_000), now)).toMatch(/minute/);
    expect(scheduleProblem(new Date(now + 120_000), now)).toBeNull();
  });
});
