// Remote-image proxying for rendered message bodies. Email HTML routinely
// embeds `<img>` tags pointing at sender-controlled hosts; loading them
// directly leaks the reader's IP/User-Agent (tracking pixels) and read status.
// Instead the `/body` endpoint rewrites every remote image to a same-origin
// proxy URL signed with the instance auth secret, and `/proxy-image` fetches it
// server-side. The HMAC means we only ever fetch URLs we ourselves emitted
// (no open proxy); host checks below blunt SSRF against internal addresses.

import { bytesToB64url } from "../lib/encoding.ts";

const PROXY_PATH = "/api/messages/proxy-image";

// ─── base64url (URL-safe, unpadded) ─────────────────────────────────────────

function strToB64url(str: string): string {
  return bytesToB64url(new TextEncoder().encode(str).buffer as ArrayBuffer);
}

export function b64urlToStr(s: string): string {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// ─── HMAC signing ───────────────────────────────────────────────────────────

async function sign(secret: string, url: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(url));
  return bytesToB64url(sig);
}

/** Constant-time string compare to avoid leaking the signature byte-by-byte. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function verifyProxyUrl(
  secret: string,
  encodedUrl: string,
  sig: string,
): Promise<string | null> {
  let url: string;
  try {
    url = b64urlToStr(encodedUrl);
  } catch {
    return null;
  }
  const expected = await sign(secret, url);
  return timingSafeEqual(expected, sig) ? url : null;
}

// ─── HTML rewriting ─────────────────────────────────────────────────────────

/** A scheme-relative `//host/x` as the https URL a client would resolve it to. */
export function absoluteRemoteUrl(raw: string): string {
  const t = raw.trim();
  return t.startsWith("//") ? `https:${t}` : raw;
}

async function toProxyUrl(secret: string, raw: string): Promise<string | null> {
  const abs = absoluteRemoteUrl(raw);
  let parsed: URL;
  try {
    parsed = new URL(abs);
  } catch {
    return null; // relative / malformed — leave untouched
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const sig = await sign(secret, abs);
  return `${PROXY_PATH}?u=${encodeURIComponent(strToB64url(abs))}&s=${encodeURIComponent(sig)}`;
}

// The only references left in place when not proxied: inline `cid:` and `data:`
// images. A relative or malformed one resolves against the app's own origin
// (the body frame inherits it), where the reader's browser fetches it with cookies.
function staysInline(raw: string): boolean {
  return /^\s*(?:cid|data):/i.test(raw);
}

async function rewriteRef(secret: string, raw: string): Promise<string | null> {
  return (await toProxyUrl(secret, raw)) ?? (staysInline(raw) ? raw : null);
}

async function rewriteRefAttr(secret: string, el: Element, name: string): Promise<void> {
  const value = el.getAttribute(name);
  if (value === null) return;
  const next = await rewriteRef(secret, value);
  if (next === null) el.removeAttribute(name);
  else if (next !== value) el.setAttribute(name, next);
}

export interface SrcsetCandidate {
  url: string;
  desc: string;
}

// The HTML srcset grammar: a URL is a run of non-whitespace and may contain
// commas (CDN transforms like `w_600,h_300`); only a comma trailing the URL or
// following its descriptors separates candidates.
export function parseSrcset(srcset: string): SrcsetCandidate[] {
  const out: SrcsetCandidate[] = [];
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && /[\s,]/.test(srcset[i]!)) i++;
    if (i >= srcset.length) break;
    const start = i;
    while (i < srcset.length && !/\s/.test(srcset[i]!)) i++;
    let url = srcset.slice(start, i);
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
      out.push({ url, desc: "" });
      continue;
    }
    const descStart = i;
    while (i < srcset.length && srcset[i] !== ",") i++;
    out.push({ url, desc: srcset.slice(descStart, i).trim() });
  }
  return out;
}

function joinSrcset(candidates: SrcsetCandidate[]): string {
  return candidates.map((c) => (c.desc ? `${c.url} ${c.desc}` : c.url)).join(", ");
}

async function rewriteSrcset(secret: string, srcset: string): Promise<string | null> {
  const parts = await Promise.all(
    parseSrcset(srcset).map(async (c) => {
      const url = await rewriteRef(secret, c.url);
      return url === null ? null : { ...c, url };
    }),
  );
  const kept = parts.filter((c): c is SrcsetCandidate => c !== null);
  return kept.length ? joinSrcset(kept) : null;
}

// Matches `url( … )` in CSS — both `url(http://x)` and `url("http://x")`.
export const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
// `@import` pulls in a remote stylesheet — a tracking vector with no legit use
// in a sanitized mail body. Strip the whole rule rather than try to proxy it.
const CSS_IMPORT_RE = /@import[^;]+;/gi;

/**
 * Rewrite remote URLs inside a CSS string (a `style` attribute or a `<style>`
 * block) so background images and the like load through the proxy. Drops
 * `@import` outright and turns a relative `url()` into `none`; `cid:`, `data:`
 * and same-document `#fragment` references are left untouched.
 */
async function rewriteCss(secret: string, css: string): Promise<string> {
  const cleaned = css.replace(CSS_IMPORT_RE, "");
  const urls = new Set<string>();
  for (const m of cleaned.matchAll(CSS_URL_RE)) if (m[2]) urls.add(m[2]);
  if (urls.size === 0) return cleaned;
  const map = new Map<string, string>();
  await Promise.all(
    [...urls].map(async (u) => {
      const proxied = await toProxyUrl(secret, u.trim());
      if (proxied) map.set(u, `url("${proxied}")`);
      else if (!staysInline(u) && !u.trim().startsWith("#")) map.set(u, "none");
    }),
  );
  return cleaned.replace(CSS_URL_RE, (full, _q, u) => map.get(u) ?? full);
}

