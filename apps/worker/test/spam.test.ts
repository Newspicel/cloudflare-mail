import type { DB } from "@cfmail/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.ts";
import { hblHash } from "../src/mail/dnsbl.ts";
import type { ParsedEmail } from "../src/mail/mime.ts";
import { evaluateSpam, parseAiResponse, parseAuthResults } from "../src/mail/spam.ts";

function parsed(opts: {
  authResults?: string;
  subject?: string;
  text?: string;
  html?: string;
  from?: string;
  received?: string[];
  attachments?: { filename: string; content: Uint8Array }[];
}): ParsedEmail {
  const headers: { key: string; value: string }[] = [];
  for (const value of opts.received ?? []) headers.push({ key: "received", value });
  if (opts.authResults) headers.push({ key: "authentication-results", value: opts.authResults });
  return {
    headers,
    subject: opts.subject ?? "Hello",
    text: opts.text ?? "Just a normal message.",
    html: opts.html,
    from: { address: opts.from ?? "sender@elsewhere.com" },
    attachments: opts.attachments ?? [],
  } as unknown as ParsedEmail;
}

// Auth/standard paths touch neither the AI binding nor the DB beyond the one
// system_config read for the Spamhaus key.
const fakeEnv = {} as Env;

function dbWithDqsKey(key: string | null, hbl = false): DB {
  const value = key ? JSON.stringify({ key, hbl }) : null;
  return {
    query: { systemConfig: { findFirst: async () => (value ? { value } : undefined) } },
  } as unknown as DB;
}

const fakeDb = dbWithDqsKey(null);

function evalStandard(p: ParsedEmail, db: DB = fakeDb) {
  return evaluateSpam(fakeEnv, db, {
    mailboxId: "m1",
    level: "standard",
    aiTokenCap: null,
    parsed: p,
    fromEnvelope: "sender@elsewhere.com",
  });
}

describe("parseAuthResults", () => {
  it("extracts spf/dkim/dmarc results case-insensitively", () => {
    const r = parseAuthResults(
      parsed({ authResults: "mx.cloudflare.net; SPF=pass; dkim=FAIL; dmarc=none" }),
    );
    expect(r).toEqual({ spf: "pass", dkim: "fail", dmarc: "none" });
  });

  it("falls back to Received-SPF when SPF is absent", () => {
    const p = {
      headers: [{ key: "received-spf", value: "Pass (google.com: domain of x)" }],
    } as unknown as ParsedEmail;
    expect(parseAuthResults(p).spf).toBe("pass");
  });

  it("returns empty when no auth headers are present", () => {
    expect(parseAuthResults({ headers: [] } as unknown as ParsedEmail)).toEqual({});
  });
});

describe("evaluateSpam — authentication", () => {
  it("trusts fully authenticated mail (dmarc=pass) without running heuristics", async () => {
    const r = await evalStandard(
      parsed({ authResults: "mx; spf=pass; dkim=pass; dmarc=pass", text: "you won a lottery!!!" }),
    );
    expect(r.verdict).toBe("clean");
    expect(r.folderSpam).toBe(false);
    expect(r.score).toBe(0);
  });

  it("files forged mail (dmarc=fail) as spam with a forgery reason", async () => {
    const r = await evalStandard(parsed({ authResults: "mx; spf=fail; dkim=fail; dmarc=fail" }));
    expect(r.verdict).toBe("spam");
    expect(r.folderSpam).toBe(true);
    expect(r.reasons.join(" ")).toMatch(/DMARC/i);
  });

  it("treats missing DMARC (but passing SPF) as suspicious, not spam", async () => {
    const r = await evalStandard(parsed({ authResults: "mx; spf=pass; dkim=none; dmarc=none" }));
    expect(r.verdict).toBe("suspicious");
    expect(r.folderSpam).toBe(false);
    expect(r.reasons.length).toBeGreaterThan(0);
  });
});

