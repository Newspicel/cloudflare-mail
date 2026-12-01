// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { NewLabelForm } from "./labels-menu.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const post = vi.hoisted(() => vi.fn(async () => ({ id: "lbl-new" })));
vi.mock("@/lib/api.ts", () => ({
  rpc: { labels: { $post: post } },
  unwrap: (p: Promise<unknown>) => p,
}));

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("NewLabelForm", () => {
  it("creates the label on Enter in the name field", async () => {
    const onCreated = vi.fn();
    const el = document.createElement("div");
    document.body.append(el);
    await act(async () =>
      createRoot(el).render(
        <QueryClientProvider client={new QueryClient()}>
          <NewLabelForm mailboxId="mb1" onCreated={onCreated} onCancel={() => {}} />
        </QueryClientProvider>,
      ),
    );
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Label name"]')!;

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(post).not.toHaveBeenCalled();

    await act(async () => type(input, "  Work "));
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(post).toHaveBeenCalledWith({
      json: { mailboxId: "mb1", name: "Work", color: expect.any(String) },
    });
    expect(onCreated).toHaveBeenCalledWith("lbl-new");
  });
});
