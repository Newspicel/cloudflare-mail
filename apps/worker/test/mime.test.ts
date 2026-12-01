import { normalizeSubject } from "@cfmail/shared/subject";
import { describe, expect, it } from "vitest";
import type { ParsedEmail } from "../src/mail/mime.ts";
import {
  addrsToText,
  bodyForIndex,
  buildMime,
  buildThreadingHeaders,
  extractUnsubscribe,
  flattenAddrs,
  htmlToText,
  isAutoReply,
  snippet,
} from "../src/mail/mime.ts";

describe("normalizeSubject", () => {
  it("strips repeated reply/forward prefixes and lowercases", () => {
    expect(normalizeSubject("Re: Hello")).toBe("hello");
    expect(normalizeSubject("RE: FWD: Quarterly Report")).toBe("quarterly report");
    expect(normalizeSubject("Fw: AW: WG: thread")).toBe("thread");
  });

  it("trims surrounding whitespace before stripping", () => {
    expect(normalizeSubject("   Re:   Padded  ")).toBe("padded");
  });

  it("leaves words that merely start with a prefix alone", () => {
    expect(normalizeSubject("Research paper")).toBe("research paper");
    expect(normalizeSubject("Forwarding address change")).toBe("forwarding address change");
  });
});

describe("snippet", () => {
  it("collapses whitespace and trims", () => {
    expect(snippet("  hello\n\tworld   again ")).toBe("hello world again");
  });

  it("truncates to the requested length", () => {
    expect(snippet("abcdefghij", 4)).toBe("abcd");
  });

  it("defaults to a 180-char cap", () => {
    expect(snippet("x".repeat(500))).toHaveLength(180);
  });
});

describe("htmlToText", () => {
  it("drops script/style blocks entirely", () => {
    expect(htmlToText("<p>Hello <b>world</b></p><script>alert(1)</script>")).toBe("Hello world");
    expect(htmlToText("<style>.x{color:red}</style><div>Body</div>")).toBe("Body");
  });

  it("turns block-level tags into newlines", () => {
    expect(htmlToText("<p>One</p><p>Two</p>")).toBe("One\nTwo");
    expect(htmlToText("Line<br>Break")).toBe("Line\nBreak");
  });

  it("decodes named and numeric entities", () => {
    expect(htmlToText("a &amp; b &lt;tag&gt;")).toBe("a & b <tag>");
    expect(htmlToText("&#65;&#66;&#67;")).toBe("ABC");
    expect(htmlToText(`a&#99999999;b&#55296;c&#0;d&#${"9".repeat(400)};e&#x110000;f`)).toBe(
      "a�b�c�d�e�f",
    );
  });

  it("decodes hex references and the full HTML 4 named set", () => {
    expect(htmlToText("don&#x27;t &#X2014; Pr&uuml;fung &Auml;rger &euro;5 &mdash; &rsquo;")).toBe(
      "don't — Prüfung Ärger €5 — ’",
    );
    expect(htmlToText("&AMP; &lt;&#38;lt;&gt;")).toBe("& <&lt;>");
  });

  it("leaves unknown names as written and drops invisible preheader padding", () => {
    expect(htmlToText("a &bogus; b")).toBe("a &bogus; b");
    expect(htmlToText("Hi&nbsp;&zwnj;&#847;&shy;&#8203;there")).toBe("Hi there");
    expect(htmlToText("Sale&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;now")).toBe("Sale now");
  });

  it("keeps joiners that are part of a word or an emoji", () => {
    expect(htmlToText("<p>\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645</p>")).toBe(
      "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645",
    );
    expect(htmlToText("<p>\u{1F468}&zwj;\u{1F469}&zwj;\u{1F467}</p>")).toBe(
      "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}",
    );
    expect(htmlToText("\u{1F469}\u{1F3FD}&zwj;\u{1F4BB}")).toBe(
      "\u{1F469}\u{1F3FD}\u200d\u{1F4BB}",
    );
  });

  it("strips HTML comments", () => {
    expect(htmlToText("<!-- hidden -->visible")).toBe("visible");
  });
});

describe("bodyForIndex", () => {
  it("prefers the trimmed text part", () => {
    expect(bodyForIndex("  plain text  ", "<p>html</p>")).toBe("plain text");
  });

  it("falls back to html when text is empty", () => {
    expect(bodyForIndex("", "<p>html body</p>")).toBe("html body");
    expect(bodyForIndex(null, "<div>fallback</div>")).toBe("fallback");
  });

  it("returns empty string when both are missing", () => {
    expect(bodyForIndex(null, null)).toBe("");
  });
});

