import { describe, expect, it } from "vitest";
import { nextPath } from "./auth-client.ts";

describe("nextPath", () => {
  it("keeps an app or compose path", () => {
    expect(nextPath("/app/m/x/t/y?view=inbox")).toBe("/app/m/x/t/y?view=inbox");
    expect(nextPath("/app")).toBe("/app");
    expect(nextPath("/compose?draft=d")).toBe("/compose?draft=d");
  });

  it("falls back to the inbox for anything off-app", () => {
    for (const bad of [
      undefined,
      1,
      "",
      "https://evil.test/app",
      "//evil.test/app",
      "/\\evil.test",
      "/apple",
      "/login",
      "/app\\x",
    ])
      expect(nextPath(bad)).toBe("/app");
  });
});
