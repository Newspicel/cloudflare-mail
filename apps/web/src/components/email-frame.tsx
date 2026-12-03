import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn.ts";
import { adaptTextContrast, parseCssColor } from "@/lib/contrast.ts";
import { handleMailtoClick } from "@/lib/use-mailto-links.ts";
import { Skeleton } from "./ui/skeleton.tsx";

// Untrusted email HTML is rendered inside a sandboxed iframe rather than inline
// in the app DOM, so a sanitizer bypass can't reach the session. The sandbox
// grants `allow-same-origin` (so the parent can measure content height and
// proxied same-origin images resolve) but NOT `allow-scripts`, so no script in
// the body can execute — making the same-origin grant inert. A meta CSP is a
// second, independent lock on scripts and remote loads.
// Exported for email-frame.test.ts, which guards this invariant: adding
// `allow-scripts` to a same-origin srcDoc frame would be XSS.
export const SANDBOX = "allow-same-origin allow-popups allow-popups-to-escape-sandbox";

// The print copy (message-menu.tsx) is the same document with one more grant:
// `print()` called from the parent is ignored in a sandbox without modals.
export const PRINT_SANDBOX = "allow-same-origin allow-modals";

// Blocks scripts and every remote fetch except same-origin proxied images and
// inline `data:` images; styles are inline-only (no remote stylesheets/fonts).
// `frame-ancestors`/`sandbox` are ignored in a meta CSP — the iframe element's
// `sandbox` attribute handles framing/script policy instead.
export const CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; " +
  "font-src 'self' data:; script-src 'none'; base-uri 'none'; form-action 'none'";

// The iframe gets none of the app's stylesheet, so pull the current palette off
// the parent root (Tailwind emits the theme as `--color-*` custom properties;
// `.dark` on <html> swaps them) to keep the body matching light/dark chrome.
function frameColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    dark: document.documentElement.classList.contains("dark"),
    fg: v("--color-card-foreground", "#1f2937"),
    bg: v("--color-card", "#ffffff"),
    link: v("--color-primary", "#2563eb"),
  };
}

type Colors = ReturnType<typeof frameColors>;

// An in-page `#fragment` link (a newsletter's table of contents). The frame is
// sized to its content and never scrolls, so bring the target into view in the
// pane around it. A srcdoc document resolves "#x" against the app's URL, so
// letting the click through would load the app into the frame.
export function handleFragmentClick(e: MouseEvent): void {
  if (e.defaultPrevented || e.button !== 0) return;
  const a = (e.target as Element | null)?.closest?.("a[href]");
  const href = a?.getAttribute("href");
  if (!a || !href?.startsWith("#")) return;
  e.preventDefault();
  const d = a.ownerDocument;
  let id = href.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {}
  const el = id ? (d.getElementById(id) ?? d.getElementsByName(id)[0]) : null;
  if (el) el.scrollIntoView({ block: "start", behavior: "smooth" });
  else if (!id || id.toLowerCase() === "top")
    d.body.scrollIntoView({ block: "start", behavior: "smooth" });
}

