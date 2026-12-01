import { isAutoReplySubject } from "@cfmail/shared/subject";
import { createMimeMessage, Mailbox } from "mimetext";
import PostalMime, { type Email as ParsedEmail } from "postal-mime";

export type { ParsedEmail };

// A group (`Team: a@x, b@y;`, `undisclosed-recipients:;`) has no address of its
// own; its members are the recipients.
export function flattenAddrs(list: ParsedEmail["to"]): { name?: string; address: string }[] {
  return (list ?? [])
    .flatMap((a) => a.group ?? [a])
    .filter((a) => a.address)
    .map((a) => (a.name ? { name: a.name, address: a.address } : { address: a.address }));
}

export async function parseMime(
  raw: ArrayBuffer | Uint8Array | string | ReadableStream,
): Promise<ParsedEmail> {
  return await PostalMime.parse(raw);
}

export async function streamToArrayBuffer(
  stream: ReadableStream<Uint8Array>,
  maxSize: number,
): Promise<ArrayBuffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- stream reads are inherently sequential
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxSize) throw new Error(`message exceeds max size ${maxSize}`);
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out.buffer;
}

// Pull the RFC 2369/8058 unsubscribe headers off a parsed message. `headers` is
// postal-mime's flat `{ key, value }[]` with lowercased keys; we keep the raw
// values and interpret them later (mailto vs https, one-click) at action time.
export function extractUnsubscribe(parsed: ParsedEmail): {
  listUnsubscribe: string | null;
  listUnsubscribePost: string | null;
} {
  const headers = parsed.headers ?? [];
  const get = (name: string) =>
    headers.find((h) => h.key.toLowerCase() === name)?.value?.trim() || null;
  return {
    listUnsubscribe: get("list-unsubscribe"),
    listUnsubscribePost: get("list-unsubscribe-post"),
  };
}

// Whether a vacation/out-of-office responder sent this. RFC 3834's
// `Auto-Submitted: auto-replied` and the older X-Autoreply family say so
// outright; Exchange marks its responder only `auto-generated` (which plain
// notifications use too), so a responder subject prefix decides the rest.
export function isAutoReply(parsed: ParsedEmail): boolean {
  const headers = parsed.headers ?? [];
  const get = (name: string) =>
    headers
      .find((h) => h.key.toLowerCase() === name)
      ?.value?.trim()
      .toLowerCase() ?? null;
  if (get("auto-submitted")?.startsWith("auto-replied")) return true;
  if (get("x-autoreply") || get("x-autorespond") || get("x-autoresponse")) return true;
  if (get("precedence") === "auto_reply") return true;
  return isAutoReplySubject(parsed.subject ?? "");
}

export interface ThreadingHeaders {
  messageId: string;
  inReplyTo?: string;
  references?: string[];
}

export function buildThreadingHeaders(input: ThreadingHeaders): Record<string, string> {
  const headers: Record<string, string> = { "Message-ID": input.messageId };
  if (input.inReplyTo) headers["In-Reply-To"] = input.inReplyTo;
  if (input.references?.length) headers.References = input.references.join(" ");
  return headers;
}

export interface BuildMimeInput extends ThreadingHeaders {
  from: { name?: string; address: string };
  to: { name?: string; address: string }[];
  cc?: { name?: string; address: string }[];
  bcc?: { name?: string; address: string }[];
  replyTo?: string;
  subject: string;
  text?: string;
  html?: string;
  attachments?: {
    filename: string;
    contentType: string;
    data: Uint8Array;
    // Inline body parts (cid: images). `contentId` is matched by the HTML's
    // `cid:` references; set `inline` so it lands in the related/inline part.
    inline?: boolean;
    contentId?: string;
  }[];
  // Extra raw headers (e.g. Auto-Submitted for automated rule sends). Applied
  // after threading headers; don't use this to override Message-ID/From/To.
  extraHeaders?: Record<string, string>;
}

