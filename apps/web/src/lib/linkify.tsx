import type { ReactNode } from "react";

// Bare URLs and email addresses that arrive as text. An address's local part
// is word characters plus "._%+-", and an apostrophe after its first character
// (o'brien@), so "(a@b.com)", "'a@b.com'" or "E-Mail:a@b.com" links just the
// address rather than the punctuation or label glued to it.
const TOKEN =
  /(https?:\/\/[^\s<]+)|(\bwww\.[^\s<]+)|([\p{L}\p{N}._%+-][\p{L}\p{N}._%+'-]*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)/giu;
const TRAILING = /[.,;:!?)\]}>'"]+$/;

export interface LinkToken {
  start: number;
  end: number;
  link: string;
  href: string;
  /** Sentence punctuation after the link, kept as text. */
  trail: string;
}

// Shared by plain-text bodies (below) and HTML text nodes (sanitize-email.ts).
export function linkTokens(text: string): LinkToken[] {
  return [...text.matchAll(TOKEN)].map((m) => {
    const raw = m[0];
    const trail = TRAILING.exec(raw)?.[0] ?? "";
    const link = trail ? raw.slice(0, -trail.length) : raw;
    const href = m[3] ? `mailto:${link}` : m[2] ? `https://${link}` : link;
    return { start: m.index, end: m.index + raw.length, link, href, trail };
  });
}

// Plain-text bodies get real anchors (HTML bodies get theirs from the
// sanitizer). New tab + severed opener mirrors sanitize-email's anchor policy.
export function linkifyText(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const { start, end, link, href, trail } of linkTokens(text)) {
    if (start > last) out.push(text.slice(last, start));
    out.push(
      <a
        key={start}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline underline-offset-2"
      >
        {link}
      </a>,
    );
    if (trail) out.push(trail);
    last = end;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
