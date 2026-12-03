// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { measureFrame } from "./email-frame.tsx";

// jsdom has no layout, so stand in for the browser's: the frame's viewport is
// its CSS width (the pane's when it's "100%"), and the mail's body is
// `width:100%` plus the frame stylesheet's 16px side padding — 32px wider
// than whatever viewport it gets (Crowd Supply's newsletter, among others).
function setup(paneWidth: number) {
  const wrap = document.createElement("div");
  const frame = document.createElement("iframe");
  wrap.append(frame);
  document.body.append(wrap);
  Object.defineProperty(wrap, "clientWidth", { get: () => paneWidth });
  frame.style.width = "100%";
  const d = document.implementation.createHTMLDocument("");
  const viewport = () =>
    frame.style.width.endsWith("px") ? Number.parseFloat(frame.style.width) : paneWidth;
  for (const el of [d.documentElement, d.body])
    Object.defineProperty(el, "scrollWidth", { get: () => viewport() + 32 });
  return { wrap, frame, d };
}

describe("measureFrame", () => {
  it("measures width against the pane, not the frame it already widened", () => {
    const { wrap, frame, d } = setup(600);
    const first = measureFrame(frame, wrap, d);
    // EmailFrame lays an overflowing frame out at its content width and scales it.
    frame.style.width = `${first.contentWidth}px`;
    const second = measureFrame(frame, wrap, d);
    expect(second.contentWidth).toBe(first.contentWidth);
  });

  it("leaves the frame's styles as it found them", () => {
    const { wrap, frame, d } = setup(600);
    frame.style.width = "640px";
    frame.style.height = "900px";
    measureFrame(frame, wrap, d);
    expect(frame.style.width).toBe("640px");
    expect(frame.style.height).toBe("900px");
  });
});