// Tells a built document apart from the initial about:blank and from the one
// it replaces, which stays in the frame while the new srcdoc navigates in.
function fingerprint(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

function buildDoc(bodyHtml: string, c: Colors): { doc: string; gen: string } {
  const scheme = c.dark ? "dark" : "light";
  const gen = fingerprint(`${scheme}${c.fg}${c.bg}${c.link}${bodyHtml}`);
  const doc =
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">` +
    `<style>` +
    `html{color-scheme:${scheme};-webkit-text-size-adjust:100%;text-size-adjust:100%}` +
    `html,body{margin:0}` +
    // The frame takes the content's height, so the page must not take the
    // frame's: beats the mail's own `html,body{height:100%}`.
    `:root,:root>body{height:auto!important;min-height:0!important}` +
    // The padding below is ours, so a mail's `body{width:100%}` must not
    // overflow by it.
    `:root>body{box-sizing:border-box!important}` +
    `body{padding:12px 16px;font:13px/1.5 "Inter var",ui-sans-serif,system-ui,-apple-system,` +
    `"Segoe UI",Roboto,sans-serif;color:${c.fg};background:${c.bg};` +
    `overflow-wrap:anywhere;word-break:break-word}` +
    // Fixed-width layouts (width="600" tables, inline max-width, wrapper divs)
    // must clamp to the pane or a narrow viewport side-scrolls the whole page;
    // !important beats the email's own inline styles.
    `img,video,table,div{max-width:100%!important}table{min-width:0!important}` +
    `img{height:auto}` +
    `a{color:${c.link}}pre{white-space:pre-wrap}table{border-collapse:collapse}` +
    `blockquote{margin:0;padding-left:12px;border-left:2px solid currentColor;opacity:.7}` +
    `</style></head><body data-gen="${gen}">${bodyHtml}</body></html>`;
  return { doc, gen };
}

// Measures the frame's document at its full content size. Height is read with
// the frame collapsed: the root's scroll height never drops below the viewport
// (the frame would never shrink), and `vh` content resolves against the frame
// (it would grow with every resize, forever). The wrapper holds its height
// meanwhile, so the pane's layout and scroll position don't move. Width is
// read with the frame at the pane's width for the same reason: a scaled frame
// is laid out at the content width, and a body that's always a bit wider than
// its viewport (`width:100%` plus padding) would widen it on every pass,
// shrinking the scale toward nothing.
export function measureFrame(
  frame: HTMLIFrameElement,
  wrap: HTMLElement,
  d: Document,
): { height: number; contentWidth: number } {
  const root = d.documentElement;
  const body = d.body;
  const pinned = wrap.style.height;
  const shown = frame.style.height;
  const laidOut = frame.style.width;
  wrap.style.height = `${wrap.offsetHeight}px`;
  frame.style.height = "0";
  frame.style.width = `${wrap.clientWidth}px`;
  const height = Math.max(root.scrollHeight, body.scrollHeight);
  const contentWidth = Math.max(root.scrollWidth, body.scrollWidth);
  frame.style.width = laidOut;
  frame.style.height = shown;
  wrap.style.height = pinned;
  return { height, contentWidth };
}

// Renders sanitized email HTML in an isolated iframe and auto-sizes it to the
// content. `html` must already be sanitized (see `sanitizeEmailHtml`).
export function EmailFrame({ html, className }: { html: string; className?: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const roRef = useRef<ResizeObserver | null>(null);
  const [colors, setColors] = useState<Colors>(frameColors);
  const [size, setSize] = useState({ height: 0, contentWidth: 0 });
  const [paneWidth, setPaneWidth] = useState(0);

  // Re-theme the frame when the app toggles dark mode. State is lazily seeded
  // from the DOM above; this is a MutationObserver subscription, not an init.
  useEffect(() => {
    const obs = new MutationObserver(() => setColors(frameColors()));
    // react-doctor-disable-next-line no-initialize-state -- live theme subscription, not a one-time initializer
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);

  const { doc, gen } = buildDoc(html, colors);

  // `allow-same-origin` + no scripts lets us read the child document to size it.
  // Wires a body document up once (mailto interception, contrast fix) and
  // (re)starts the size observer; safe to call again for the same document.
  const preparedRef = useRef<Document | null>(null);
  const observe = useCallback(
    (d: Document) => {
      roRef.current?.disconnect();
      const root = d.documentElement;
      const body = d.body;
      if (!root || !body) return;
      if (preparedRef.current !== d) {
        preparedRef.current = d;
        // `mailto:` links belong to the app's composer, not the OS mail client.
        // The listener rides on the frame's own document — replaced on every
        // load, so it can't stack up — and beats the sanitizer's target="_blank".
        d.addEventListener("click", handleMailtoClick);
        d.addEventListener("click", handleFragmentClick);
        // Mail styles its text for the sender's default (white) page and rarely
        // paints its own background, so on the dark theme `#333` copy would sit
        // on our dark card. Re-tint any text that can't be read against what's
        // actually behind it — see contrast.ts. Runs before the first measure
        // since it only touches colors, never layout.
        const canvasBg = parseCssColor(colors.bg);
        if (canvasBg) adaptTextContrast(d, canvasBg);
      }
      // Size the frame to the full content so the card lengthens instead of the
      // body scrolling inside it. `documentElement.scrollHeight` can under-report
      // by a few px (margin collapse), leaving a sliver scrollbar — take the max
      // with the body and observe both so late reflow (image loads) stays exact.
      // Width is measured too: content the stylesheet can't shrink below the pane
      // (hard inline widths) gets scaled down to fit instead of side-scrolling.
      const update = () => {
        const frame = ref.current;
        const wrap = wrapRef.current;
        if (!frame || !wrap) return;
        const { height, contentWidth } = measureFrame(frame, wrap, d);
        setSize((prev) =>
          prev.height === height && prev.contentWidth === contentWidth
            ? prev
            : { height, contentWidth },
        );
      };
      update();
      const ro = new ResizeObserver(update);
      ro.observe(root);
      ro.observe(body);
      roRef.current = ro;
    },
    [colors.bg],
  );

  // Measure as soon as the srcdoc document is *parsed*, not when it has
  // *loaded*: the iframe's `load` event waits on every <img>, so one slow or
  // hanging tracking pixel (the proxy times those out, but only after seconds)
  // would hold the whole message behind the skeleton. There is no parent-side
  // event for "child document created", so poll a frame at a time until the
  // body carries this build's `data-gen`, then attach at DOMContentLoaded.
  // Runs again for every new document (re-theme, quote toggle).
  // Text shows at once; the ResizeObserver grows the frame as images land.
  useEffect(() => {
    roRef.current?.disconnect();
    let raf = 0;
    let active = true;
    const tick = () => {
      const d = ref.current?.contentDocument;
      if (d?.body?.dataset.gen === gen) {
        if (d.readyState === "loading") {
          d.addEventListener("DOMContentLoaded", () => active && observe(d), { once: true });
        } else observe(d);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      active = false;
      cancelAnimationFrame(raf);
    };
  }, [gen, observe]);

  // Fallback for anything the early path missed (rAF is paused in a hidden
  // tab); a no-op re-measure otherwise.
  const onLoad = () => {
    const d = ref.current?.contentDocument;
    if (d) observe(d);
  };

  useEffect(() => () => roRef.current?.disconnect(), []);

  // Track the wrapper's width so the scale-to-fit fallback reacts to pane
  // resize/rotation even while the iframe itself is pinned to a fixed width.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setPaneWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Until the first measure lands, the iframe is collapsed to 0 and hidden (a
  // height-less iframe otherwise defaults to 150px, so it would flash short then
  // jump to full). A skeleton holds the space so the card never collapses, and
  // the frame appears once at its final height — one render, no resize step.
  const measured = size.height > 0;

  // Last-resort fit: if the content is still wider than the pane after the
  // stylesheet's clamps (hard inline widths the CSS can't shrink), lay the
  // frame out at its natural width and scale it down visually so nothing is
  // clipped and the page never scrolls sideways.
  const scale = paneWidth > 0 && size.contentWidth > paneWidth ? paneWidth / size.contentWidth : 1;

  return (
    <div
      ref={wrapRef}
      className={cn("relative w-full", className)}
      // A scaled frame keeps its unscaled layout height, so pin the wrapper to
      // the visual height to avoid a blank gap under the message.
      style={scale < 1 ? { height: `${Math.ceil(size.height * scale)}px` } : undefined}
    >
      {!measured && (
        <div className="space-y-2 px-4 py-3" aria-hidden>
          <Skeleton className="h-3 w-2/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-5/6" />
        </div>
      )}
      <iframe
        ref={ref}
        title="Message body"
        srcDoc={doc}
        onLoad={onLoad}
        sandbox={SANDBOX}
        // The frame is sized to its full content, so it must never scroll
        // internally — only the surrounding thread pane scrolls.
        scrolling="no"
        referrerPolicy="no-referrer"
        className="block"
        style={{
          width: scale < 1 ? `${size.contentWidth}px` : "100%",
          height: measured ? `${size.height}px` : 0,
          transform: scale < 1 ? `scale(${scale})` : undefined,
          transformOrigin: "top left",
          visibility: measured ? "visible" : "hidden",
        }}
      />
    </div>
  );
}
