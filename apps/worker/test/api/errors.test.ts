import { Perm } from "@cfmail/shared/permissions";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApi } from "../../src/api/index.ts";
import { threadsRoutes } from "../../src/api/threads.ts";
import type { Env } from "../../src/env.ts";
import { applyMigrationsOnce, db, e, mountApp, request, resetDb } from "../support/app.ts";
import { grantMember, MAILBOX_ID, member, seedBase, seedThread } from "../support/seed.ts";

beforeAll(applyMigrationsOnce);
beforeEach(resetDb);

// The composed production app: real middleware, real onError.
function api(method: string, path: string, body?: string) {
  return buildApi().request(
    `http://localhost${path}`,
    { method, body, headers: body ? { "content-type": "application/json" } : {} },
    e as unknown as Env,
  );
}

describe("one error envelope", () => {
  it("answers a failed validation with a readable message, a code, and the issues", async () => {
    const res = await api("POST", "/api/bootstrap", JSON.stringify({ email: "x" }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: string;
      code: string;
      issues: { path: string; message: string }[];
    };
    expect(body.code).toBe("bad_request");
    expect(body.error).toBe("Email: invalid email address.");
    expect(body.issues.map((i) => i.path)).toContain("email");
  });

  it("rephrases zod's own wording into a sentence naming the field", async () => {
    const res = await api(
      "POST",
      "/api/bootstrap",
      JSON.stringify({ email: "a@example.com", name: "", password: "longenough123" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "Name is required.",
      issues: [{ path: "name", message: expect.stringContaining("Too small") }],
    });
    const short = await api(
      "POST",
      "/api/bootstrap",
      JSON.stringify({ email: "a@example.com", name: "A", password: "short" }),
    );
    expect(((await short.json()) as { error: string }).error).toBe(
      "Password must be at least 8 characters.",
    );
    const notObject = await api("POST", "/api/bootstrap", JSON.stringify([]));
    expect(((await notObject.json()) as { error: string }).error).toBe(
      "The request must be an object.",
    );
  });

  it("answers malformed JSON in the same envelope", async () => {
    const res = await api("POST", "/api/bootstrap", "{");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "bad_request", error: expect.any(String) });
  });

  it("answers a missing session with code unauthorized", async () => {
    const res = await api("GET", `/api/threads?mailboxId=${MAILBOX_ID}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Sign in to continue.", code: "unauthorized" });
  });

  it("answers an unknown API route as JSON", async () => {
    const res = await api("GET", "/api/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found.", code: "not_found" });
  });

  it("carries an AppError's code through the test harness too", async () => {
    await seedBase(db());
    await grantMember(db(), Perm.READ, MAILBOX_ID);
    const { threadId } = await seedThread(db());
    const res = await request(mountApp(threadsRoutes, member), "PATCH", `/${threadId}`, {
      trashed: true,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "You don't have permission to do that.",
      code: "forbidden",
    });
  });
});