export function buildMime(input: BuildMimeInput): string {
  const msg = createMimeMessage();
  msg.setSender({ name: input.from.name ?? "", addr: input.from.address });
  msg.setRecipients(input.to.map((r) => ({ name: r.name ?? "", addr: r.address })));
  if (input.cc?.length) {
    msg.setCc(input.cc.map((r) => ({ name: r.name ?? "", addr: r.address })));
  }
  if (input.bcc?.length) {
    msg.setBcc(input.bcc.map((r) => ({ name: r.name ?? "", addr: r.address })));
  }
  msg.setSubject(input.subject);
  for (const [name, value] of Object.entries(buildThreadingHeaders(input))) {
    msg.setHeader(name, value);
  }
  if (input.replyTo) msg.setHeader("Reply-To", new Mailbox(input.replyTo));
  for (const [name, value] of Object.entries(input.extraHeaders ?? {})) {
    msg.setHeader(name, value);
  }

  if (input.text) msg.addMessage({ contentType: "text/plain", data: input.text });
  if (input.html) msg.addMessage({ contentType: "text/html", data: input.html });

  for (const att of input.attachments ?? []) {
    const cid = att.contentId ? normalizeContentId(att.contentId) : undefined;
    msg.addAttachment({
      filename: sanitizeFilename(att.filename),
      contentType: att.contentType,
      data: uint8ToBase64(att.data),
      encoding: "base64",
      inline: att.inline || undefined,
      headers: cid ? { "Content-ID": cid } : undefined,
    });
  }

  return msg.asRaw();
}

// Strip control chars (incl. CR/LF) so a crafted attachment name can't inject
// MIME headers into the archived .eml. Quotes/backslashes break param encoding.
function sanitizeFilename(name: string): string {
  let clean = "";
  for (const ch of name) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || c === 0x7f || ch === '"' || ch === "\\") continue;
    clean += ch;
  }
  return clean.trim().slice(0, 200) || "attachment";
}

// Content-ID must be angle-bracketed (`<id>`) in the header; HTML refers to the
// bare id via `cid:id`. Strip stray brackets/whitespace, then re-wrap so both
// agree regardless of how the source labelled it.
function normalizeContentId(id: string): string {
  const bare = id.trim().replace(/^<|>$/g, "");
  return bare ? `<${bare}>` : "";
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function snippet(body: string, len = 180): string {
  return body.replace(/\s+/g, " ").trim().slice(0, len);
}

// Upper bound on the plaintext body we store/index per message. Search relevance
// past this is negligible and it keeps D1 row sizes bounded.
export const BODY_CAP = 64_000;

// The HTML 4 entity set (Latin-1, Greek, symbols, typography): what mail
// actually writes. An unknown name is left as written, as a browser does.
const entityRun = (names: string, from: number) =>
  names.split(" ").map((n, i) => [n, from + i] as const);
const HTML_ENTITIES = new Map<string, number>([
  ...entityRun(
    "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml",
    160,
  ),
  ...entityRun(
    "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho",
    913,
  ),
  ...entityRun("Sigma Tau Upsilon Phi Chi Psi Omega", 931),
  ...entityRun(
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega",
    945,
  ),
  ...Object.entries({
    quot: 34,
    amp: 38,
    apos: 39,
    lt: 60,
    gt: 62,
    OElig: 338,
    oelig: 339,
    Scaron: 352,
    scaron: 353,
    Yuml: 376,
    fnof: 402,
    circ: 710,
    tilde: 732,
    thetasym: 977,
    upsih: 978,
    piv: 982,
    ensp: 8194,
    emsp: 8195,
    thinsp: 8201,
    hairsp: 8202,
    ZeroWidthSpace: 8203,
    zwnj: 8204,
    zwj: 8205,
    lrm: 8206,
    rlm: 8207,
    ndash: 8211,
    mdash: 8212,
    lsquo: 8216,
    rsquo: 8217,
    sbquo: 8218,
    ldquo: 8220,
    rdquo: 8221,
    bdquo: 8222,
    dagger: 8224,
    Dagger: 8225,
    bull: 8226,
    hellip: 8230,
    permil: 8240,
    prime: 8242,
    Prime: 8243,
    lsaquo: 8249,
    rsaquo: 8250,
    oline: 8254,
    frasl: 8260,
    euro: 8364,
    image: 8465,
    weierp: 8472,
    real: 8476,
    trade: 8482,
    alefsym: 8501,
    larr: 8592,
    uarr: 8593,
    rarr: 8594,
    darr: 8595,
    harr: 8596,
    crarr: 8629,
    lArr: 8656,
    uArr: 8657,
    rArr: 8658,
    dArr: 8659,
    hArr: 8660,
    forall: 8704,
    part: 8706,
    exist: 8707,
    empty: 8709,
    nabla: 8711,
    isin: 8712,
    notin: 8713,
    ni: 8715,
    prod: 8719,
    sum: 8721,
    minus: 8722,
    lowast: 8727,
    radic: 8730,
    prop: 8733,
    infin: 8734,
    ang: 8736,
    and: 8743,
    or: 8744,
    cap: 8745,
    cup: 8746,
    int: 8747,
    there4: 8756,
    sim: 8764,
    cong: 8773,
    asymp: 8776,
    ne: 8800,
    equiv: 8801,
    le: 8804,
    ge: 8805,
    sub: 8834,
    sup: 8835,
    nsub: 8836,
    sube: 8838,
    supe: 8839,
    oplus: 8853,
    otimes: 8855,
    perp: 8869,
    sdot: 8901,
    lceil: 8968,
    rceil: 8969,
    lfloor: 8970,
    rfloor: 8971,
    lang: 10216,
    rang: 10217,
    loz: 9674,
    spades: 9824,
    clubs: 9827,
    hearts: 9829,
    diams: 9830,
  }),
]);

const HTML_BLOCK_TAGS_RE = /<(script|style|head|noscript)[\s\S]*?<\/\1>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HTML_BLOCK_BREAK_RE =
  /<\/?(p|div|br|li|tr|h[1-6]|table|ul|ol|blockquote|section|article)[^>]*>/gi;
const HTML_TAG_RE = /<[^>]+>/g;
const HTML_ENTITY_RE = /&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]*));/gi;
// Zero-width and format characters: preheader padding, soft hyphens, BOMs.
const HTML_INVISIBLE_RE = /\u034f|[\u00ad\u200b\u2060\ufeff]/g;
// ZWNJ/ZWJ pad preheaders too, but inside a word (Persian, Indic) or an emoji
// sequence they are spelling, so only a joiner that joins nothing goes.
const HTML_STRAY_JOINER_RE =
  /(?<![\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}])[\u200c\u200d]|[\u200c\u200d](?![\p{L}\p{M}\p{Extended_Pictographic}])/gu;
