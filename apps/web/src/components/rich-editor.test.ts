// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { htmlToText } from "./rich-editor.tsx";

describe("htmlToText", () => {
  it("keeps the bare first line of contentEditable output on its own line", () => {
    expect(htmlToText("Hi Anna,<div>See below.</div><div>Bye</div>")).toBe(
      "Hi Anna,\nSee below.\nBye",
    );
  });

  it("turns Chrome's empty-line <div><br></div> into exactly one blank line", () => {
    expect(htmlToText("Hi<div><br></div><div>Bye</div>")).toBe("Hi\n\nBye");
  });

  it("does not double up on nested blocks or trailing <br> in a block", () => {
    expect(htmlToText("<div><div>a<br></div></div><p>b</p>tail")).toBe("a\nb\ntail");
  });

  it("bullets list items and keeps <br> breaks", () => {
    expect(htmlToText("Items:<ul><li>one</li><li>two<br>more</li></ul>")).toBe(
      "Items:\n• one\n• two\nmore",
    );
  });

  it("drops style and script content", () => {
    expect(htmlToText("<style>p{color:red}</style><p>x</p><script>y()</script>")).toBe("x");
  });
});
