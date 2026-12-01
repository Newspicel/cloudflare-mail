import { describe, expect, it } from "vitest";
import { copyName } from "./rules-settings.tsx";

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
