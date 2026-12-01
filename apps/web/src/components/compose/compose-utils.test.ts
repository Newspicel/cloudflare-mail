import { ATTACHMENT_LIMITS } from "@cfmail/shared/limits";
import { describe, expect, it } from "vitest";
import {
  attachmentRejection,
  isValidAddress,
  parseAddressList,
  replyRecipients,
  safeFilename,
  splitAddressInput,
} from "./compose-utils.ts";

describe("parseAddressList", () => {
  it("keeps display names and splits only between entries", () => {
    expect(parseAddressList('John Doe <John@X.com>, "Doe, Jane" <jane@y.com>; bob@z.com')).toEqual([
      { name: "John Doe", address: "john@x.com" },
      { name: "Doe, Jane", address: "jane@y.com" },
      { address: "bob@z.com" },
    ]);
  });

  it("treats a whitespace-separated run of addresses as several recipients", () => {
    expect(parseAddressList("a@x.com  b@y.com")).toEqual([
      { address: "a@x.com" },
      { address: "b@y.com" },
    ]);
  });
});

describe("splitAddressInput", () => {
  it("leaves a display name being typed in the box", () => {
    expect(splitAddressInput("John Do")).toEqual({ done: [], rest: "John Do" });
    expect(splitAddressInput("John Doe <jo")).toEqual({ done: [], rest: "John Doe <jo" });
  });

  it("chips finished entries and keeps the tail", () => {
    expect(splitAddressInput("John <j@x.com>, Ja")).toEqual({
      done: [{ name: "John", address: "j@x.com" }],
      rest: "Ja",
    });
    expect(splitAddressInput("a@x.com b@y")).toEqual({
      done: [{ address: "a@x.com" }],
      rest: "b@y",
    });
  });
});

const base = { fromName: "Alice", fromAddr: "alice@x.com", ccAddrs: null };

describe("replyRecipients", () => {
  it("honours Reply-To on inbound mail and offers the sender on reply-all", () => {
    const rep = {
      ...base,
      direction: "in" as const,
      toAddrs: [{ address: "me@ours.com" }, { address: "bob@x.com" }],
      replyToAddrs: [{ address: "support@x.com" }],
    };
    expect(replyRecipients(rep, false, new Set(["me@ours.com"]))).toEqual({
      to: [{ address: "support@x.com", name: undefined }],
      cc: [],
    });
    expect(replyRecipients(rep, true, new Set(["me@ours.com"])).cc.map((a) => a.address)).toEqual([
      "alice@x.com",
      "bob@x.com",
    ]);
  });

  it("answers our own sent mail to its recipients, dropping plus-aliases of us", () => {
    const rep = {
      ...base,
      direction: "out" as const,
      fromAddr: "me+work@ours.com",
      toAddrs: [{ address: "carol@y.com" }, { address: "Me+Work@ours.com" }],
      ccAddrs: [{ address: "dave@y.com" }],
    };
    expect(replyRecipients(rep, true, new Set(["me@ours.com"]))).toEqual({
      to: [{ address: "carol@y.com", name: undefined }],
      cc: [{ address: "dave@y.com", name: undefined }],
    });
  });

  it("keeps a note to ourselves addressed to ourselves", () => {
    const rep = { ...base, direction: "out" as const, toAddrs: [{ address: "me@ours.com" }] };
    expect(replyRecipients(rep, false, new Set(["me@ours.com"])).to).toEqual([
      { address: "me@ours.com", name: undefined },
    ]);
  });
});

describe("safeFilename", () => {
  it("replaces characters the MIME header can't carry", () => {
    expect(safeFilename('my "report"\\v2.pdf')).toBe("my _report__v2.pdf");
    expect(safeFilename("a\nb.txt")).toBe("a_b.txt");
    expect(safeFilename("  ")).toBe("attachment");
  });

  it("caps at 255 UTF-16 units, keeping the extension and whole code points", () => {
    const long = `${"a".repeat(250)}${"😀".repeat(10)}.pdf`;
    const out = safeFilename(long);
    expect(out.length).toBeLessThanOrEqual(255);
    expect(out.endsWith(".pdf")).toBe(true);
    expect(() => encodeURIComponent(out)).not.toThrow();
    expect(out).toBe(`${"a".repeat(250)}.pdf`);
  });
});

describe("isValidAddress", () => {
  it("accepts what the send schema accepts", () => {
    expect(isValidAddress("user@example.com")).toBe(true);
    expect(isValidAddress(" First.Last+tag@Sub.Example.CO ")).toBe(true);
    expect(isValidAddress("user@bücher.de")).toBe(true);
  });

  it("flags malformed addresses", () => {
    expect(isValidAddress("bad@@address")).toBe(false);
    expect(isValidAddress("a@b")).toBe(false);
    expect(isValidAddress("no-at-sign.com")).toBe(false);
    expect(isValidAddress("user@example.c")).toBe(false);
  });
});

describe("attachmentRejection", () => {
  const { maxFileBytes, maxTotalBytes } = ATTACHMENT_LIMITS;

  it("lets a file through while it fits both limits", () => {
    expect(attachmentRejection(1024, 0)).toBeNull();
    expect(attachmentRejection(maxFileBytes, 0)).toBeNull();
    expect(attachmentRejection(1024, maxTotalBytes - 1024)).toBeNull();
  });

  it("refuses empty and oversized files", () => {
    expect(attachmentRejection(0, 0)).toMatch(/empty/);
    expect(attachmentRejection(maxFileBytes + 1, 0)).toMatch(/at most 18 MB/);
  });

  it("refuses a file that would push the message over its total", () => {
    expect(attachmentRejection(2 * 1024 * 1024, maxTotalBytes - 1024 * 1024)).toMatch(
      /total at most 18 MB per message \(1\.0 MB left\)/,
    );
  });
});
