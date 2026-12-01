import { describe, expect, it } from "vitest";
import { authStatus } from "./sender-lock.tsx";

describe("authStatus", () => {
  it("does not treat unaligned SPF + DKIM passes as authenticated", () => {
    expect(authStatus({ spf: "pass", dkim: "pass", dmarc: "fail" })).toBe("fail");
    expect(authStatus({ spf: "pass", dkim: "pass" })).toBe("unverified");
  });

  it("passes only on DMARC", () => {
    expect(authStatus({ spf: "fail", dkim: "pass", dmarc: "pass" })).toBe("pass");
    // Only the first SPF/DKIM result is stored; a later aligned one can carry DMARC.
    expect(authStatus({ spf: "fail", dkim: "fail", dmarc: "pass" })).toBe("pass");
  });

  it("fails when both SPF and DKIM fail", () => {
    expect(authStatus({ spf: "fail", dkim: "fail" })).toBe("fail");
  });

  it("returns null without any result", () => {
    expect(authStatus(null)).toBeNull();
    expect(authStatus({})).toBeNull();
  });
});