const HTML_INLINE_WS_RE = /[^\S\n]+/g;
const HTML_NEWLINE_WS_RE = /\s*\n\s*/g;

// Convert HTML to readable plaintext for indexing: drop script/style blocks
// entirely (otherwise CSS/JS pollutes the index), turn block-level tags into
// newlines, strip remaining tags, decode common entities, collapse whitespace.
export function htmlToText(html: string): string {
  return html
    .replace(HTML_BLOCK_TAGS_RE, " ")
    .replace(HTML_COMMENT_RE, " ")
    .replace(HTML_BLOCK_BREAK_RE, "\n")
    .replace(HTML_TAG_RE, " ")
    .replace(HTML_ENTITY_RE, decodeEntity)
    .replace(HTML_INVISIBLE_RE, "")
    .replace(HTML_STRAY_JOINER_RE, "")
    .replace(HTML_INLINE_WS_RE, " ")
    .replace(HTML_NEWLINE_WS_RE, "\n")
    .trim();
}

function decodeEntity(m: string, dec?: string, hex?: string, name?: string): string {
  const n = name
    ? (HTML_ENTITIES.get(name) ?? HTML_ENTITIES.get(name.toLowerCase()))
    : Number.parseInt((dec ?? hex)!, dec ? 10 : 16);
  if (n === undefined) return m;
  return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : "\ufffd";
}

// Best plaintext body for indexing: prefer the text part, fall back to HTML.
export function bodyForIndex(text?: string | null, html?: string | null): string {
  const body = text?.trim() || htmlToText(html ?? "");
  return body.slice(0, BODY_CAP);
}

// Flatten recipient lists into searchable "Name address Name address" text.
export function addrsToText(addrs: { name?: string; address: string }[]): string {
  return addrs
    .flatMap((a) => [a.name, a.address])
    .filter(Boolean)
    .join(" ")
    .slice(0, BODY_CAP);
}
