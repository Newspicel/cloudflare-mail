// Separates a reply's own text from the conversation history it quotes, so the
// thread view can fold the history away (every earlier message is already its
// own card). Forwards are left whole: the forwarded content *is* the message.
// Returns `quote: null` when there is nothing to fold, or when folding would
// leave an empty message.

export interface SplitBody {
  main: string;
  quote: string | null;
}

// Reply wrappers written by common clients, ours (`mail/quote.ts`) first.
const QUOTE_SELECTOR = [
  ".cfmail-quote",
  ".gmail_quote",
  ".protonmail_quote",
  ".yahoo_quoted",
  "blockquote[type='cite']",
  "div[id='appendonsend']",
  "div[id='divRplyFwdMsg']",
].join(",");

// Outlook marks only where the history starts; everything after it is quoted.
const CUT_REST = new Set(["appendonsend", "divRplyFwdMsg"]);

// Gmail's divider and Apple Mail's intro line (which opens its cite blockquote).
const FORWARD_RE = new RegExp(
  [
    String.raw`^\s*-{2,}\s*(Forwarded message|Weitergeleitete Nachricht|Message transféré|Mensaje reenviado|Messaggio inoltrato|Doorgestuurd bericht)`,
    String.raw`^\s*(Begin forwarded message|Anfang der weitergeleiteten Nachricht|Début du message réexpédié|Inicio del mensaje reenviado|Inizio messaggio inoltrato|Begin doorgestuurd bericht)\s*:`,
  ].join("|"),
  "i",
);

// Outlook marks replies and forwards alike, so its header block tells them
// apart: the first Subject line starts with a forward prefix ("Re: Fwd:" is a
// reply, and folds).
const HEADER_SUBJECT_RE = /(?:Subject|Betreff|Objet|Asunto|Oggetto|Onderwerp)\s*:\s*([^\s:]+)\s*:/i;
const FORWARD_PREFIX = new Set(["fw", "fwd", "wg", "tr", "rv", "enc"]);

function isForwardHeader(text: string): boolean {
  const prefix = HEADER_SUBJECT_RE.exec(text.slice(0, 1000))?.[1];
  return prefix !== undefined && FORWARD_PREFIX.has(prefix.toLowerCase());
}

function isForward(el: Element): boolean {
  if (!CUT_REST.has(el.id)) return FORWARD_RE.test(el.textContent ?? "");
  let text = el.textContent ?? "";
  for (
    let next = el.nextElementSibling;
    next && text.length < 1000;
    next = next.nextElementSibling
  ) {
    text += ` ${next.textContent ?? ""}`;
  }
  return isForwardHeader(text);
}

// A reply's `<style>` text is CSS, not content.
function hasContent(el: Element): boolean {
  const copy = el.cloneNode(true) as Element;
  for (const style of copy.querySelectorAll("style")) style.remove();
  return (copy.textContent ?? "").trim() !== "" || copy.querySelector("img") !== null;
}

export function splitQuotedHtml(html: string): SplitBody {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const body = doc.body;
  const matches = [...body.querySelectorAll(QUOTE_SELECTOR)].filter(
    (el) => !el.parentElement?.closest(QUOTE_SELECTOR) && !isForward(el),
  );
  if (matches.length === 0) return { main: html, quote: null };

  const removed = doc.createElement("div");
  for (const el of matches) {
    if (!el.isConnected) continue;
    const cut: Element[] = [el];
    if (CUT_REST.has(el.id)) {
      // Outlook draws an <hr> just before the header block.
      const prev = el.previousElementSibling;
      if (prev?.tagName === "HR") cut.unshift(prev);
      for (let next = el.nextElementSibling; next; next = next.nextElementSibling) cut.push(next);
    } else {
      // Thunderbird puts the "On … wrote:" line beside the blockquote.
      const prev = el.previousElementSibling;
      if (prev?.classList.contains("moz-cite-prefix")) cut.unshift(prev);
    }
    for (const node of cut) removed.append(node);
  }
  if (!hasContent(body) || !hasContent(removed)) return { main: html, quote: null };
  return { main: body.innerHTML, quote: removed.innerHTML };
}

const ATTRIBUTION_RE = /(wrote|schrieb|a écrit|escribió|ha scritto|schreef)\s*:\s*$/i;
const ORIGINAL_RE = /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i;

export function splitQuotedText(text: string): SplitBody {
  const lines = text.split(/\r?\n/);
  let cut = lines.findIndex((l) => ORIGINAL_RE.test(l));
  if (cut !== -1 && isForwardHeader(lines.slice(cut + 1).join("\n"))) {
    return { main: text, quote: null };
  }
  if (cut === -1) {
    // A trailing run of `>` lines (blank lines allowed), plus the attribution
    // line that introduces it.
    let i = lines.length - 1;
    while (i >= 0 && lines[i]!.trim() === "") i--;
    const end = i;
    while (i >= 0 && (lines[i]!.startsWith(">") || lines[i]!.trim() === "")) i--;
    if (i === end) return { main: text, quote: null };
    cut = i + 1;
    let j = i;
    while (j >= 0 && lines[j]!.trim() === "") j--;
    if (j >= 0 && ATTRIBUTION_RE.test(lines[j]!)) {
      cut = j;
      // Clients wrap a long "On <date>, <name> wrote:" over two lines.
      if (
        j >= 1 &&
        /^(On|Am|Le|El|Il|Op)\s/.test(lines[j - 1]!) &&
        !/^(On|Am|Le|El|Il|Op)\s/.test(lines[j]!)
      )
        cut = j - 1;
    }
  }
  const main = lines.slice(0, cut).join("\n").trimEnd();
  const quote = lines.slice(cut).join("\n").trim();
  if (!main || !quote) return { main: text, quote: null };
  return { main, quote };
}

// The stored snippet is the body flattened to one line, so the quote can only
// be found by its intro: "On … wrote:" (and its translations) or Outlook's
// header block.
const SNIPPET_QUOTE_RE = new RegExp(
  [
    String.raw`\b(On|Am|Le|El|Il|Op)\s.{1,200}?\b(wrote|schrieb|a écrit|escribió|ha scritto|schreef)\s*:`,
    String.raw`-{2,}\s*Original Message\s*-{2,}`,
    String.raw`\bFrom:\s.{1,200}?\bSent:\s`,
  ].join("|"),
  "i",
);

export function stripQuotedSnippet(snippet: string): string {
  let at = snippet.search(SNIPPET_QUOTE_RE);
  if (at !== -1 && /^(-|From)/i.test(snippet.slice(at)) && isForwardHeader(snippet.slice(at)))
    at = -1;
  const main = at === -1 ? snippet : snippet.slice(0, at).trimEnd();
  return main || snippet;
}
