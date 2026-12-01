import { useEffect, useState } from "react";
import { EmailFrame } from "../email-frame.tsx";
import { Button } from "../ui/button.tsx";

// The original a reply or forward includes, shown on demand. The server
// re-quotes from the raw .eml at send time (mail/quote.ts); this is only so the
// composer can show what's being included.
export function QuotedOriginal({
  kind,
  html,
  text,
}: {
  kind: "reply" | "forward";
  html: string | null | undefined;
  text: string;
}) {
  const [show, setShow] = useState(false);
  // sanitize-email pulls in DOMPurify; loaded on demand (only a reply/forward
  // has a quoted body to sanitize) so it stays out of the first-paint chunk.
  const [quoted, setQuoted] = useState<{ raw: string; html: string } | null>(null);
  const quotedHtml = html && quoted?.raw === html ? quoted.html : null;
  useEffect(() => {
    if (!html) return;
    let cancelled = false;
    void import("@/lib/sanitize-email.ts").then(({ sanitizeEmailHtml }) => {
      if (!cancelled) setQuoted({ raw: html, html: sanitizeEmailHtml(html) });
    });
    return () => {
      cancelled = true;
    };
  }, [html]);

  return (
    <div className="mt-2 border-t pt-2">
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setShow((v) => !v)}
        className="h-6 px-1.5 text-[11px]"
      >
        {show ? "Hide" : "Show"} quoted message
      </Button>
      <p className="mt-0.5 px-1.5 text-[11px] text-muted-foreground/70">
        The original message is included below your {kind === "forward" ? "forward" : "reply"}.
      </p>
      {show && (
        <div className="mt-2 max-h-64 overflow-y-auto rounded-md border bg-muted/30">
          {quotedHtml ? (
            // Same sandboxed isolation as the message view — the quoted
            // body is untrusted mail too.
            <EmailFrame html={quotedHtml} />
          ) : (
            <pre className="whitespace-pre-wrap px-3 py-2 font-sans text-[12px] text-muted-foreground">
              {text}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