/**
 * Route every remote-content vector in a parsed HTML body through the signed
 * proxy: `<img>` `src`/`srcset`, the legacy `background` attribute, and CSS
 * `url(…)` in both inline `style` attributes and `<style>` blocks. Combined
 * with the client-side sanitizer's tag/attr allowlist, this leaves the proxy
 * as the *only* way an email can fetch a remote resource — no tracking pixels.
 * Uses the native Workers HTMLRewriter so we never load the markup into a DOM.
 */
export async function proxyRemoteContent(html: string, secret: string): Promise<string> {
  let styleBuf = "";
  const res = new HTMLRewriter()
    .on("img", {
      async element(el) {
        await rewriteRefAttr(secret, el, "src");
        const srcset = el.getAttribute("srcset");
        if (srcset !== null) {
          const next = await rewriteSrcset(secret, srcset);
          if (next === null) el.removeAttribute("srcset");
          else el.setAttribute("srcset", next);
        }
      },
    })
    .on("*", {
      async element(el) {
        const style = el.getAttribute("style");
        if (style && /url\(/i.test(style))
          el.setAttribute("style", await rewriteCss(secret, style));
        await rewriteRefAttr(secret, el, "background");
      },
    })
    .on("style", {
      // Text arrives in chunks; buffer the whole node, then rewrite once.
      async text(chunk) {
        styleBuf += chunk.text;
        if (chunk.lastInTextNode) {
          const rewritten = await rewriteCss(secret, styleBuf);
          styleBuf = "";
          chunk.replace(rewritten, { html: true });
        } else {
          chunk.remove();
        }
      },
    })
    .transform(new Response(html));
  return await res.text();
}

// ─── Inline (cid:) image rewriting ──────────────────────────────────────────

// Bare Content-ID: strip the surrounding angle brackets the header carries so a
// `cid:foo@bar` reference matches a stored `<foo@bar>`.
function bareCid(id: string): string {
  return id.trim().replace(/^<|>$/g, "");
}

// Resolve a single `cid:` reference to its same-origin attachment route, or null
// if it isn't a cid (e.g. an already-proxied http url, a data: uri) or no stored
// attachment carries that Content-ID.
function cidToUrl(raw: string, messageId: string, cidMap: Map<string, string>): string | null {
  const trimmed = raw.trim();
  if (!/^cid:/i.test(trimmed)) return null;
  const attId = cidMap.get(bareCid(trimmed.slice(4)));
  return attId ? `/api/messages/${messageId}/attachments/${attId}/raw` : null;
}

// Rewrite each `cid:` candidate in a `srcset`, leaving the descriptors and any
// non-cid candidates untouched.
function rewriteCidSrcset(srcset: string, messageId: string, cidMap: Map<string, string>): string {
  return joinSrcset(
    parseSrcset(srcset).map((c) => ({ ...c, url: cidToUrl(c.url, messageId, cidMap) ?? c.url })),
  );
}

// Rewrite `cid:` references inside a CSS string (a `style` attribute or `<style>`
// block) — i.e. `background:url(cid:…)`. Non-cid `url(…)` were already proxied.
function rewriteCidCss(css: string, messageId: string, cidMap: Map<string, string>): string {
  return css.replace(CSS_URL_RE, (full, _q, u) => {
    const mapped = cidToUrl(u, messageId, cidMap);
    return mapped ? `url("${mapped}")` : full;
  });
}

/**
 * Rewrite every inline `cid:` reference in a body to its same-origin attachment
 * route so embedded images render: `<img>` `src`/`srcset`, the legacy
 * `background` attribute, and CSS `url(cid:…)` in inline `style` attributes and
 * `<style>` blocks. `cidMap` maps bare Content-IDs to their attachment id;
 * unmatched cids are left as-is (they just won't load). Remote `http(s)` refs
 * are untouched here — `proxyRemoteContent` already handled those.
 */
export async function rewriteInlineCids(
  html: string,
  messageId: string,
  cidMap: Map<string, string>,
): Promise<string> {
  if (cidMap.size === 0) return html;
  let styleBuf = "";
  const res = new HTMLRewriter()
    .on("img", {
      element(el) {
        const src = el.getAttribute("src");
        const mapped = src ? cidToUrl(src, messageId, cidMap) : null;
        if (mapped) el.setAttribute("src", mapped);
        const srcset = el.getAttribute("srcset");
        if (srcset && /cid:/i.test(srcset)) {
          el.setAttribute("srcset", rewriteCidSrcset(srcset, messageId, cidMap));
        }
      },
    })
    .on("*", {
      element(el) {
        const style = el.getAttribute("style");
        if (style && /cid:/i.test(style)) {
          el.setAttribute("style", rewriteCidCss(style, messageId, cidMap));
        }
        const bg = el.getAttribute("background");
        const mapped = bg ? cidToUrl(bg, messageId, cidMap) : null;
        if (mapped) el.setAttribute("background", mapped);
      },
    })
    .on("style", {
      // Text arrives in chunks; buffer the whole node, then rewrite once.
      text(chunk) {
        styleBuf += chunk.text;
        if (chunk.lastInTextNode) {
          const rewritten = rewriteCidCss(styleBuf, messageId, cidMap);
          styleBuf = "";
          chunk.replace(rewritten, { html: true });
        } else {
          chunk.remove();
        }
      },
    })
    .transform(new Response(html));
  return await res.text();
}

export { bareCid };

// ─── SSRF guard ─────────────────────────────────────────────────────────────

// The SSRF host guard lives in `../ssrf.ts` so the push validator shares it.
export { isBlockedHost, safeRedirectFetch } from "../ssrf.ts";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
