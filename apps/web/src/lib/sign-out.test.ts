import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signOut } from "./sign-out.ts";

const steps = vi.hoisted(() => [] as string[]);
const disablePush = vi.hoisted(() => vi.fn());
vi.mock("./push.ts", () => ({ disablePush }));
vi.mock("./auth-client.ts", () => ({
  authClient: { signOut: vi.fn(async () => steps.push("session")) },
}));

describe("signOut", () => {
  let qc: QueryClient;
  beforeEach(() => {
    steps.length = 0;
    disablePush.mockReset().mockImplementation(async () => steps.push("push"));
    qc = new QueryClient();
    qc.setQueryData(["threads", "mb"], { pages: [] });
    vi.spyOn(qc, "clear").mockImplementation(function (this: QueryClient) {
      steps.push("cache");
      QueryClient.prototype.clear.call(this);
    });
    vi.stubGlobal("window", { location: { replace: (to: string) => steps.push(`go ${to}`) } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("drops the push subscription while signed in, then the session, the cache, and the page", async () => {
    await signOut(qc);
    expect(steps).toEqual(["push", "session", "cache", "go /login"]);
    expect(qc.getQueryData(["threads", "mb"])).toBeUndefined();
  });

  it("keeps the device's push subscription for a step-up sign-in", async () => {
    await signOut(qc, { keepPush: true });
    expect(disablePush).not.toHaveBeenCalled();
    expect(steps).toEqual(["session", "cache", "go /login"]);
  });

  it("lands a step-up sign-in back where it started", async () => {
    await signOut(qc, { keepPush: true, next: "/app/settings" });
    expect(steps).toEqual(["session", "cache", "go /login?next=%2Fapp%2Fsettings"]);
  });

  it("still signs out when the push subscription can't be dropped", async () => {
    disablePush.mockRejectedValue(new Error("offline"));
    await signOut(qc);
    expect(steps).toEqual(["session", "cache", "go /login"]);
  });
});