describe("evaluateSpam — auth-only level ignores content", () => {
  it("does not escalate on spammy content when level is auth", async () => {
    const r = await evaluateSpam(fakeEnv, fakeDb, {
      mailboxId: "m1",
      level: "auth",
      aiTokenCap: null,
      parsed: parsed({
        authResults: "mx; spf=pass; dkim=pass; dmarc=none",
        subject: "CONGRATULATIONS YOU WON",
        text: "claim your prize now!!! free money bitcoin",
      }),
      fromEnvelope: "x@y.com",
    });
    // Only the "no DMARC policy" signal counts at the auth level → suspicious.
    expect(r.verdict).toBe("suspicious");
  });
});

describe("evaluateSpam — heuristics (standard)", () => {
  it("escalates unauthenticated spammy content toward spam", async () => {
    const r = await evalStandard(
      parsed({
        subject: "CONGRATULATIONS, YOU WON THE LOTTERY",
        text: "Claim your prize now!!! Free money via bitcoin. Wire transfer required.",
      }),
    );
    expect(r.score).toBeGreaterThanOrEqual(5);
    expect(r.verdict).toBe("spam");
  });

  it("matches spam phrases as whole words, not inside contractions or other words", async () => {
    const r = await evalStandard(
      parsed({ text: "I wonder if you won't make it — contact now, or you wonder later." }),
    );
    expect(r.reasons.join(" ")).not.toMatch(/phrasing/);
  });

  it("reads an HTML-only body as text, not its stylesheet", async () => {
    const p = parsed({
      html: "<html><head><style>.bitcoin-badge{color:red}</style></head><body><p>Hi there</p></body></html>",
    });
    (p as { text?: string }).text = undefined;
    const r = await evalStandard(p);
    expect(r.reasons.join(" ")).not.toMatch(/phrasing/);
  });
});

describe("parseAiResponse", () => {
  it("parses a JSON verdict embedded in model output", () => {
    expect(parseAiResponse('Sure: {"verdict":"spam","reason":"phishing link"}')).toEqual({
      verdict: "spam",
      reason: "phishing link",
    });
  });

  it("rejects malformed or invalid verdicts", () => {
    expect(parseAiResponse("no json here")).toBeNull();
    expect(parseAiResponse('{"verdict":"maybe"}')).toBeNull();
  });
});

// ─── Spamhaus DQS ────────────────────────────────────────────────────────────

const DQS_KEY = "testkey123456789";

// Answers keyed by the leading labels of the query name, so a test only has to
// say "this domain is on DBL" — anything unlisted falls through to NXDOMAIN.
function stubDoh(listings: Record<string, string[]>): () => string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const name = new URL(String(input)).searchParams.get("name") ?? "";
    asked.push(name);
    const zone = name.split(`.${DQS_KEY}.`)[1]?.split(".dq.")[0] ?? "";
    const subject = name.split(`.${DQS_KEY}.`)[0] ?? "";
    const codes = listings[`${subject}/${zone}`] ?? [];
    return Response.json({
      Status: codes.length ? 0 : 3,
      Answer: codes.map((data) => ({ name, type: 1, TTL: 60, data })),
    });
  });
  return () => asked;
}

afterEach(() => vi.unstubAllGlobals());

