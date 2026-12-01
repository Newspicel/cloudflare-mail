// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { AddressField } from "./address-field.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function render(input: string, addresses: string[] = []): HTMLElement {
  const el = document.createElement("div");
  const items = addresses.map((address) => ({ address }));
  act(() =>
    createRoot(el).render(
      <AddressField label="To" value={{ items, input }} onChange={() => {}} contacts={[]} />,
    ),
  );
  return el;
}

const inputFor = (input: string) => render(input).querySelector("input") as HTMLInputElement;

describe("AddressField", () => {
  it("marks what is typed invalid, not only committed chips", () => {
    expect(inputFor("bad@@address").getAttribute("aria-invalid")).toBe("true");
    expect(inputFor("ok@example.com").hasAttribute("aria-invalid")).toBe(false);
    expect(inputFor("").hasAttribute("aria-invalid")).toBe(false);
  });

  it("tells assistive tech, not only the colour, that a chip is invalid", () => {
    const el = render("", ["bad@@address", "ok@example.com"]);
    const [bad, ok] = [...el.querySelectorAll<HTMLElement>("[title]")];
    expect(bad!.getAttribute("aria-invalid")).toBe("true");
    const hint = el.querySelector(`#${CSS.escape(bad!.getAttribute("aria-describedby")!)}`);
    expect(hint?.textContent).toBe("Not a valid email address.");
    expect(ok!.hasAttribute("aria-invalid")).toBe(false);
    expect(ok!.hasAttribute("aria-describedby")).toBe(false);
  });
});