describe("flattenAddrs", () => {
  it("expands groups into their members and drops address-less entries", () => {
    expect(
      flattenAddrs([
        {
          name: "Team",
          group: [
            { name: "A", address: "a@x.com" },
            { name: "", address: "b@y.com" },
          ],
        },
        { name: "undisclosed-recipients", group: [] },
        { name: "", address: "c@z.com" },
      ]),
    ).toEqual([{ name: "A", address: "a@x.com" }, { address: "b@y.com" }, { address: "c@z.com" }]);
    expect(flattenAddrs(undefined)).toEqual([]);
  });
});

describe("addrsToText", () => {
  it("flattens names and addresses into searchable text", () => {
    expect(addrsToText([{ name: "Bob", address: "bob@x.com" }, { address: "c@x.com" }])).toBe(
      "Bob bob@x.com c@x.com",
    );
  });

  it("skips missing names", () => {
    expect(addrsToText([{ address: "a@x.com" }])).toBe("a@x.com");
  });
});

const parsed = (headers: { key: string; value: string }[]) =>
  ({ headers }) as unknown as ParsedEmail;

describe("extractUnsubscribe", () => {
  it("reads RFC 2369/8058 headers case-insensitively and trims", () => {
    expect(
      extractUnsubscribe(
        parsed([
          { key: "List-Unsubscribe", value: "  <mailto:u@x.com>  " },
          { key: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
        ]),
      ),
    ).toEqual({
      listUnsubscribe: "<mailto:u@x.com>",
      listUnsubscribePost: "List-Unsubscribe=One-Click",
    });
  });

  it("returns nulls when the headers are absent", () => {
    expect(extractUnsubscribe(parsed([]))).toEqual({
      listUnsubscribe: null,
      listUnsubscribePost: null,
    });
  });
});

describe("buildThreadingHeaders", () => {
  it("always sets Message-ID", () => {
    expect(buildThreadingHeaders({ messageId: "<a@x>" })).toEqual({ "Message-ID": "<a@x>" });
  });

  it("includes In-Reply-To and joined References when present", () => {
    expect(
      buildThreadingHeaders({
        messageId: "<c@x>",
        inReplyTo: "<b@x>",
        references: ["<a@x>", "<b@x>"],
      }),
    ).toEqual({
      "Message-ID": "<c@x>",
      "In-Reply-To": "<b@x>",
      References: "<a@x> <b@x>",
    });
  });

  it("omits References when the list is empty", () => {
    expect(buildThreadingHeaders({ messageId: "<a@x>", references: [] })).toEqual({
      "Message-ID": "<a@x>",
    });
  });
});

const mail = (subject: string, headers: Record<string, string> = {}) =>
  ({
    subject,
    headers: Object.entries(headers).map(([key, value]) => ({ key, value })),
  }) as unknown as ParsedEmail;

describe("isAutoReply", () => {
  it("catches Exchange's out-of-office reply (auto-generated + responder subject)", () => {
    expect(
      isAutoReply(
        mail("Réponse automatique\u00a0: Wohnung Düdingen", {
          "auto-submitted": "auto-generated",
          "x-ms-exchange-generated-message-source": "Mailbox Rules Agent",
        }),
      ),
    ).toBe(true);
  });

  it("trusts RFC 3834 and the X-Autoreply family regardless of subject", () => {
    expect(isAutoReply(mail("Re: hi", { "auto-submitted": "auto-replied" }))).toBe(true);
    expect(isAutoReply(mail("Re: hi", { "x-autoreply": "yes" }))).toBe(true);
    expect(isAutoReply(mail("Re: hi", { precedence: "auto_reply" }))).toBe(true);
  });

  it("does not take an auto-generated notification for an auto-reply", () => {
    expect(isAutoReply(mail("Your invoice", { "auto-submitted": "auto-generated" }))).toBe(false);
    expect(isAutoReply(mail("Re: Out of office plans for next week"))).toBe(false);
  });
});

describe("buildMime", () => {
  // mimetext rejects a plain-string Reply-To, which used to fail every send
  // from a mailbox with one configured (and every rule forward).
  it("writes a Reply-To header", () => {
    const raw = buildMime({
      from: { name: "Team", address: "team@example.com" },
      to: [{ address: "someone@elsewhere.test" }],
      replyTo: "help@example.com",
      messageId: "<m1@example.com>",
      subject: "Hi",
      text: "hello",
    });
    expect(raw).toMatch(/^Reply-To: <?help@example\.com>?\r?$/m);
  });
});
