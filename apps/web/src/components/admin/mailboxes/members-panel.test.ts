import { Perm } from "@cfmail/shared/permissions";
import { describe, expect, it } from "vitest";
import { addableUsers, isLastPerm, userPickerPlaceholder } from "./members-panel.tsx";

describe("members panel", () => {
  const users = [{ id: "owner" }, { id: "member" }, { id: "free" }];
  const member = { userId: "member", perms: Perm.READ, email: "m@x.test", name: "M" };

  it("never offers the owner or an existing member", () => {
    expect(addableUsers(users, { ownerUserId: "owner", members: [member] })).toEqual([
      { id: "free" },
    ]);
  });

  it("offers nobody before it knows who the owner is", () => {
    expect(addableUsers(users, undefined)).toEqual([]);
  });

  it("won't untick a member's last permission", () => {
    expect(isLastPerm(Perm.READ, Perm.READ)).toBe(true);
    expect(isLastPerm(Perm.READ | Perm.WRITE, Perm.READ)).toBe(false);
    expect(isLastPerm(Perm.READ, Perm.WRITE)).toBe(false);
  });

  it("says the user list is loading rather than empty", () => {
    expect(userPickerPlaceholder(true, 0)).toBe("Loading users…");
    expect(userPickerPlaceholder(false, 0)).toBe("No users available");
    expect(userPickerPlaceholder(false, 2)).toBe("Select a user…");
  });
});
