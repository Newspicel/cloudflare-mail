import { describe, expect, it } from "vitest";
import { threadShowsLogo } from "./sender-avatar.tsx";

describe("threadShowsLogo", () => {
  it("shows a logo only for a sender whose mail passed DMARC", () => {
    expect(threadShowsLogo(["news@brand.com"], "News@Brand.com")).toBe(true);
    expect(threadShowsLogo(["news@brand.com"], "spoof@brand.com")).toBe(false);
    expect(threadShowsLogo(["news@brand.com"], undefined)).toBe(false);
  });

  it("falls back to initials when the worker doesn't send bimiSenders", () => {
    expect(threadShowsLogo(undefined, "news@brand.com")).toBe(false);
  });
});
