import DOMPurify from "dompurify";
import { linkTokens } from "./linkify.tsx";

// Every link in rendered mail opens in a new tab with the opener severed. The
// body renders inside a sandboxed, scriptless iframe, so a link must target
// `_blank` to spawn a tab instead of navigating the frame itself; `noopener`/
// `noreferrer` also kills reverse-tabnabbing. Registered once on the shared
// instance, so it covers the body, the quoted-message preview, and the
// markdown preview alike. In-page `#fragment` links (a newsletter's table of
// contents) are the exception: EmailFrame scrolls to their target instead.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName === "A") {
    if (node.getAttribute("href")?.startsWith("#")) {
      node.removeAttribute("target");
      return;
    }
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

// Don't rewrite text that's already a link or lives in non-prose elements.
const SKIP_LINKIFY = new Set(["A", "STYLE", "SCRIPT", "TEXTAREA", "NOSCRIPT", "OPTION"]);

// Walk the sanitized tree and turn bare URLs/emails in text nodes into real
// anchors. Runs after sanitization on a DOM we built, and only emits anchors
// with http(s)/mailto hrefs, so it can't reintroduce an injection vector.
function linkifyFragment(root: DocumentFragment): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.nodeValue || !/[@.]/.test(text.nodeValue)) continue;
    let skip = false;
    for (let p = text.parentElement; p; p = p.parentElement) {
      if (SKIP_LINKIFY.has(p.tagName)) {
        skip = true;
        break;
      }
    }
    if (!skip) targets.push(text);
  }
  for (const text of targets) {
    const value = text.nodeValue ?? "";
    const tokens = linkTokens(value);
    if (tokens.length === 0) continue;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const { start, end, link, href, trail } of tokens) {
      if (start > last) frag.append(value.slice(last, start));
      const a = document.createElement("a");
      a.setAttribute("href", href);
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
      a.textContent = link;
      frag.append(a);
      if (trail) frag.append(trail);
      last = end;
    }
    if (last < value.length) frag.append(value.slice(last));
    text.replaceWith(frag);
  }
}

// Mail carries its layout CSS in `<style>` blocks, mostly in `<head>` (which
// DOMPurify discards) and often wrapped in `<!-- -->` or holding a `<` that
// DOMPurify reads as markup-in-text and drops. Clean every style where it sits,
// so one inside a quoted original leaves with the quote: `</` becomes the CSS
// escape `<\/` (nothing else can close the element) and a `<` before a word
// gets a space, which keeps range media queries like `(width<600px)` valid.
// Head styles then move to the top of the body. The frame's CSP still blocks
// every remote load a rule could make.
function cleanStyles(doc: Document): void {
  for (const el of doc.querySelectorAll("style")) {
    el.textContent = (el.textContent ?? "")
      .replace(/<!--|-->/g, "")
      .replace(/<\//g, "<\\/")
      .replace(/<(?=[\w!])/g, "< ");
  }
  doc.body.prepend(...doc.head.querySelectorAll("style"));
}

// Sanitizes an email HTML body for rendering. The worker has already rewritten
// every remote-content vector (`<img>`, `background`, CSS `url(…)`) to the
// signed same-origin proxy, so the only job left here is to strip anything that
// could *re*-introduce a remote fetch — tracking pixels leak the reader's IP.
// We allowlist HTML (no SVG/MathML, which can pull remote refs via `<image>`/
// `<use>`) and explicitly forbid every tag/attr that loads an external URL on
// its own (stylesheets, media, frames, form submission). Scripts and event
// handlers are dropped by DOMPurify's defaults.
export function sanitizeEmailHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  cleanStyles(doc);
  const frag = DOMPurify.sanitize(doc.body.innerHTML, {
    USE_PROFILES: { html: true },
    FORCE_BODY: true,
    ADD_TAGS: ["style"],
    ADD_ATTR: ["background"],
    FORBID_TAGS: [
      "link",
      "meta",
      "base",
      "iframe",
      "frame",
      "frameset",
      "object",
      "embed",
      "portal",
      "video",
      "audio",
      "source",
      "track",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "option",
    ],
    FORBID_ATTR: ["ping", "formaction", "srcdoc"],
    RETURN_DOM_FRAGMENT: true,
  });
  if (!frag) return "";
  linkifyFragment(frag);
  const holder = document.createElement("div");
  holder.append(frag);
  return holder.innerHTML;
}
