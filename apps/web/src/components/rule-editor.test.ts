import { describe, expect, it } from "vitest";
import { badForward, copyName } from "./rule-editor.tsx";

describe("badForward", () => {
  it("flags a typed address that can't be sent to, not an empty field", () => {
    expect(badForward("bad@@address")).toBe(true);
    expect(badForward("a@b")).toBe(true);
    expect(badForward(" fwd@example.com ")).toBe(false);
    expect(badForward("")).toBe(false);
    expect(badForward(undefined)).toBe(false);
  });
});

describe("copyName", () => {
  it("takes the first free copy suffix", () => {
    expect(copyName("News", new Set())).toBe("News (copy)");
    expect(copyName("News", new Set(["News (copy)"]))).toBe("News (copy 2)");
    expect(copyName("News", new Set(["News (copy)", "News (copy 2)"]))).toBe("News (copy 3)");
  });

  it("shortens the source name to fit the 100-char cap", () => {
    const out = copyName("x".repeat(100), new Set());
    expect(out).toHaveLength(100);
    expect(out.endsWith(" (copy)")).toBe(true);
  });
});
