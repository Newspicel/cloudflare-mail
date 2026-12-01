import { describe, expect, it } from "vitest";
import { resultParty } from "./search-results.tsx";

describe("resultParty", () => {
  const me = { fromName: "Me Myself", fromAddr: "me@ours.test" };

  it("names who a sent message went to, never the sender", () => {
    const toAddrs = [{ name: "Ann", address: "ann@x.test" }, { address: "bob@x.test" }];
    expect(resultParty({ ...me, direction: "out", toAddrs })).toBe("To Ann, bob@x.test");
    expect(resultParty({ ...me, direction: "out", toAddrs: [] })).toBe("(no recipient)");
  });

  it("names the sender of received mail", () => {
    expect(resultParty({ ...me, direction: "in", toAddrs: [] })).toBe("Me Myself");
    expect(resultParty({ ...me, fromName: null, direction: "in", toAddrs: [] })).toBe(
      "me@ours.test",
    );
  });
});