describe("evaluateSpam — Spamhaus DQS", () => {
  it("skips every lookup when no key is configured", async () => {
    const asked = stubDoh({});
    const r = await evalStandard(
      parsed({ received: ["from x (x [69.72.37.164]) by mx.cloudflare.net"] }),
    );
    expect(asked()).toEqual([]);
    expect(r.reasons.join(" ")).not.toMatch(/Spamhaus/);
  });

  it("scores but does not refuse a DBL-listed sender domain when DMARC passes", async () => {
    stubDoh({ "elsewhere.com/dbl": ["127.0.1.4"] });
    const r = await evalStandard(
      parsed({ authResults: "mx; spf=pass; dkim=pass; dmarc=pass" }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r).toMatchObject({ verdict: "suspicious", score: 4, reject: null });
    expect(r.reasons.join(" ")).toMatch(/sender domain \(elsewhere\.com\) is listed.*phishing/i);
  });

  it("refuses a DBL-listed sender domain when DMARC fails", async () => {
    stubDoh({ "elsewhere.com/dbl": ["127.0.1.4"] });
    const r = await evalStandard(
      parsed({ authResults: "mx; spf=fail; dkim=fail; dmarc=fail" }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.verdict).toBe("spam");
    expect(r.reasons.join(" ")).toMatch(/sender domain \(elsewhere\.com\) is listed.*phishing/i);
    expect(r.reject).toBe(
      "elsewhere.com is listed by Spamhaus (DBL) — " +
        "https://check.spamhaus.org/listed/?searchterm=elsewhere.com",
    );
  });

  it("scores but does not refuse an abused-legit domain or a listed link", async () => {
    stubDoh({ "elsewhere.com/dbl": ["127.0.1.103"], "spammy.example/dbl": ["127.0.1.2"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=pass; dmarc=pass",
        html: '<a href="https://spammy.example/x">click</a>',
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.reject).toBeNull();
    expect(r.score).toBe(4); // 2 abused-legit sender + 2 (half-weight) link
    expect(r.verdict).toBe("suspicious");
  });

  it("refuses a ZEN-listed connecting host", async () => {
    stubDoh({ "90.89.168.199/zen": ["127.0.0.10"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=none; dmarc=none",
        received: ["from pbl-dqs.blt.spamhaus.net (unknown [199.168.89.90]) by mx.cloudflare.net"],
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.reject).toMatch(/199\.168\.89\.90 is listed by Spamhaus \(PBL\)/);
  });

  it("scores but does not refuse a PBL hit on a hop that did not reach us", async () => {
    stubDoh({ "9.9.9.9/zen": ["127.0.0.11"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=none; dmarc=none",
        received: [
          "from relay.example (relay.example) by mx.cloudflare.net", // no IP on the top hop
          "from laptop (laptop [9.9.9.9]) by relay.example",
        ],
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.reject).toBeNull();
    expect(r.score).toBe(4); // 2 no-DMARC + 2 PBL
    expect(r.verdict).toBe("suspicious");
  });

  it("scores but does not refuse an XBL hit behind a clean connecting host", async () => {
    stubDoh({ "52.18.209.93/zen": ["127.0.0.4"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=none; dmarc=none",
        received: [
          "from smtp.provider.example (smtp.provider.example [1.2.3.4]) by mx.cloudflare.net",
          "from [192.168.1.5] (p5dd.dip0.t-ipconnect.de [93.209.18.52]) by smtp.provider.example",
        ],
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.reject).toBeNull();
    expect(r.score).toBe(6); // 2 no-DMARC + 4 XBL
    expect(r.reasons.join(" ")).toMatch(/sending IP \(93\.209\.18\.52\).*compromised/);
  });

  it("leaves authenticated mail from unlisted domains clean", async () => {
    stubDoh({});
    const r = await evalStandard(
      parsed({ authResults: "mx; spf=pass; dkim=pass; dmarc=pass" }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r).toMatchObject({ verdict: "clean", score: 0, reasons: [] });
  });

  it("reports a ZRD-listed sender domain with its age", async () => {
    stubDoh({ "elsewhere.com/zrd": ["127.0.2.7"] });
    const r = await evalStandard(
      parsed({ authResults: "mx; spf=pass; dkim=pass; dmarc=pass" }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.score).toBe(2);
    expect(r.reasons.join(" ")).toMatch(/first seen 7 hours ago/);
  });

  it("queries the reversed relay IP from the topmost Received header first", async () => {
    const asked = stubDoh({ "4.3.2.1/zen": ["127.0.0.2"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=none; dmarc=none",
        received: [
          "from relay.example (relay.example [1.2.3.4]) by mx.cloudflare.net",
          "from laptop (laptop [9.9.9.9]) by relay.example",
        ],
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(asked()).toContain(`4.3.2.1.${DQS_KEY}.zen.dq.spamhaus.net`);
    // Hops behind the connecting one are checked too, but reported second.
    expect(asked()).toContain(`9.9.9.9.${DQS_KEY}.zen.dq.spamhaus.net`);
    // +2 no DMARC policy, +4 SBL → spam.
    expect(r.score).toBe(6);
    expect(r.verdict).toBe("spam");
    expect(r.reasons.join(" ")).toMatch(/sending IP \(1\.2\.3\.4\).*known spam source/i);
  });

  it("treats a PBL-only listing as a soft signal", async () => {
    stubDoh({ "4.3.2.1/zen": ["127.0.0.10", "127.0.0.11"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=pass; dmarc=pass",
        received: ["from relay (relay [1.2.3.4]) by mx.cloudflare.net"],
      }),
      dbWithDqsKey(DQS_KEY),
    );
    // DMARC passed, so the IP is never looked up at all.
    expect(r.verdict).toBe("clean");
  });

  it("scores a listed link domain below a listed sender domain, capped", async () => {
    stubDoh({ "spammy.example/dbl": ["127.0.1.2"], "worse.example/dbl": ["127.0.1.5"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=pass; dmarc=pass",
        html: '<a href="https://a.spammy.example/x?y=1">click</a> <a href="http://worse.example">or</a>',
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.score).toBe(3); // 2 + 2, capped at LINK_SCORE_CAP
    expect(r.reasons.join(" ")).toMatch(/links to spammy\.example/);
  });

  it("ignores the 127.255.255.x error codes instead of reading them as listings", async () => {
    stubDoh({
      "4.3.2.1/zen": ["127.255.255.254"],
      "elsewhere.com/dbl": ["127.255.255.250"],
      "elsewhere.com/zrd": ["127.255.255.254"],
    });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=pass; dmarc=pass",
        received: ["from relay (relay [1.2.3.4]) by mx.cloudflare.net"],
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r).toMatchObject({ verdict: "clean", score: 0 });
  });

  // The Spamhaus Blocklist Tester lists the full test hostname, never the
  // registered domain it sits under.
  it("checks the full sender hostname, not just the domain under it", async () => {
    const asked = stubDoh({ "dbl-dqs.blt.spamhaus.net/dbl": ["127.0.1.2"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=pass; dmarc=pass",
        from: "test@dbl-dqs.blt.spamhaus.net",
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(asked()).toContain(`dbl-dqs.blt.spamhaus.net.${DQS_KEY}.dbl.dq.spamhaus.net`);
    expect(asked()).toContain(`spamhaus.net.${DQS_KEY}.dbl.dq.spamhaus.net`);
    expect(r.reasons.join(" ")).toMatch(/sender domain \(dbl-dqs\.blt\.spamhaus\.net\)/);
    // A listed sender subdomain only scores, whatever the DMARC result.
    expect(r).toMatchObject({ score: 4, reject: null });
  });

  for (const [dmarc, reject] of [
    ["pass", null],
    ["fail", /zrd-dqs\.blt\.spamhaus\.net is listed by Spamhaus \(ZRD\)/],
  ] as const) {
    it(`checks the EHLO name the relay gave (dmarc=${dmarc})`, async () => {
      stubDoh({ "zrd-dqs.blt.spamhaus.net/zrd": ["127.0.2.2"] });
      const r = await evalStandard(
        parsed({
          authResults: `mx; spf=${dmarc}; dkim=${dmarc}; dmarc=${dmarc}`,
          from: "test@unlisted.blt.spamhaus.net",
          received: [
            "from zrd-dqs.blt.spamhaus.net (unknown [199.168.89.101]) by mx.cloudflare.net",
          ],
        }),
        dbWithDqsKey(DQS_KEY),
      );
      expect(r.reasons.join(" ")).toMatch(
        /identified itself as zrd-dqs\.blt\.spamhaus\.net, first seen 2 hours ago/,
      );
      if (reject) expect(r.reject).toMatch(reject);
      else expect(r).toMatchObject({ score: 2, reject: null });
    });
  }

  it("still checks the EHLO domain after two sender subdomains", async () => {
    const asked = stubDoh({ "spam3.com/dbl": ["127.0.1.2"] });
    const r = await evaluateSpam(fakeEnv, dbWithDqsKey(DQS_KEY), {
      mailboxId: "m1",
      level: "standard",
      aiTokenCap: null,
      parsed: parsed({
        authResults: "mx; spf=fail; dkim=fail; dmarc=fail",
        from: "x@news.spam2.com",
        received: ["from mx.spam3.com (unknown [199.168.89.101]) by mx.cloudflare.net"],
      }),
      fromEnvelope: "bounce@b.spam1.com",
    });
    expect(asked()).toContain(`spam3.com.${DQS_KEY}.dbl.dq.spamhaus.net`);
    expect(r.reject).toMatch(/^spam3\.com is listed by Spamhaus \(DBL\)/);
  });

  it("applies the EHLO rule to a name that is both the sender's and the relay's", async () => {
    stubDoh({ "mail.spam.com/dbl": ["127.0.1.2"] });
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=fail; dkim=fail; dmarc=fail",
        from: "x@mail.spam.com",
        received: ["from mail.spam.com (unknown [199.168.89.101]) by mx.cloudflare.net"],
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.reasons.join(" ")).toMatch(/identified itself as mail\.spam\.com/);
    expect(r.reject).toMatch(/^mail\.spam\.com is listed by Spamhaus \(DBL\)/);
  });

  it("looks up the links in an HTML-only body, not its DOCTYPE or namespaces", async () => {
    const asked = stubDoh({ "phish.example/dbl": ["127.0.1.4"] });
    const html =
      '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" ' +
      '"http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">' +
      '<html xmlns="http://www.w3.org/1999/xhtml"><head>' +
      '<link href="https://fonts.googleapis.com/css?family=Roboto&amp;display=swap" rel="stylesheet">' +
      '</head><body><a href="https://login.phish.example/x?a=1&amp;b=2">Sign in</a></body></html>';
    const p = parsed({ authResults: "mx; spf=pass; dkim=pass; dmarc=pass", html });
    (p as { text?: string }).text = undefined;
    const r = await evalStandard(p, dbWithDqsKey(DQS_KEY));
    expect(asked().join(" ")).not.toMatch(/w3\.org/);
    expect(r.reasons.join(" ")).toMatch(/links to phish\.example/);
  });

  it.each([
    '<a/href="https://login.phish.example/x">Sign in</a>',
    '<a title="x"href="https://login.phish.example/x">Sign in</a>',
    '<form action="https://login.phish.example/x"><input type="submit"></form>',
    "<p>Copy https://login.phish.example/x into your browser.</p>",
  ])("looks up the link in HTML-only %s", async (html) => {
    stubDoh({ "phish.example/dbl": ["127.0.1.4"] });
    const p = parsed({ authResults: "mx; spf=pass; dkim=pass; dmarc=none", html });
    (p as { text?: string }).text = undefined;
    const r = await evalStandard(p, dbWithDqsKey(DQS_KEY));
    expect(r.reasons.join(" ")).toMatch(/links to phish\.example/);
  });

  it("makes no DQS query at the auth level", async () => {
    const asked = stubDoh({ "elsewhere.com/dbl": ["127.0.1.2"] });
    await evaluateSpam(fakeEnv, dbWithDqsKey(DQS_KEY), {
      mailboxId: "m1",
      level: "auth",
      aiTokenCap: null,
      parsed: parsed({ authResults: "mx; spf=pass; dkim=pass; dmarc=none" }),
      fromEnvelope: "sender@elsewhere.com",
    });
    expect(asked()).toEqual([]);
  });
});

describe("evaluateSpam — content scanning", () => {
  const authed = "mx; spf=pass; dkim=pass; dmarc=pass";

  it("does not let spam phrasing alone flag authenticated mail", async () => {
    stubDoh({});
    const r = await evalStandard(
      parsed({
        authResults: authed,
        subject: "CONGRATULATIONS, YOU WON",
        text: "Claim your prize now!!! Limited time offer, act now.",
      }),
      dbWithDqsKey(DQS_KEY),
    );
    // Legitimate marketing reads like this; only reputation or the AI level may
    // flag a message whose sender is verified.
    expect(r).toMatchObject({ verdict: "clean", score: 0 });
  });

  it("still counts spam phrasing when the sender is not authenticated", async () => {
    stubDoh({});
    const r = await evalStandard(
      parsed({
        authResults: "mx; spf=pass; dkim=none; dmarc=none",
        subject: "CONGRATULATIONS, YOU WON",
        text: "Claim your prize now!!! Limited time offer, act now.",
      }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(r.verdict).toBe("spam");
  });

  it("flags an authenticated message that links to an HBL-listed URL", async () => {
    const hash = await hblHash("www.hbltest.com/test");
    stubDoh({ [`${hash}._url/hbl`]: ["127.0.3.30"] });
    const r = await evalStandard(
      parsed({ authResults: authed, html: '<a href="https://www.hbltest.com/test">go</a>' }),
      dbWithDqsKey(DQS_KEY, true),
    );
    expect(r.score).toBe(3);
    expect(r.verdict).toBe("suspicious");
    expect(r.reasons.join(" ")).toMatch(/links to https:\/\/www\.hbltest\.com\/test, a URL/);
    expect(r.reject).toBeNull();
  });

  it("files a known-malware attachment as spam on its own", async () => {
    const bytes = new TextEncoder().encode("evil");
    const hash = await hblHash(bytes);
    stubDoh({ [`${hash}._file/hbl`]: ["127.0.3.10"] });
    const r = await evalStandard(
      parsed({ authResults: authed, attachments: [{ filename: "invoice.pdf", content: bytes }] }),
      dbWithDqsKey(DQS_KEY, true),
    );
    expect(r).toMatchObject({ verdict: "spam", score: 5, folderSpam: true, reject: null });
    expect(r.reasons.join(" ")).toMatch(/invoice\.pdf is a file Spamhaus knows as malware/);
  });

  it("looks up addresses and wallets found in the body", async () => {
    const wallet = "0x0123456789abcdef0123456789ABCDEF01234567";
    const [mailHash, walletHash] = await Promise.all([
      hblHash("scammer@hbltest.com"),
      hblHash(wallet.toLowerCase()),
    ]);
    stubDoh({
      [`${mailHash}._email/hbl`]: ["127.0.3.2"],
      [`${walletHash}._cw/hbl`]: ["127.0.3.20"],
    });
    const r = await evalStandard(
      parsed({
        authResults: authed,
        text: `Send payment to ${wallet} and reply to scammer@hbltest.com`,
      }),
      dbWithDqsKey(DQS_KEY, true),
    );
    expect(r.score).toBe(6);
    expect(r.reasons.join(" ")).toMatch(/scammer@hbltest\.com has been seen in spam/);
    expect(r.reasons.join(" ")).toMatch(/crypto address 0x0123/i);
  });

  it("hashes an HTML link with its &amp; decoded", async () => {
    const hash = await hblHash("www.hbltest.com/test?a=1&b=2");
    stubDoh({ [`${hash}._url/hbl`]: ["127.0.3.30"] });
    const r = await evalStandard(
      parsed({
        authResults: authed,
        html: '<html xmlns="http://www.w3.org/1999/xhtml"><a href="https://www.hbltest.com/test?a=1&amp;b=2">go</a>',
      }),
      dbWithDqsKey(DQS_KEY, true),
    );
    expect(r.score).toBe(3);
  });

  it("makes no HBL query when the key's plan does not include it", async () => {
    const asked = stubDoh({});
    await evalStandard(
      parsed({ authResults: authed, html: '<a href="https://www.hbltest.com/test">go</a>' }),
      dbWithDqsKey(DQS_KEY),
    );
    expect(asked().join(" ")).not.toMatch(/hbl\.dq\.spamhaus\.net/);
  });
});
