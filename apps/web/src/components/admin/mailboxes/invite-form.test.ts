import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api.ts";
import { inviteRefused, inviteSaved } from "./invite-form.tsx";

describe("invite form", () => {
  it("shows a refusal as the server words it, never as added", () => {
    const sentence = "bob@example.com is already a member of this mailbox.";
    const e = new ApiError(409, { error: sentence, code: "conflict" }, sentence);
    expect(inviteRefused(e)).toBe(sentence);
    expect(inviteRefused(e)).not.toMatch(/added/);
  });

  it("names what happened on success", () => {
    const member = { userId: "u", perms: 1, email: "bob@example.com", name: "Bob" };
    expect(inviteSaved({ status: "member", member })).toMatch(/was added as a member/);
    const invite = { id: "i", email: "new@example.com", perms: 1, createdAt: "" };
    expect(inviteSaved({ status: "invited", invite })).toMatch(/^Invite saved/);
  });
});
